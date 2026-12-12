import { atmosphereFromLook } from '../../../packages/library/sdk/spec/lookAtmosphere';
import { deriveTimeStages } from '../../engine-core/src/compiler/world/atmoLook';
import { puddleTargetFor } from '../../../packages/library/sdk/spec/wetness';
import * as THREE from 'three';
import * as MeshoptModule from 'three/examples/jsm/libs/meshopt_decoder.module.js';
import { GLTFLoader } from 'three/examples/jsm/loaders/GLTFLoader.js';
import {
  bindReceiverMask,
  computeWorldFrustumPlanes,
  createAshfoxWorldAtmosphere,
  createAshfoxWorldPost,
  createWorldLifeController,
  isWorldWaterMesh,
  worldLifeModels,
  loadWorldNpcKit,
  mountAshfoxWorldWater,
  prepareAshfoxTemplate,
  resolveRelUrl,
  type AshfoxWorldLifeMeta,
  type AshfoxWorldNpcKit,
  type AshfoxWorldStateMeta,
} from '../../../packages/library/sdk/three/adapters/v185';
import { disposeGlbTree } from './glbLoad';
import type { WorldObservationLook, WorldObservationPayload } from './observation/contract';
import { loadWorldFromManifestUrl } from './worldLoader';
import { ObservationStage, createRainStreaks, rainShelter } from './worldLook';
import { ObservationOutput, drawTransparentWorld } from './worldOutput';

const loadGlb = (loader: GLTFLoader, url: string): Promise<{ readonly scene: THREE.Group }> =>
  new Promise((resolve, reject) => {
    loader.load(
      url,
      (gltf) => {
        prepareAshfoxTemplate(gltf.scene);
        resolve({ scene: gltf.scene });
      },
      undefined,
      (err) => reject(err instanceof Error ? err : new Error(String(err))),
    );
  });

/** Loads the world's `npcs/<archetype>.*` sidecars beside its manifest; missing ones fail closed. */
const loadObservationNpcs = async (
  loader: GLTFLoader,
  manifestUrl: string,
  life: AshfoxWorldLifeMeta | undefined,
): Promise<AshfoxWorldNpcKit | undefined> =>
  life
    ? loadWorldNpcKit(worldLifeModels(life), {
        resolve: (path) => resolveRelUrl(path, manifestUrl),
        fetchFn: fetch,
        acquire: async (url) => ({
          ...(await loadGlb(loader, url)),
          animations: [],
        }),
        release: (template) => disposeGlbTree(template.scene),
      })
    : undefined;

const createWorldRenderer = (
  canvas: HTMLCanvasElement,
  width: number,
  height: number,
): THREE.WebGLRenderer => {
  const renderer = new THREE.WebGLRenderer({
    canvas,
    antialias: true,
    preserveDrawingBuffer: true,
    alpha: true,
  });
  // Observation renders write either into linear HDR post targets (whose grade shader encodes
  // sRGB directly) or through ObservationOutput.renderTransparent (which selects sRGB transfer
  // in-shader). Keeping the renderer linear prevents Three's program cache key from splitting
  // world materials across srgb and srgb-linear when views switch between transparent and opaque.
  renderer.outputColorSpace = THREE.LinearSRGBColorSpace;
  renderer.shadowMap.enabled = true;
  renderer.shadowMap.type = THREE.PCFSoftShadowMap;
  renderer.setPixelRatio(1);
  renderer.setSize(width, height, false);
  return renderer;
};

const createWorldGlbLoader = (): GLTFLoader => {
  const loader = new GLTFLoader();
  // @types/three re-exports "meshoptimizer/decoder", unresolved under moduleResolution:"Node".
  const decoder = (
    MeshoptModule as {
      MeshoptDecoder?: Parameters<GLTFLoader['setMeshoptDecoder']>[0];
    }
  ).MeshoptDecoder;
  if (decoder) loader.setMeshoptDecoder(decoder);
  loader.setCrossOrigin('anonymous');
  if (typeof location !== 'undefined' && location.protocol === 'about:') {
    loader.register((parser) => {
      parser.textureLoader = new THREE.TextureLoader(parser.options.manager);
      return { name: 'ashfox_about_blank_textures' };
    });
  }
  return loader;
};

