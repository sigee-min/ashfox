import * as THREE from 'three';
import * as MeshoptModule from 'three/examples/jsm/libs/meshopt_decoder.module.js';
import { GLTFLoader } from 'three/examples/jsm/loaders/GLTFLoader.js';
import {
  computeWorldFrustumPlanes,
  createAshfoxWorldAtmosphere,
  createAshfoxWorldPost,
  createWorldLifeController,
  loadWorldNpcKit,
  mountAshfoxWorldWater,
  prepareAshfoxTemplate,
  resolveRelUrl,
  type AshfoxWorldLifeMeta,
  type AshfoxWorldNpcKit,
  type AshfoxWorldStateMeta,
} from '../../../library/sdk/three/adapters/v185';
import { disposeGlbTree } from './glbLoad';
import type {
  WorldObservationLook,
  WorldObservationReflections,
  WorldObservationWeather,
} from './observation/contract';
import { loadWorldFromManifestUrl } from './worldLoader';

export interface WorldObservationPayload {
  readonly manifestUrl: string;
  readonly structures?: Readonly<Record<string, string>>;
  readonly camPos: readonly [number, number, number];
  readonly lookAt: readonly [number, number, number];
  readonly fovDeg?: number;
  readonly stage?: string;
  readonly look: WorldObservationLook;
  readonly transparent?: boolean;
}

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
        acquire: async (url) => ({ ...(await loadGlb(loader, url)), animations: [] }),
        release: (template) => disposeGlbTree(template.scene),
      })
    : undefined;

