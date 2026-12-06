import * as THREE from 'three';
import {
  ASHFOX_REFL_DETAIL_LAYER,
  ASHFOX_WATER_COMPOSITE_LAYER,
  DEFAULT_ASHFOX_SETTINGS,
  WORLD_ATMO_TUNING,
  WORLD_WATER_TUNING,
} from '@ashfox/engine-core/exports/worldSdk';
import {
  assignLoaderReflectionLayers,
  isWorldWaterMesh,
  readExportedWaterConfig,
  registerWaterPostEntries,
  unregisterWaterPostEntries,
} from '../../../library/sdk/three/v185/worldFlora';
import {
  applyWaterEnvMap,
  createAshfoxWaterCascadeMaterial,
  createAshfoxWaterMaterial,
} from '../../../library/sdk/three/v185/worldWater';
import {
  createAshfoxPlanarWaterController,
  type AshfoxWaterHeightBins,
} from '../../../library/sdk/three/v185/worldWaterPlanar';
import type { AshfoxExportedWaterConfig } from '../../../library/sdk/three/v185/worldTypes';
import type { WorldWaterEnv } from './worldAtmo';

type BeforeRenderHook = (
  renderer: THREE.WebGLRenderer,
  scene: THREE.Scene,
  camera: THREE.Camera,
) => void;

interface MountedWorldWater {
  update(
    dt: number,
    env?: Partial<WorldWaterEnv> & { readonly envMap?: THREE.Texture | null },
  ): void;
  renderReflection(renderer: THREE.WebGLRenderer, scene: THREE.Scene, camera: THREE.Camera): void;
  dispose(): void;
}

const findAncestorScene = (obj?: THREE.Object3D): THREE.Scene | null => {
  for (let cur: THREE.Object3D | null | undefined = obj; cur; cur = cur.parent) {
    if ((cur as THREE.Scene).isScene) return cur as THREE.Scene;
  }
  return null;
};

const syncWaterEnvUniforms = (
  mat: THREE.ShaderMaterial,
  env?: Partial<WorldWaterEnv> & { readonly envMap?: THREE.Texture | null },
): void => {
  if (!env) return;
  const u = mat.uniforms;
  if (env.sunDir) (u.uSunDir!.value as THREE.Vector3).copy(env.sunDir).normalize();
  if (env.sunColor) (u.uSunColor!.value as THREE.Color).copy(env.sunColor);
  if (env.skyColor) (u.uSkyColor!.value as THREE.Color).copy(env.skyColor);
  if (env.horizonColor) (u.uHorizonColor!.value as THREE.Color).copy(env.horizonColor);
  if (env.fogColor) (u.uFogColor!.value as THREE.Color).copy(env.fogColor);
  if (typeof env.fogDensity === 'number') u.uFogDensity!.value = env.fogDensity;
  if ('envMap' in env) applyWaterEnvMap(u, env.envMap);
};

const WATER_MAT_OPTS = { waterTuning: WORLD_WATER_TUNING, atmoTuning: WORLD_ATMO_TUNING };

const collectWaterMeshes = (
  root: THREE.Object3D | undefined,
  existing?: ReadonlySet<THREE.Mesh>,
): { readonly found: THREE.Mesh[]; exportedWater?: AshfoxExportedWaterConfig } => {
  const found: THREE.Mesh[] = [];
  let exportedWater: AshfoxExportedWaterConfig | undefined;
  root?.traverse((obj) => {
    if (!isWorldWaterMesh(obj) || existing?.has(obj)) return;
    found.push(obj);
    exportedWater ??= readExportedWaterConfig(obj.material);
  });
  return { found, exportedWater };
};

const bindWaterMeshMaterials = (
  found: readonly THREE.Mesh[],
  meshes: Set<THREE.Mesh>,
  surfaceMat: THREE.ShaderMaterial,
  cascadeMat: THREE.ShaderMaterial,
): void => {
  for (const mesh of found) {
    const rawMats = Array.isArray(mesh.material) ? mesh.material : [mesh.material];
    const isCascade = rawMats.some((m) => m?.name === 'world_water_cascade');
    mesh.material = isCascade ? cascadeMat : surfaceMat;
    mesh.layers.enable(0);
    mesh.layers.enable(ASHFOX_WATER_COMPOSITE_LAYER);
    meshes.add(mesh);
  }
};

