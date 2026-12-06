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

const prepareWaterMeshes = (root?: THREE.Object3D) => {
  const meshes = new Set<THREE.Mesh>();
  let exportedWater: AshfoxExportedWaterConfig | undefined;
  root?.traverse((obj) => {
    if (!isWorldWaterMesh(obj)) return;
    meshes.add(obj);
    exportedWater ??= readExportedWaterConfig(obj.material);
  });
  if (meshes.size === 0) {
    return {
      meshes,
      mats: new Set<THREE.ShaderMaterial>(),
      surfaceMat: null,
      cascadeMat: null,
      exportedWater,
    };
  }
  const opts = { waterTuning: WORLD_WATER_TUNING, atmoTuning: WORLD_ATMO_TUNING };
  const surfaceMat = createAshfoxWaterMaterial(meshes, exportedWater, opts);
  const cascadeMat = createAshfoxWaterCascadeMaterial(surfaceMat);
  for (const mesh of meshes) {
    const rawMats = Array.isArray(mesh.material) ? mesh.material : [mesh.material];
    const isCascade = rawMats.some((m) => m?.name === 'world_water_cascade');
    mesh.material = isCascade ? cascadeMat : surfaceMat;
    mesh.layers.enable(0);
    mesh.layers.enable(ASHFOX_WATER_COMPOSITE_LAYER);
  }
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

/** Mounts AAA WorldWaterShader onto `*_water` meshes with planar reflections and Snell/Rayleigh optics. */
export const mountWorldWater = (root?: THREE.Object3D): MountedWorldWater => {
  if (root) assignLoaderReflectionLayers(root);
  const { meshes, mats, surfaceMat, cascadeMat, exportedWater } = prepareWaterMeshes(root);
  const planar = createAshfoxPlanarWaterController(WORLD_WATER_TUNING);
  const udRoot = root?.userData as
    { worldMeta?: { seaLevel?: number }; heightBins?: AshfoxWaterHeightBins } | undefined;
  planar.refreshMeshes(meshes, udRoot?.worldMeta?.seaLevel ?? 0, udRoot?.heightBins);
  const uwClarity =
    exportedWater?.underwaterClarity ?? DEFAULT_ASHFOX_SETTINGS.water.underwaterClarity;
  let elapsed = 0;
  let disposed = false;
  let hookScene: THREE.Scene | null = null;
  const runBeforeRender: BeforeRenderHook = (renderer, scene, camera) => {
    if (disposed) return;
    camera.layers.enable(ASHFOX_REFL_DETAIL_LAYER);
    if (!surfaceMat) return;
    const ud = scene.userData as { __ashfoxUnderwater?: number; __ashfoxUnderwaterTime?: number };
    ud.__ashfoxUnderwater = planar.updateUnderwater(scene, camera, mats, uwClarity);
    ud.__ashfoxUnderwaterTime = elapsed;
    planar.renderReflection(renderer, scene, camera, mats, meshes);
  };
  hookScene = syncMountScene(null, root, runBeforeRender, meshes, mats);
  return {
    update(dt, env) {
      if (disposed || !surfaceMat || !(dt >= 0)) return;
      elapsed += dt;
      surfaceMat.uniforms.uTime!.value = elapsed;
      syncWaterEnvUniforms(surfaceMat, env);
      hookScene = syncMountScene(hookScene, root, runBeforeRender, meshes, mats);
    },
    renderReflection: (renderer, scene, camera) => runBeforeRender(renderer, scene, camera),
    dispose() {
      if (disposed) return;
      disposed = true;
      unregisterSceneHook(hookScene, runBeforeRender);
      unregisterWaterPostEntries(hookScene, meshes, mats);
      if (hookScene) planar.dispose(hookScene);
      meshes.clear();
      surfaceMat?.dispose();
      cascadeMat?.dispose();
    },
  };
};