const createWorldRenderer = (
  canvas: HTMLCanvasElement,
  width: number,
  height: number,
  transparent: boolean,
): THREE.WebGLRenderer => {
  const renderer = new THREE.WebGLRenderer({
    canvas,
    antialias: true,
    preserveDrawingBuffer: true,
    alpha: transparent,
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
  water: ReturnType<typeof mountAshfoxWorldWater>,
): void => {
  const sky = scene.getObjectByName('ashfoxWorldSky');
  if (sky) sky.visible = false;
  scene.fog = null;
  water.renderReflection(renderer, scene, camera);
  renderer.setClearColor(0x000000, 0);
  camera.layers.enable(2);
  renderer.render(scene, camera);
  camera.layers.disable(2);
};

interface ObservationWeatherPreset {
  readonly fogMultiplier: number;
  readonly windSpeed: number;
}

const WEATHER_FALLBACKS: Readonly<Record<WorldObservationWeather, ObservationWeatherPreset>> = {
  clear: { fogMultiplier: 1, windSpeed: 2.5 },
  rain: { fogMultiplier: 1.6, windSpeed: 7.5 },
  snowstorm: { fogMultiplier: 2.1, windSpeed: 12 },
  ashfall: { fogMultiplier: 1.9, windSpeed: 5.5 },
};

const WET_ENV_SCALE: Readonly<Record<WorldObservationReflections, number>> = {
  off: -0.65,
  puddle_env: 1.25,
  ssr: 2.1,
};

const WET_MIN_ROUGHNESS: Readonly<Record<WorldObservationReflections, number>> = {
  off: 0.14,
  puddle_env: 0.08,
  ssr: 0.05,
};

const resolveWeatherPreset = (
  state: AshfoxWorldStateMeta | undefined,
  weather: WorldObservationWeather,
): ObservationWeatherPreset =>
  state?.weatherPresets.find((entry) => entry.preset === weather) ?? WEATHER_FALLBACKS[weather];

const applyMaterialWetness = (
  mat: THREE.Material,
  look: WorldObservationLook,
  seen: Set<THREE.Material>,
): void => {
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
  std.color.multiplyScalar(1 - 0.42 * look.wetness);
  std.roughness = Math.max(
    std.roughness * (1 - 0.65 * look.wetness),
    WET_MIN_ROUGHNESS[look.reflections],
  );
  std.envMapIntensity = Math.max(
    0.15,
    std.envMapIntensity * (1 + WET_ENV_SCALE[look.reflections] * look.wetness),
  );
  std.needsUpdate = true;
};

const applyWorldObservationWetness = (root: THREE.Object3D, look: WorldObservationLook): void => {
  if (look.wetness <= 0) return;
  const seen = new Set<THREE.Material>();
  root.traverse((obj) => {
    const mesh = obj as THREE.Mesh;
    if (!mesh.isMesh) return;
    const mats = Array.isArray(mesh.material) ? mesh.material : [mesh.material];
    for (const mat of mats) {
      if (mat) applyMaterialWetness(mat, look, seen);
    }
  });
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
    const idx = i * 6;
    positions[idx] = bx;
    positions[idx + 1] = by;
    positions[idx + 2] = bz;
    positions[idx + 3] = bx + slant * len;
    positions[idx + 4] = by - len;
    positions[idx + 5] = bz;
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

const applyWorldObservationAtmo = (
  atmo: ReturnType<typeof createAshfoxWorldAtmosphere>,
  state: AshfoxWorldStateMeta | undefined,
  payload: WorldObservationPayload,
): { readonly stageName: string; readonly windSpeed: number } => {
  const weather = resolveWeatherPreset(state, payload.look.weather);
  const targetStage = payload.stage ?? state?.defaultStage;
  const stage = state?.timeStages.find((entry) => entry.stage === targetStage);
  if (stage && (payload.stage !== undefined || weather.fogMultiplier !== 1)) {
    atmo.setStage(stage, { weatherMultiplier: weather.fogMultiplier, bake: true });
  }
  atmo.setEnabled(true);
  return { stageName: stage?.stage ?? state?.defaultStage ?? '', windSpeed: weather.windSpeed };
};

const disposeObservationWorld = (root: THREE.Object3D): void => {
  (root.userData as { terrainHeightMap?: THREE.Texture }).terrainHeightMap?.dispose();
  disposeGlbTree(root);
};

/**
 * Renders a compiled Ashfox world bundle using the canonical `@ashfox/engine-core`
 * Three.js atmosphere, clouds, Rayleigh/Mie aerial perspective, CSM, Bloom/ACES
 * post pipeline, and shared water shader.
 */
export const renderWorldObservation = async (
  payload: WorldObservationPayload,
  width: number,
  height: number,
): Promise<{ readonly mime: 'image/png'; readonly data: string }> => {
  const canvas = document.createElement('canvas');
  canvas.width = width;
  canvas.height = height;
  const transparent = Boolean(payload.transparent);
  const renderer = createWorldRenderer(canvas, width, height, transparent);
  const scene = new THREE.Scene();
  const loader = createWorldGlbLoader();
  const atmo = createAshfoxWorldAtmosphere(scene, renderer);
  const post = createAshfoxWorldPost(renderer, scene);
  let worldRoot: THREE.Group | null = null;
  let life: ReturnType<typeof createWorldLifeController> | undefined;
  let water: ReturnType<typeof mountAshfoxWorldWater> | null = null;
  let rainStreaks: THREE.LineSegments | null = null;

  try {
    const bundle = await loadWorldFromManifestUrl(payload.manifestUrl, {
      structures: payload.structures,
      loadGlb: (url) => loadGlb(loader, url),
    });
    worldRoot = bundle.scene;
    scene.add(worldRoot);
    const camera = buildObservationCamera(worldRoot, payload, width / height);
    const state = bundle.manifest.worldState;
    const npcs = await loadObservationNpcs(loader, payload.manifestUrl, state?.life);
    life = createWorldLifeController(worldRoot, state?.life, { npcs });
    atmo.attach(worldRoot, camera);
    const { stageName, windSpeed } = applyWorldObservationAtmo(atmo, state, payload);
    applyWorldObservationWetness(worldRoot, payload.look);
    rainStreaks = createRainStreaks(camera, payload.look.rain, windSpeed);
    if (rainStreaks) scene.add(rainStreaks);
    life.update(1, stageName, { x: windSpeed, z: 0 }, camera.position);
    atmo.update(camera, 0);
    water = mountAshfoxWorldWater(worldRoot);
    water.update(1.2, atmo.getWaterEnv());
    if (transparent) drawTransparentWorld(renderer, scene, camera, water);
    else {
      post.setEnabled(true);
      post.render(camera);
    }
    return { mime: 'image/png', data: canvas.toDataURL('image/png').split(',')[1]! };
  } finally {
    if (rainStreaks) {
      rainStreaks.geometry.dispose();
      (rainStreaks.material as THREE.Material).dispose();
    }
    life?.dispose();
    water?.dispose();
    post.dispose();
    atmo.dispose();
    if (worldRoot) disposeObservationWorld(worldRoot);
    renderer.dispose();
  }
};