const prepareWaterMeshes = (root?: THREE.Object3D) => {
  const meshes = new Set<THREE.Mesh>();
  const { found, exportedWater } = collectWaterMeshes(root);
  if (found.length === 0) {
    return {
      meshes,
      mats: new Set<THREE.ShaderMaterial>(),
      surfaceMat: null,
      cascadeMat: null,
      exportedWater,
    };
  }
  found.forEach((mesh) => meshes.add(mesh));
  const surfaceMat = createAshfoxWaterMaterial(meshes, exportedWater, WATER_MAT_OPTS);
  const cascadeMat = createAshfoxWaterCascadeMaterial(surfaceMat);
  bindWaterMeshMaterials(found, meshes, surfaceMat, cascadeMat);
  return { meshes, mats: new Set([surfaceMat]), surfaceMat, cascadeMat, exportedWater };
};

const registerSceneHook = (
  current: THREE.Scene | null,
  root: THREE.Object3D | undefined,
  hook: BeforeRenderHook,
): THREE.Scene | null => {
  if (current) return current;
  const scene = findAncestorScene(root);
  if (!scene) return null;
  const ud = scene.userData as { __ashfoxBeforeRender?: BeforeRenderHook[] };
  (ud.__ashfoxBeforeRender ??= []).push(hook);
  return scene;
};

const unregisterSceneHook = (scene: THREE.Scene | null, hook: BeforeRenderHook): void => {
  const ud = scene?.userData as { __ashfoxBeforeRender?: BeforeRenderHook[] } | undefined;
  const list = ud?.__ashfoxBeforeRender;
  const idx = list?.indexOf(hook) ?? -1;
  if (list && idx >= 0) list.splice(idx, 1);
};

const syncMountScene = (
  current: THREE.Scene | null,
  root: THREE.Object3D | undefined,
  hook: BeforeRenderHook,
  meshes: Set<THREE.Mesh>,
  mats: Set<THREE.ShaderMaterial>,
): THREE.Scene | null => {
  const next = registerSceneHook(current, root, hook);
  if (next && next !== current) registerWaterPostEntries(next, meshes, mats);
  return next;
};

interface WaterMountState {
  readonly root: THREE.Object3D | undefined;
  readonly meshes: Set<THREE.Mesh>;
  readonly mats: Set<THREE.ShaderMaterial>;
  readonly planar: ReturnType<typeof createAshfoxPlanarWaterController>;
  readonly seaLevel: number;
  readonly heightBins: AshfoxWaterHeightBins | undefined;
  surfaceMat: THREE.ShaderMaterial | null;
  cascadeMat: THREE.ShaderMaterial | null;
  exportedWater: AshfoxExportedWaterConfig | undefined;
  elapsed: number;
  disposed: boolean;
  hookScene: THREE.Scene | null;
  lastEnv: (Partial<WorldWaterEnv> & { readonly envMap?: THREE.Texture | null }) | undefined;
}

const mountStreamedWaterChunk = (
  s: WaterMountState,
  chunkRoot: THREE.Object3D,
  runBeforeRender: BeforeRenderHook,
): void => {
  if (s.disposed) return;
  const { found, exportedWater } = collectWaterMeshes(chunkRoot, s.meshes);
  if (found.length === 0) return;
  s.exportedWater ??= exportedWater;
  if (!s.surfaceMat || !s.cascadeMat) {
    found.forEach((m) => s.meshes.add(m));
    s.surfaceMat = createAshfoxWaterMaterial(s.meshes, s.exportedWater, WATER_MAT_OPTS);
    s.cascadeMat = createAshfoxWaterCascadeMaterial(s.surfaceMat);
    s.mats.add(s.surfaceMat);
    s.surfaceMat.uniforms.uTime!.value = s.elapsed;
    syncWaterEnvUniforms(s.surfaceMat, s.lastEnv);
  }
  bindWaterMeshMaterials(found, s.meshes, s.surfaceMat, s.cascadeMat);
  assignLoaderReflectionLayers(chunkRoot);
  s.planar.refreshMeshes(s.meshes, s.seaLevel, s.heightBins);
  if (s.hookScene) registerWaterPostEntries(s.hookScene, found, s.mats);
  else s.hookScene = syncMountScene(s.hookScene, s.root, runBeforeRender, s.meshes, s.mats);
};

type WaterRootUserData = {
  worldMeta?: { seaLevel?: number };
  heightBins?: AshfoxWaterHeightBins;
  __ashfoxWaterMountChunk?: (chunk: THREE.Object3D) => void;
};

