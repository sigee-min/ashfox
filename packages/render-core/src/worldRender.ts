import * as THREE from 'three';
import { GLTFLoader } from 'three/examples/jsm/loaders/GLTFLoader.js';
import {
  DEFAULT_ASHFOX_SETTINGS,
  WORLD_WATER_FRAGMENT_GLSL,
  WORLD_WATER_VERTEX_GLSL,
} from '@ashfox/engine-core';
import { prepareAshfoxScene } from './glbPrepare';
import { STUDIO_RENDERER_CONFIG } from './viewportEnvironment';

export interface WorldObservationPayload {
  readonly manifestUrl: string;
  readonly structures?: Readonly<Record<string, string>>;
  readonly camPos: readonly [number, number, number];
  readonly lookAt: readonly [number, number, number];
  readonly fovDeg?: number;
  readonly transparent?: boolean;
}

interface ManifestChunk {
  readonly cx: number;
  readonly cz: number;
}

interface ManifestPlacement {
  readonly structure: string;
  readonly alias?: string;
  readonly position: readonly [number, number, number];
  readonly facingDeg?: number;
}

interface ManifestStage {
  readonly stage?: string;
  readonly skyColor?: string;
  readonly horizonColor?: string;
  readonly fogColor?: string;
  readonly fogDensity?: number;
  readonly ambientRgb?: readonly [number, number, number];
  readonly sunAzimuthDeg?: number;
  readonly sunElevationDeg?: number;
}

interface WorldManifestDoc {
  readonly chunks?: readonly ManifestChunk[];
  readonly horizonFile?: string;
  readonly canopyFile?: string;
  readonly settlements?: readonly { readonly placements?: readonly ManifestPlacement[] }[];
  readonly worldState?: {
    readonly defaultStage?: string;
    readonly timeStages?: readonly ManifestStage[];
  };
}

interface ResolvedAtmosphere {
  readonly sky: THREE.Color;
  readonly horizon: THREE.Color;
  readonly fog: THREE.Color;
  readonly fogDensity: number;
  readonly ambient: THREE.Color;
  readonly sunDir: THREE.Vector3;
  readonly sunColor: THREE.Color;
}

interface WaterMeshState {
  readonly meshes: THREE.Mesh[];
  readonly rippleMap: THREE.Texture | null;
  readonly hasDepth: boolean;
  readonly exported: Record<string, unknown> | undefined;
}

const resolveRelativeUrl = (relPath: string, baseUrl: string): string =>
  new URL(relPath, baseUrl).href;

const resolveAtmosphere = (worldState?: WorldManifestDoc['worldState']): ResolvedAtmosphere => {
  const stages = Array.isArray(worldState?.timeStages) ? worldState.timeStages : [];
  const named = (name?: string) => (name ? stages.find((s) => s.stage === name) : undefined);
  const stage = named(worldState?.defaultStage) ?? named('noon') ?? stages[0];
  const sky = new THREE.Color(stage?.skyColor ?? '#5c93d4');
  const horizon = new THREE.Color(stage?.horizonColor ?? '#c6dff4');
  const fog = new THREE.Color(stage?.fogColor ?? '#cfe4f7').lerp(horizon, 0.35);
  const amb = stage?.ambientRgb ?? [0.88, 0.91, 0.96];
  const azRad = THREE.MathUtils.degToRad(stage?.sunAzimuthDeg ?? 205);
  const elRad = THREE.MathUtils.degToRad(Math.max(18, stage?.sunElevationDeg ?? 52));
  const sunDir = new THREE.Vector3(
    Math.sin(azRad) * Math.cos(elRad),
    Math.sin(elRad),
    Math.cos(azRad) * Math.cos(elRad),
  ).normalize();
  return {
    sky,
    horizon,
    fog,
    fogDensity: stage?.fogDensity ?? 0.0012,
    ambient: new THREE.Color(amb[0], amb[1], amb[2]),
    sunDir,
    sunColor: new THREE.Color(1.0, 0.96, 0.88),
  };
};

const createSkyBackdropTexture = (sky: THREE.Color, horizon: THREE.Color): THREE.CanvasTexture => {
  const c = document.createElement('canvas');
  c.width = 4;
  c.height = 128;
  const ctx = c.getContext('2d')!;
  const grad = ctx.createLinearGradient(0, 0, 0, 128);
  grad.addColorStop(0.0, `#${sky.getHexString()}`);
  grad.addColorStop(0.62, `#${horizon.getHexString()}`);
  grad.addColorStop(1.0, `#${horizon.clone().multiplyScalar(0.86).getHexString()}`);
  ctx.fillStyle = grad;
  ctx.fillRect(0, 0, 4, 128);
  const tex = new THREE.CanvasTexture(c);
  tex.colorSpace = THREE.SRGBColorSpace;
  return tex;
};

