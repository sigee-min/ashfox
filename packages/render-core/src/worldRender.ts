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
} from '../../../library/sdk/three/adapters/v185';
import { disposeGlbTree } from './glbLoad';
import { loadWorldFromManifestUrl } from './worldLoader';

export interface WorldObservationPayload {
  readonly manifestUrl: string;
  readonly structures?: Readonly<Record<string, string>>;
  readonly camPos: readonly [number, number, number];
  readonly lookAt: readonly [number, number, number];
  readonly fovDeg?: number;
  readonly stage?: string;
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

  try {
    const bundle = await loadWorldFromManifestUrl(payload.manifestUrl, {
      structures: payload.structures,
      loadGlb: (url) => loadGlb(loader, url),
    });
    worldRoot = bundle.scene;
    scene.add(worldRoot);
    const camera = buildObservationCamera(worldRoot, payload, width / height);
    atmo.attach(worldRoot, camera);
    const stage = bundle.manifest.worldState?.timeStages.find(
      (entry) => entry.stage === payload.stage,
    );
    if (stage) atmo.setStage(stage, { bake: true });
    atmo.setEnabled(true);
    const state = bundle.manifest.worldState;
    const npcs = await loadObservationNpcs(loader, payload.manifestUrl, state?.life);
    life = createWorldLifeController(worldRoot, state?.life, { npcs });
    const wind = { x: state?.weatherPresets[0]?.windSpeed ?? 0, z: 0 };
    life.update(1, stage?.stage ?? state?.defaultStage ?? '', wind, camera.position);
    atmo.update(camera, 0);
    water = mountAshfoxWorldWater(worldRoot);
    water.update(1.2, atmo.getWaterEnv());
    if (transparent) drawTransparentWorld(renderer, scene, camera, water);
    else {
      post.setEnabled(true);
      post.render(camera);
    }
    return {
      mime: 'image/png',
      data: canvas.toDataURL('image/png').split(',')[1]!,
    };
  } finally {
    life?.dispose();
    water?.dispose();
    post.dispose();
    atmo.dispose();
    if (worldRoot) disposeObservationWorld(worldRoot);
    renderer.dispose();
  }
};