const buildObservationCamera = (
  worldRoot: THREE.Object3D,
  payload: WorldObservationPayload,
  aspect: number,
): THREE.PerspectiveCamera => {
  const frustum = computeWorldFrustumPlanes(worldRoot);
  const camera = new THREE.PerspectiveCamera(
    payload.fovDeg ?? 46,
    aspect,
    frustum.near,
    frustum.far,
  );
  camera.position.set(payload.camPos[0], payload.camPos[1], payload.camPos[2]);
  camera.lookAt(payload.lookAt[0], payload.lookAt[1], payload.lookAt[2]);
  camera.updateMatrixWorld(true);
  camera.updateProjectionMatrix();
  return camera;
};

type Atmosphere = ReturnType<typeof createAshfoxWorldAtmosphere>;
type WorldPreparedHook = (frame: {
  readonly worldRoot: THREE.Group;
  readonly lifeGroup: THREE.Group;
}) => void;

const disposeObservationWorld = (root: THREE.Object3D): void => {
  (root.userData as { terrainHeightMap?: THREE.Texture }).terrainHeightMap?.dispose();
  disposeGlbTree(root);
  root.removeFromParent();
};

interface WorldRenderHost {
  readonly quality: WorldObservationLook['quality'];
  readonly scene: THREE.Scene;
  readonly renderer: THREE.WebGLRenderer;
  readonly atmo: Atmosphere;
  readonly post: ReturnType<typeof createAshfoxWorldPost>;
}

interface CaptureHooks {
  readonly onPrepared?: WorldPreparedHook;
  readonly onRain?: (rain: THREE.LineSegments) => void;
}

// Three carries the last explicit material precision into subsequent program
// lookups. A mediump post pass must not change the next still's world shaders.
const pinWorldPrecision = (root: THREE.Object3D): void => {
  const pin = (material: THREE.Material) => {
    material.precision ??= 'highp';
  };
  root.traverse((object) => {
    if (!('material' in object)) return;
    const { material } = object;
    if (Array.isArray(material)) material.forEach(pin);
    else if (material instanceof THREE.Material) pin(material);
  });
};

type CaptureStages = Pick<
  AshfoxWorldStateMeta,
  'defaultStage' | 'timeStages' | 'urbanStageLighting'
>;

export function captureWorldState<T extends CaptureStages>(
  state: T,
  look: WorldObservationPayload['resolvedLook'],
) {
  return look
    ? {
        ...state,
        defaultStage: look.anchorStage,
        timeStages: deriveTimeStages(look, state.urbanStageLighting),
      }
    : state;
}

class ObservationWorld {
  private stage = new ObservationStage();
  private activePreset?: string;
  private readonly originalMeta: Readonly<Record<string, unknown>>;
  private activeState?: AshfoxWorldStateMeta;
  private readonly output = new ObservationOutput();
  private readonly rainMaterial = new THREE.LineBasicMaterial({
    color: 0xd8e4f0,
    transparent: true,
    depthWrite: false,
  });
  private attached = false;
  private lastShadowView?: string;
  private readonly staticShadows: boolean;
  private readonly waterMeshes: Array<readonly [THREE.Mesh, THREE.Material | THREE.Material[]]> =
    [];
  private water?: ReturnType<typeof mountAshfoxWorldWater>;
  private staticLife?: ReturnType<typeof createWorldLifeController>;

  constructor(
    readonly manifestUrl: string,
    readonly structuresKey: string,
    private readonly host: WorldRenderHost,
    private readonly root: THREE.Group,
    private readonly state: AshfoxWorldStateMeta | undefined,
    private readonly npcs: AshfoxWorldNpcKit | undefined,
    private readonly sheltered: ReturnType<typeof rainShelter>,
  ) {
    this.originalMeta = root.userData.worldMeta;
    this.activeState = state;
    const life = state?.life;
    root.traverse((obj) => {
      if (isWorldWaterMesh(obj)) this.waterMeshes.push([obj, obj.material]);
    });
    // Residents, animals and vehicles can animate shadow-casting geometry.
    // Only reuse a static world's exact shadow view.
    this.staticShadows =
      !life?.residents.length && !life?.animals.length && !life?.vehicles?.length;
  }