const isWaterMesh = (obj: THREE.Object3D): obj is THREE.Mesh => {
  if (!(obj instanceof THREE.Mesh)) return false;
  if (obj.name.endsWith('_water')) return true;
  const mats = Array.isArray(obj.material) ? obj.material : [obj.material];
  return mats.some((m) => m?.name === 'world_water');
};

const readMaterialWaterInfo = (
  mats: readonly THREE.Material[],
): { readonly ripple: THREE.Texture | null; readonly cfg: Record<string, unknown> | undefined } => {
  let ripple: THREE.Texture | null = null;
  let cfg: Record<string, unknown> | undefined;
  for (const m of mats) {
    const std = m as THREE.MeshStandardMaterial;
    const raw = m?.userData?.ashfoxWater;
    if (!cfg && raw && typeof raw === 'object') cfg = raw as Record<string, unknown>;
    if (!ripple && std?.normalMap) ripple = std.normalMap;
  }
  return { ripple, cfg };
};

const collectWaterMeshState = (root: THREE.Object3D): WaterMeshState => {
  const meshes: THREE.Mesh[] = [];
  let rippleMap: THREE.Texture | null = null;
  let hasDepth = false;
  let exported: Record<string, unknown> | undefined;
  root.traverse((obj) => {
    if (!isWaterMesh(obj)) return;
    meshes.push(obj);
    if (obj.geometry?.getAttribute('_water_depth')) hasDepth = true;
    const mats = Array.isArray(obj.material) ? obj.material : [obj.material];
    const info = readMaterialWaterInfo(mats);
    exported = exported ?? info.cfg;
    rippleMap = rippleMap ?? info.ripple;
  });
  return { meshes, rippleMap, hasDepth, exported };
};

const readWaterNum = (cfg: Record<string, unknown> | undefined, key: string, fallback: number) =>
  typeof cfg?.[key] === 'number' ? (cfg[key] as number) : fallback;

const mountWaterShader = (
  root: THREE.Object3D,
  atmo: ResolvedAtmosphere,
): THREE.ShaderMaterial | null => {
  const { meshes, rippleMap, hasDepth, exported } = collectWaterMeshState(root);
  if (meshes.length === 0) return null;
  const defaults = DEFAULT_ASHFOX_SETTINGS.water;
  const mat = new THREE.ShaderMaterial({
    vertexShader: WORLD_WATER_VERTEX_GLSL,
    fragmentShader: WORLD_WATER_FRAGMENT_GLSL,
    transparent: true,
    depthWrite: false,
    side: THREE.DoubleSide,
    uniforms: {
      uTime: { value: 1.2 },
      uFlowSpeed: { value: readWaterNum(exported, 'flowSpeed', defaults.flowSpeed) },
      uClarity: { value: readWaterNum(exported, 'clarity', defaults.clarity) },
      uWaveHeight: { value: readWaterNum(exported, 'waveHeight', defaults.waveHeight) },
      uRefraction: { value: readWaterNum(exported, 'refraction', defaults.refraction) },
      uFoamStrength: { value: readWaterNum(exported, 'foamStrength', defaults.foamStrength) },
      uCausticsStrength: {
        value: readWaterNum(exported, 'causticsStrength', defaults.causticsStrength),
      },
      uGodRayStrength: { value: readWaterNum(exported, 'godRayStrength', defaults.godRayStrength) },
      uUnderwaterClarity: {
        value: readWaterNum(exported, 'underwaterClarity', defaults.underwaterClarity),
      },
      uHasRippleMap: { value: rippleMap ? 1 : 0 },
      uRippleMap: { value: rippleMap },
      uHasEnvMap: { value: 0 },
      uEnvMap: { value: null },
      uHasDepth: { value: hasDepth ? 1 : 0 },
      uSunDir: { value: atmo.sunDir.clone() },
      uSunColor: { value: atmo.sunColor.clone() },
      uSkyColor: { value: atmo.sky.clone() },
      uHorizonColor: { value: atmo.horizon.clone() },
      uFogColor: { value: atmo.fog.clone() },
      uFogDensity: { value: atmo.fogDensity },
    },
  });
  for (const mesh of meshes) mesh.material = mat;
  return mat;
};

const disposeSceneTree = (root: THREE.Object3D): void => {
  root.traverse((obj) => {
    if (!(obj instanceof THREE.Mesh)) return;
    obj.geometry?.dispose();
    const mats = Array.isArray(obj.material) ? obj.material : [obj.material];
    for (const m of mats) m?.dispose();
  });
};

const loadGlb = (loader: GLTFLoader, url: string): Promise<THREE.Group> =>
  new Promise((resolve, reject) => {
    loader.load(
      url,
      (gltf) => {
        prepareAshfoxScene(gltf.scene);
        resolve(gltf.scene);
      },
      undefined,
      (err) => reject(err instanceof Error ? err : new Error(String(err))),
    );
  });

