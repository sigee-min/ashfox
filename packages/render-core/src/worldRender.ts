import * as THREE from 'three';
import * as MeshoptModule from 'three/examples/jsm/libs/meshopt_decoder.module.js';
import { GLTFLoader } from 'three/examples/jsm/loaders/GLTFLoader.js';
import {
  computeWorldFrustumPlanes,
  createAshfoxWorldAtmosphere,
  createAshfoxWorldPost,
  createWorldLifeController,
  isWorldWaterMesh,
  loadWorldNpcKit,
  mountAshfoxWorldWater,
  prepareAshfoxTemplate,
  resolveRelUrl,
  type AshfoxWorldLifeMeta,
  type AshfoxWorldNpcKit,
  type AshfoxWorldStateMeta,
} from '../../../library/sdk/three/adapters/v185';
import { disposeGlbTree } from './glbLoad';
import {
  resolveWorldObservationLook,
  type WorldObservationLook,
  type WorldObservationPayload,
} from './observation/contract';
import { loadWorldFromManifestUrl } from './worldLoader';
import { ObservationStage, applyWorldObservationWetness, createRainStreaks } from './worldLook';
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
  life?.residents.length
    ? loadWorldNpcKit(life.archetypes, {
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
  renderer.outputColorSpace = THREE.SRGBColorSpace;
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
  camera.layers.enable(1);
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

/** The water controller owns transient reflection/underwater state, not the loaded GLB materials. */
const captureWater = (root: THREE.Group, atmo: Atmosphere, meshes: readonly THREE.Mesh[]) => {
  if (meshes.length === 0) return undefined;
  const originals = meshes.map((mesh) => ({
    mesh,
    material: mesh.material,
    layers: mesh.layers.mask,
  }));
  const water = mountAshfoxWorldWater(root);
  water.update(1.2, atmo.getWaterEnv());
  return {
    water,
    dispose() {
      water.dispose();
      for (const { mesh, material, layers } of originals) {
        mesh.material = material;
        mesh.layers.mask = layers;
      }
    },
  };
};

interface WorldRenderHost {
  readonly scene: THREE.Scene;
  readonly renderer: THREE.WebGLRenderer;
  readonly atmo: Atmosphere;
  readonly post: ReturnType<typeof createAshfoxWorldPost>;
}

class ObservationWorld {
  private readonly stage = new ObservationStage();
  private readonly output = new ObservationOutput();
  // Keep the rain shader alive when consecutive wet views change only reflections.
  private readonly rainMaterial = new THREE.LineBasicMaterial({
    color: 0xd8e4f0,
    transparent: true,
    depthWrite: false,
  });
  private attached = false;
  private lastShadowView?: string;
  private readonly staticShadows: boolean;
  private readonly waterMeshes: THREE.Mesh[] = [];

  constructor(
    readonly manifestUrl: string,
    readonly structuresKey: string,
    private readonly host: WorldRenderHost,
    private readonly root: THREE.Group,
    private readonly state: AshfoxWorldStateMeta | undefined,
    private readonly npcs: AshfoxWorldNpcKit | undefined,
  ) {
    const life = state?.life;
    root.traverse((obj) => {
      if (isWorldWaterMesh(obj)) this.waterMeshes.push(obj);
    });
    // Water renders an additional reflected camera, while residents, animals and vehicles
    // can animate shadow-casting geometry. Only reuse a static world's exact shadow view.
    this.staticShadows =
      this.waterMeshes.length === 0 &&
      !life?.residents.length &&
      !life?.animals.length &&
      !life?.vehicles?.length;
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
      );
    } catch (error) {
      disposeObservationWorld(bundle.scene);
      throw error;
    }
  }

  render(payload: WorldObservationPayload, aspect: number, onPrepared?: WorldPreparedHook): void {
    const { scene, renderer, atmo } = this.host;
    if (!this.attached) scene.add(this.root);
    const look = resolveWorldObservationLook(payload.look);
    const camera = buildObservationCamera(this.root, payload, aspect);
    // Each still starts at the same simulation instant. The shared NPC templates belong to
    // this loaded scope, not to the transient life controller.
    const npcs = this.npcs && {
      archetypes: this.npcs.archetypes,
      release() {},
    };
    const life = createWorldLifeController(this.root, this.state?.life, {
      npcs,
    });
    try {
      const first = !this.attached;
      if (first) {
        atmo.attach(this.root, camera);
        this.attached = true;
      } else {
        atmo.prepareRoot(life.group);
      }
      const { stageName, windSpeed } = this.stage.apply(atmo, this.state, payload.stage, look);
      life.update(1, stageName, { x: windSpeed, z: 0 }, camera.position);
      atmo.updateStill(camera);
      onPrepared?.({ worldRoot: this.root, lifeGroup: life.group });
      this.output.bindRoot(first || onPrepared ? this.root : life.group);
      const shadowView = JSON.stringify([
        camera.matrixWorld.elements,
        camera.projectionMatrix.elements,
        stageName,
      ]);
      renderer.shadowMap.autoUpdate =
        Boolean(onPrepared) || !this.staticShadows || shadowView !== this.lastShadowView;
      this.draw(payload, camera, look, windSpeed);
      this.lastShadowView = shadowView;
    } finally {
      renderer.shadowMap.autoUpdate = true;
      life.dispose();
    }
  }

  private draw(
    payload: WorldObservationPayload,
    camera: THREE.PerspectiveCamera,
    look: WorldObservationLook,
    windSpeed: number,
  ): void {
    const { scene, renderer, atmo, post } = this.host;
    const restoreWetness = applyWorldObservationWetness(this.root, look, scene);
    const rain = createRainStreaks(camera, look.rain, windSpeed, this.rainMaterial);
    if (rain) {
      this.output.bind(this.rainMaterial);
      scene.add(rain);
    }
    let water: ReturnType<typeof captureWater> | undefined;
    try {
      water = captureWater(this.root, atmo, this.waterMeshes);
      for (const mesh of this.waterMeshes) this.output.bindRoot(mesh);
      post.setEnabled(!payload.transparent);
      if (payload.transparent)
        drawTransparentWorld(renderer, scene, camera, water?.water, this.output);
      else post.render(camera);
    } finally {
      water?.dispose();
      if (rain) {
        rain.removeFromParent();
        rain.geometry.dispose();
      }
      restoreWetness();
    }
  }

  dispose(): void {
    this.rainMaterial.dispose();
    this.npcs?.release();
    disposeObservationWorld(this.root);
  }
}

