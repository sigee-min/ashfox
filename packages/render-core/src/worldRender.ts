import * as THREE from 'three';
import * as MeshoptModule from 'three/examples/jsm/libs/meshopt_decoder.module.js';
import { GLTFLoader } from 'three/examples/jsm/loaders/GLTFLoader.js';
import { WORLD_WEATHER_PRESETS } from '@ashfox/engine-core/exports/worldSdk';
import { WETNESS_TUNING } from '../../../library/sdk/spec/wetness';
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

const drawTransparentWorld = (
  renderer: THREE.WebGLRenderer,
  scene: THREE.Scene,
  camera: THREE.Camera,
  water: ReturnType<typeof mountAshfoxWorldWater> | undefined,
): void => {
  water?.renderReflection(renderer, scene, camera);
  const sky = scene.getObjectByName('ashfoxWorldSky');
  if (sky) sky.visible = false;
  // Only the background is transparent. Foreground materials still need USE_FOG.
  renderer.setClearColor(0x000000, 0);
  camera.layers.enable(2);
  try {
    renderer.render(scene, camera);
  } finally {
    camera.layers.disable(2);
    if (sky) sky.visible = true;
  }
};

const applyMaterialWetness = (
  mat: THREE.Material,
  look: WorldObservationLook,
  scene: THREE.Scene,
  seen: Set<THREE.Material>,
): (() => void) | undefined => {
  const std = mat as THREE.MeshStandardMaterial;
  if (
    !std.isMeshStandardMaterial ||
    std.blending === THREE.AdditiveBlending ||
    std.name === 'world_water' ||
    std.name === 'world_water_cascade' ||
    seen.has(mat)
  ) {
    return;
  }
  seen.add(mat);
  const color = std.color.clone();
  const roughness = std.roughness;
  const envMap = std.envMap;
  const envRotation = std.envMapRotation.clone();
  const envIntensity = std.envMapIntensity;
  std.color.multiplyScalar(1 - WETNESS_TUNING.porosityDarkening * look.wetness);
  std.roughness = Math.max(
    std.roughness * (1 - WETNESS_TUNING.roughnessDrop * look.wetness),
    WETNESS_TUNING.minWetRoughness,
  );
  // Three uses scene.environmentIntensity for inherited maps. Bind the atmosphere's
  // borrowed PMREM explicitly so this wet material's intensity drives the actual shader.
  if (!std.envMap) {
    std.envMap = scene.environment;
    std.envMapRotation.copy(scene.environmentRotation);
    std.envMapIntensity = scene.environmentIntensity;
  }
  const wetEnvironmentScale = look.reflections === 'off' ? -1 : 1.25;
  std.envMapIntensity *= 1 + wetEnvironmentScale * look.wetness;
  std.needsUpdate = true;
  return () => {
    std.color.copy(color);
    std.roughness = roughness;
    std.envMap = envMap;
    std.envMapRotation.copy(envRotation);
    std.envMapIntensity = envIntensity;
    std.needsUpdate = true;
  };
};

const applyWorldObservationWetness = (
  root: THREE.Object3D,
  look: WorldObservationLook,
  scene: THREE.Scene,
): (() => void) => {
  const restore: (() => void)[] = [];
  if (look.wetness <= 0) return () => {};
  const seen = new Set<THREE.Material>();
  root.traverse((obj) => {
    const mesh = obj as THREE.Mesh;
    if (!mesh.isMesh) return;
    for (const mat of Array.isArray(mesh.material) ? mesh.material : [mesh.material]) {
      const reset = mat && applyMaterialWetness(mat, look, scene, seen);
      if (reset) restore.push(reset);
    }
  });
  return () => restore.forEach((reset) => reset());
};

const hashUnit = (seed: number): number => {
  const x = Math.imul(seed ^ (seed >>> 16), 0x45d9f3b);
  const y = Math.imul(x ^ (x >>> 16), 0x45d9f3b);
  return ((y ^ (y >>> 16)) >>> 0) / 4294967295;
};