const createWorldScene = (atmo: ResolvedAtmosphere, transparent: boolean) => {
  const scene = new THREE.Scene();
  const bgTex = transparent ? null : createSkyBackdropTexture(atmo.sky, atmo.horizon);
  scene.background = bgTex;
  scene.fog = new THREE.FogExp2(atmo.fog.getHex(), atmo.fogDensity);
  scene.add(new THREE.HemisphereLight(atmo.sky, new THREE.Color('#4a5046'), 1.15));
  const sun = new THREE.DirectionalLight(atmo.sunColor, 2.35);
  sun.position.copy(atmo.sunDir).multiplyScalar(320);
  scene.add(sun);
  const fill = new THREE.DirectionalLight(atmo.ambient, 0.55);
  fill.position.copy(atmo.sunDir).multiplyScalar(-180).setY(90);
  scene.add(fill);
  return { scene, bgTex };
};

const loadWorldContent = async (
  loader: GLTFLoader,
  manifest: WorldManifestDoc,
  payload: WorldObservationPayload,
): Promise<THREE.Group> => {
  const worldRoot = new THREE.Group();
  const chunks = manifest.chunks ?? [];
  const assetUrls: string[] = [];
  if (manifest.horizonFile && chunks.length === 0) {
    assetUrls.push(resolveRelativeUrl(manifest.horizonFile, payload.manifestUrl));
  }
  if (manifest.canopyFile) {
    assetUrls.push(resolveRelativeUrl(manifest.canopyFile, payload.manifestUrl));
  }
  for (const c of chunks) {
    assetUrls.push(resolveRelativeUrl(`chunks/c_${c.cx}_${c.cz}.glb`, payload.manifestUrl));
  }
  for (const g of await Promise.all(assetUrls.map((u) => loadGlb(loader, u)))) worldRoot.add(g);

  const placements = (manifest.settlements ?? []).flatMap((s) => s.placements ?? []);
  const structIds = [...new Set(placements.map((p) => p.structure))].filter(
    (id) => payload.structures?.[id],
  );
  const templates = new Map<string, THREE.Group>(
    await Promise.all(
      structIds.map(async (id): Promise<[string, THREE.Group]> => [
        id,
        await loadGlb(loader, payload.structures![id]!),
      ]),
    ),
  );
  for (const p of placements) {
    const tpl = templates.get(p.structure);
    if (!tpl) continue;
    const inst = tpl.clone(true);
    inst.position.set(p.position[0], p.position[1], p.position[2]);
    inst.rotation.y = THREE.MathUtils.degToRad(p.facingDeg ?? 0);
    worldRoot.add(inst);
  }
  return worldRoot;
};

/**
 * Renders a compiled Ashfox world bundle (chunks, canopy, real settlement structures,
 * water shader, and authored atmosphere) onto a WebGL canvas and returns PNG base64 bytes.
 */
export const renderWorldObservation = async (
  payload: WorldObservationPayload,
  width: number,
  height: number,
): Promise<{ readonly mime: 'image/png'; readonly data: string }> => {
  const res = await fetch(payload.manifestUrl);
  if (!res.ok) {
    throw new Error(`Failed to fetch world manifest (${res.status}): ${payload.manifestUrl}`);
  }
  const manifest = (await res.json()) as WorldManifestDoc;
  const atmo = resolveAtmosphere(manifest.worldState);

  const canvas = document.createElement('canvas');
  canvas.width = width;
  canvas.height = height;
  const renderer = new THREE.WebGLRenderer({
    canvas,
    antialias: true,
    preserveDrawingBuffer: true,
    alpha: Boolean(payload.transparent),
  });
  renderer.outputColorSpace = THREE.SRGBColorSpace;
  renderer.toneMapping = STUDIO_RENDERER_CONFIG.toneMapping;
  renderer.toneMappingExposure = STUDIO_RENDERER_CONFIG.toneMappingExposure;
  renderer.setPixelRatio(1);
  renderer.setSize(width, height, false);

  const { scene, bgTex } = createWorldScene(atmo, Boolean(payload.transparent));
  const loader = new GLTFLoader();
  loader.setCrossOrigin('anonymous');
  let worldRoot: THREE.Group | null = null;
  let waterMat: THREE.ShaderMaterial | null = null;

  try {
    worldRoot = await loadWorldContent(loader, manifest, payload);
    waterMat = mountWaterShader(worldRoot, atmo);
    scene.add(worldRoot);
    const camera = new THREE.PerspectiveCamera(payload.fovDeg ?? 46, width / height, 0.25, 2500);
    camera.position.set(payload.camPos[0], payload.camPos[1], payload.camPos[2]);
    camera.lookAt(payload.lookAt[0], payload.lookAt[1], payload.lookAt[2]);
    camera.updateProjectionMatrix();
    renderer.render(scene, camera);
    return { mime: 'image/png', data: canvas.toDataURL('image/png').split(',')[1]! };
  } finally {
    waterMat?.dispose();
    if (worldRoot) disposeSceneTree(worldRoot);
    bgTex?.dispose();
    renderer.dispose();
  }
};