const structureKey = (payload: WorldObservationPayload): string =>
  JSON.stringify(Object.entries(payload.structures ?? {}).sort(([a], [b]) => a.localeCompare(b)));

/** Owns WebGL resources for consecutive captures; the manifest and structure URLs identify a scope. */
export class WorldObservationRenderer {
  private readonly canvas = document.createElement('canvas');
  private readonly loader = createWorldGlbLoader();
  private readonly host: WorldRenderHost;
  private world?: ObservationWorld;

  constructor(width: number, height: number) {
    const scene = new THREE.Scene();
    const renderer = createWorldRenderer(this.canvas, width, height);
    const atmo = createAshfoxWorldAtmosphere(scene, renderer);
    const post = createAshfoxWorldPost(renderer, scene);
    this.host = { scene, renderer, atmo, post };
  }

  async capture(
    payload: WorldObservationPayload,
    width: number,
    height: number,
    options?: { readonly onPrepared?: WorldPreparedHook },
  ): Promise<{ readonly mime: 'image/png'; readonly data: string }> {
    try {
      if (
        this.world?.manifestUrl !== payload.manifestUrl ||
        this.world.structuresKey !== structureKey(payload)
      ) {
        this.releaseWorld();
        this.world = await ObservationWorld.load(this.loader, this.host, payload);
      }
      if (this.canvas.width !== width || this.canvas.height !== height)
        this.host.renderer.setSize(width, height, false);
      this.world.render(payload, width / height, options?.onPrepared);
      return {
        mime: 'image/png',
        data: this.canvas.toDataURL('image/png').split(',')[1]!,
      };
    } catch (error) {
      this.releaseWorld();
      throw error;
    }
  }

  private releaseWorld(): void {
    this.host.atmo.detach();
    this.world?.dispose();
    this.world = undefined;
    this.host.scene.userData = {};
  }

  dispose(): void {
    this.releaseWorld();
    this.host.post.dispose();
    this.host.atmo.dispose();
    this.host.renderer.dispose();
  }
}