const createWaterMountState = (
  root?: THREE.Object3D,
): { readonly s: WaterMountState; readonly udRoot: WaterRootUserData | undefined } => {
  if (root) assignLoaderReflectionLayers(root);
  const init = prepareWaterMeshes(root);
  const udRoot = root?.userData as WaterRootUserData | undefined;
  const s: WaterMountState = {
    root,
    meshes: init.meshes,
    mats: init.mats,
    planar: createAshfoxPlanarWaterController(WORLD_WATER_TUNING),
    seaLevel: udRoot?.worldMeta?.seaLevel ?? 0,
    heightBins: udRoot?.heightBins,
    surfaceMat: init.surfaceMat,
    cascadeMat: init.cascadeMat,
    exportedWater: init.exportedWater,
    elapsed: 0,
    disposed: false,
    hookScene: null,
    lastEnv: undefined,
  };
  s.planar.refreshMeshes(s.meshes, s.seaLevel, s.heightBins);
  return { s, udRoot };
};

const runWaterBeforeRender = (
  s: WaterMountState,
  renderer: THREE.WebGLRenderer,
  scene: THREE.Scene,
  camera: THREE.Camera,
): void => {
  if (s.disposed) return;
  camera.layers.enable(ASHFOX_REFL_DETAIL_LAYER);
  if (!s.surfaceMat) return;
  const uwClarity =
    s.exportedWater?.underwaterClarity ?? DEFAULT_ASHFOX_SETTINGS.water.underwaterClarity;
  const ud = scene.userData as { __ashfoxUnderwater?: number; __ashfoxUnderwaterTime?: number };
  ud.__ashfoxUnderwater = s.planar.updateUnderwater(scene, camera, s.mats, uwClarity);
  ud.__ashfoxUnderwaterTime = s.elapsed;
  s.planar.renderReflection(renderer, scene, camera, s.mats, s.meshes);
};

const updateMountedWater = (
  s: WaterMountState,
  runBeforeRender: BeforeRenderHook,
  dt: number,
  env?: Partial<WorldWaterEnv> & { readonly envMap?: THREE.Texture | null },
): void => {
  if (s.disposed || !(dt >= 0)) return;
  s.elapsed += dt;
  if (env) s.lastEnv = env;
  if (s.surfaceMat) {
    s.surfaceMat.uniforms.uTime!.value = s.elapsed;
    syncWaterEnvUniforms(s.surfaceMat, env);
  }
  s.hookScene = syncMountScene(s.hookScene, s.root, runBeforeRender, s.meshes, s.mats);
};

const disposeMountedWater = (
  s: WaterMountState,
  udRoot: WaterRootUserData | undefined,
  mountChunk: (chunk: THREE.Object3D) => void,
  runBeforeRender: BeforeRenderHook,
): void => {
  if (s.disposed) return;
  s.disposed = true;
  if (udRoot?.__ashfoxWaterMountChunk === mountChunk) delete udRoot.__ashfoxWaterMountChunk;
  unregisterSceneHook(s.hookScene, runBeforeRender);
  unregisterWaterPostEntries(s.hookScene, s.meshes, s.mats);
  if (s.hookScene) s.planar.dispose(s.hookScene);
  s.meshes.clear();
  s.surfaceMat?.dispose();
  s.cascadeMat?.dispose();
};

/** Mounts AAA WorldWaterShader onto `*_water` meshes with planar reflections and Snell/Rayleigh optics. */
export const mountWorldWater = (root?: THREE.Object3D): MountedWorldWater => {
  const { s, udRoot } = createWaterMountState(root);
  const runBeforeRender: BeforeRenderHook = (r, sc, cam) => runWaterBeforeRender(s, r, sc, cam);
  const mountChunk = (chunkRoot: THREE.Object3D) =>
    mountStreamedWaterChunk(s, chunkRoot, runBeforeRender);
  if (udRoot) udRoot.__ashfoxWaterMountChunk = mountChunk;
  s.hookScene = syncMountScene(null, root, runBeforeRender, s.meshes, s.mats);
  return {
    update: (dt, env) => updateMountedWater(s, runBeforeRender, dt, env),
    renderReflection: (renderer, scene, camera) => runBeforeRender(renderer, scene, camera),
    dispose: () => disposeMountedWater(s, udRoot, mountChunk, runBeforeRender),
  };
};