const createRainStreaks = (
  camera: THREE.PerspectiveCamera,
  rain: number,
  windSpeed: number,
): THREE.LineSegments | null => {
  if (rain <= 0) return null;
  const count = Math.max(24, Math.round(rain * 320));
  const positions = new Float32Array(count * 6);
  const forward = new THREE.Vector3();
  const right = new THREE.Vector3();
  const up = new THREE.Vector3();
  camera.getWorldDirection(forward);
  camera.matrixWorld.extractBasis(right, up, new THREE.Vector3());
  const halfTan = Math.tan(THREE.MathUtils.degToRad(camera.fov * 0.5));
  const slant = Math.min(0.45, windSpeed * 0.03);
  for (let i = 0; i < count; i++) {
    const depth = 4 + hashUnit(i * 3 + 1) * 24;
    const spanY = depth * halfTan * 1.15;
    const spanX = spanY * camera.aspect;
    const ox = (hashUnit(i * 3 + 2) * 2 - 1) * spanX;
    const oy = (hashUnit(i * 3 + 3) * 2 - 1) * spanY;
    const bx = camera.position.x + forward.x * depth + right.x * ox + up.x * oy;
    const by = camera.position.y + forward.y * depth + right.y * ox + up.y * oy;
    const bz = camera.position.z + forward.z * depth + right.z * ox + up.z * oy;
    const len = 0.7 + rain * 0.8;
    positions.set([bx, by, bz, bx + slant * len, by - len, bz], i * 6);
  }
  const geometry = new THREE.BufferGeometry();
  geometry.setAttribute('position', new THREE.BufferAttribute(positions, 3));
  const material = new THREE.LineBasicMaterial({
    color: 0xd8e4f0,
    transparent: true,
    opacity: 0.25 + rain * 0.35,
    depthWrite: false,
  });
  const lines = new THREE.LineSegments(geometry, material);
  lines.name = 'ashfoxWorldRain';
  lines.frustumCulled = false;
  return lines;
};

type Atmosphere = ReturnType<typeof createAshfoxWorldAtmosphere>;
type WorldPreparedHook = (frame: {
  readonly worldRoot: THREE.Group;
  readonly lifeGroup: THREE.Group;
}) => void;

class ObservationStage {
  private explicitStage?: string;
  private multiplier = 1;

  apply(
    atmo: Atmosphere,
    state: AshfoxWorldStateMeta | undefined,
    requestedStage: WorldObservationPayload['stage'],
    look: WorldObservationLook,
  ): { readonly stageName: string; readonly windSpeed: number } {
    const weather = WORLD_WEATHER_PRESETS[look.weather];
    const targetStage = requestedStage ?? state?.defaultStage;
    const stage = state?.timeStages.find((entry) => entry.stage === targetStage);
    if (stage && (requestedStage !== undefined || weather.fogMultiplier !== 1)) {
      if (this.explicitStage !== stage.stage || this.multiplier !== weather.fogMultiplier) {
        atmo.setStage(stage, { weatherMultiplier: weather.fogMultiplier, bake: true });
      }
      this.explicitStage = stage.stage;
      this.multiplier = weather.fogMultiplier;
    } else if (this.explicitStage !== undefined) {
      atmo.resetStage();
      this.explicitStage = undefined;
      this.multiplier = 1;
    }
    atmo.setEnabled(true);
    return { stageName: stage?.stage ?? state?.defaultStage ?? '', windSpeed: weather.windSpeed };
  }
}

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
    const npcs = this.npcs && { archetypes: this.npcs.archetypes, release() {} };
    const life = createWorldLifeController(this.root, this.state?.life, { npcs });
    try {
      if (!this.attached) {
        atmo.attach(this.root, camera);
        this.attached = true;
      } else {
        atmo.prepareRoot(life.group);
      }
      const { stageName, windSpeed } = this.stage.apply(atmo, this.state, payload.stage, look);
      life.update(1, stageName, { x: windSpeed, z: 0 }, camera.position);
      atmo.updateStill(camera);
      onPrepared?.({ worldRoot: this.root, lifeGroup: life.group });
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
    const rain = createRainStreaks(camera, look.rain, windSpeed);
    if (rain) scene.add(rain);
    let water: ReturnType<typeof captureWater> | undefined;
    try {
      water = captureWater(this.root, atmo, this.waterMeshes);
      post.setEnabled(!payload.transparent);
      if (payload.transparent) drawTransparentWorld(renderer, scene, camera, water?.water);
      else post.render(camera);
    } finally {
      water?.dispose();
      if (rain) {
        rain.removeFromParent();
        rain.geometry.dispose();
        (rain.material as THREE.Material).dispose();
      }
      restoreWetness();
    }
  }

  dispose(): void {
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
      return { mime: 'image/png', data: this.canvas.toDataURL('image/png').split(',')[1]! };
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