  static async load(
    loader: GLTFLoader,
    host: WorldRenderHost,
    payload: WorldObservationPayload,
  ): Promise<ObservationWorld> {
    const bundle = await loadWorldFromManifestUrl(payload.manifestUrl, {
      structures: payload.structures,
      loadGlb: (url) => loadGlb(loader, url),
    });
    try {
      const state = bundle.manifest.worldState;
      const npcs = await loadObservationNpcs(loader, payload.manifestUrl, state?.life);
      return new ObservationWorld(
        payload.manifestUrl,
        structureKey(payload),
        host,
        bundle.scene,
        state,
        npcs,
        rainShelter(bundle.manifest),
      );
    } catch (error) {
      disposeObservationWorld(bundle.scene);
      throw error;
    }
  }

  // Keep the loaded chunks and life controller when a sequence changes lighting.
  private selectLook(payload: WorldObservationPayload): void {
    const look = payload.resolvedLook;
    if (this.activePreset === look?.preset) return;
    this.activePreset = look?.preset;
    this.activeState = this.state && captureWorldState(this.state, look);
    this.root.userData.worldMeta = look
      ? {
          ...this.originalMeta,
          atmosphere: atmosphereFromLook(look),
          worldState: this.activeState,
        }
      : this.originalMeta;
    this.stage = new ObservationStage();
    this.lastShadowView = undefined;
    // An explicit stage is applied and baked by ObservationStage immediately below.
    if (this.attached && !payload.stage) this.host.atmo.resetStage();
  }

  render(payload: WorldObservationPayload, aspect: number, hooks?: CaptureHooks): void {
    const onPrepared = hooks?.onPrepared;
    const { scene, renderer, atmo } = this.host;
    if (!this.attached) scene.add(this.root);
    const { look } = payload;
    this.selectLook(payload);
    const camera = buildObservationCamera(this.root, payload, aspect);
    const life = this.acquireLife();
    try {
      const first = !this.attached;
      this.attachScene(camera, life, first);
      const { stageName, windSpeed } = this.stage.apply(
        atmo,
        this.activeState,
        payload.stage,
        look,
        life,
        camera,
      );
      atmo.setWetness({
        surfaceWetness: look.wetness,
        rainIntensity: look.rain,
        puddleCoverage: puddleTargetFor(look.wetness),
      });
      this.updateWater(first);
      onPrepared?.({ worldRoot: this.root, lifeGroup: life.group });
      this.bindOutput(life, first, onPrepared);
      const shadowView = this.prepareShadows(camera, stageName, onPrepared);
      this.draw(payload, camera, look, windSpeed, hooks?.onRain);
      this.lastShadowView = shadowView;
    } finally {
      renderer.shadowMap.autoUpdate = true;
      if (!this.staticShadows) life.dispose();
    }
  }

  // Each still starts at the same simulation instant. Stateless GPU life (particles and
  // circling birds) resets in place so its shaders stay compiled across views; worlds with
  // moving residents, animals or vehicles rebuild a fresh controller per still while keeping
  // the shared NPC templates owned by this loaded scope.
  private acquireLife(): ReturnType<typeof createWorldLifeController> {
    const npcs = this.npcs && {
      archetypes: this.npcs.archetypes,
      vehicles: this.npcs.vehicles,
      release() {},
    };
    if (!this.staticShadows)
      return createWorldLifeController(this.root, this.state?.life, { npcs });
    if (this.staticLife) {
      this.staticLife.reset();
    } else {
      this.staticLife = createWorldLifeController(this.root, this.state?.life, { npcs });
    }
    return this.staticLife;
  }

  private attachScene(
    camera: THREE.PerspectiveCamera,
    life: ReturnType<typeof createWorldLifeController>,
    first: boolean,
  ): void {
    const { atmo } = this.host;
    if (first) {
      atmo.attach(this.root, camera);
      if (this.waterMeshes.length > 0)
        this.water = mountAshfoxWorldWater(this.root, { quality: this.host.quality });
      this.attached = true;
    } else if (!this.staticShadows && life.group.children.length > 0) {
      atmo.prepareRoot(life.group);
    }
  }

  private updateWater(first: boolean): void {
    if (!this.water) return;
    this.water.update(first ? 1.2 : 0, this.host.atmo.getWaterEnv());
  }

  private bindOutput(
    life: ReturnType<typeof createWorldLifeController>,
    first: boolean,
    onPrepared?: WorldPreparedHook,
  ): void {
    const root = first || onPrepared ? this.root : life.group;
    if (root === life.group && (this.staticShadows || !root.children.length)) return;
    pinWorldPrecision(root);
    this.output.bindRoot(root);
  }

  private prepareShadows(
    camera: THREE.PerspectiveCamera,
    stageName: string,
    onPrepared?: WorldPreparedHook,
  ): string {
    const shadowView = JSON.stringify([
      camera.matrixWorld.elements,
      camera.projectionMatrix.elements,
      stageName,
    ]);
    this.host.renderer.shadowMap.autoUpdate =
      Boolean(onPrepared) || !this.staticShadows || shadowView !== this.lastShadowView;
    return shadowView;
  }

  private draw(
    payload: WorldObservationPayload,
    camera: THREE.PerspectiveCamera,
    look: WorldObservationLook,
    windSpeed: number,
    onRain: CaptureHooks['onRain'],
  ): void {
    const { scene, renderer, post } = this.host;
    const rain = createRainStreaks(camera, look.rain, windSpeed, this.rainMaterial, this.sheltered);
    if (rain) {
      bindReceiverMask(this.rainMaterial);
      this.output.bind(this.rainMaterial);
      scene.add(rain);
    }
    try {
      if (rain) onRain?.(rain);
      post.setEnabled(!payload.transparent);
      if (payload.transparent)
        drawTransparentWorld(renderer, scene, camera, this.water, this.output);
      else post.render(camera);
    } finally {
      if (rain) {
        rain.removeFromParent();
        rain.geometry.dispose();
      }
    }
  }

  dispose(): void {
    this.staticLife?.dispose();
    this.staticLife = undefined;
    this.water?.dispose();
    this.water = undefined;
    for (const [mesh, material] of this.waterMeshes) mesh.material = material;
    this.rainMaterial.dispose();
    this.npcs?.release();
    disposeObservationWorld(this.root);
  }
}

const structureKey = (payload: WorldObservationPayload): string =>
  JSON.stringify(Object.entries(payload.structures ?? {}).sort(([a], [b]) => a.localeCompare(b)));

/** Owns WebGL resources for consecutive captures; the tier and asset URLs identify a scope. */
export class WorldObservationRenderer {
  private readonly canvas = document.createElement('canvas');
  private readonly loader = createWorldGlbLoader();
  private readonly renderer: THREE.WebGLRenderer;
  private host?: WorldRenderHost;
  private world?: ObservationWorld;

  constructor(width: number, height: number) {
    this.renderer = createWorldRenderer(this.canvas, width, height);
  }

  private acquireHost(quality: WorldObservationLook['quality']): WorldRenderHost {
    if (this.host?.quality === quality) return this.host;
    this.releaseHost();
    const scene = new THREE.Scene();
    const renderer = this.renderer;
    const atmo = createAshfoxWorldAtmosphere(scene, renderer, { quality });
    try {
      const post = createAshfoxWorldPost(renderer, scene, { quality });
      this.host = { quality, scene, renderer, atmo, post };
      return this.host;
    } catch (error) {
      atmo.dispose();
      throw error;
    }
  }

  async capture(
    payload: WorldObservationPayload,
    width: number,
    height: number,
    options?: CaptureHooks,
  ): Promise<{ readonly mime: 'image/png'; readonly data: string }> {
    try {
      if (this.canvas.width !== width || this.canvas.height !== height)
        this.renderer.setSize(width, height, false);
      const host = this.acquireHost(payload.look.quality);
      if (
        this.world?.manifestUrl !== payload.manifestUrl ||
        this.world.structuresKey !== structureKey(payload)
      ) {
        this.releaseWorld();
        this.world = await ObservationWorld.load(this.loader, host, payload);
      }
      this.world.render(payload, width / height, options);
      return {
        mime: 'image/png',
        data: this.canvas.toDataURL('image/png').split(',')[1]!,
      };
    } catch (error) {
      this.releaseHost();
      throw error;
    }
  }

  private releaseWorld(): void {
    if (!this.host || !this.world) return;
    this.host.atmo.detach();
    this.world.dispose();
    this.world = undefined;
    this.host.scene.userData = {};
  }

  private releaseHost(): void {
    if (!this.host) return;
    this.releaseWorld();
    this.host.post.dispose();
    this.host.atmo.dispose();
    this.host = undefined;
  }

  dispose(): void {
    this.releaseHost();
    this.renderer.dispose();
  }
}
