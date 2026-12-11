import * as THREE from 'three';
import {
  ASHFOX_REFL_DETAIL_LAYER,
  ASHFOX_WATER_COMPOSITE_LAYER,
  WORLD_WATER_DEFAULT_SETTINGS,
} from '../../spec/water';
import type { ResolvedWater } from '../../spec/worldManifest';
import {
  assignLoaderReflectionLayers,
  isWorldWaterMesh,
  readExportedWaterConfig,
  registerWaterPostEntries,
  resolveWaterBody,
  unregisterWaterPostEntries,
} from './worldFlora';
import type { AshfoxExportedWaterConfig, AshfoxWorldWaterEnv } from './worldTypes';
import {
  applyWaterEnvMap,
  waterMaterialForGeometry,
  createAshfoxWaterMaterial,
} from './worldWater';
import {
  createAshfoxPlanarWaterController,
  type AshfoxPlanarWaterController,
  type AshfoxWaterHeightBinsInput,
} from './worldWaterPlanar';

type BeforeRenderHook = (
  renderer: THREE.WebGLRenderer,
  scene: THREE.Scene,
  camera: THREE.Camera,
) => void;

export interface AshfoxMountedWorldWater {
  update(
    dt: number,
    env?: Partial<AshfoxWorldWaterEnv> & {
      readonly envMap?: THREE.Texture | null;
    },
  ): void;
  renderReflection(renderer: THREE.WebGLRenderer, scene: THREE.Scene, camera: THREE.Camera): void;
  dispose(): void;
}

interface WaterMountState {
  readonly root: THREE.Object3D | undefined;
  readonly meshes: Set<THREE.Mesh>;
  readonly mats: Set<THREE.ShaderMaterial>;
  readonly planar: AshfoxPlanarWaterController;
  readonly seaLevel: number;
  readonly waterBodies: readonly ResolvedWater[] | undefined;
  readonly heightBins: AshfoxWaterHeightBinsInput | undefined;
  surfaceMat: THREE.ShaderMaterial | null;
  readonly variants: Map<string, THREE.ShaderMaterial>;
  exportedWater: AshfoxExportedWaterConfig | undefined;
  elapsed: number;
  disposed: boolean;
  hookScene: THREE.Scene | null;
  lastEnv:
    | (Partial<AshfoxWorldWaterEnv> & {
        readonly envMap?: THREE.Texture | null;
      })
    | undefined;
}

type WaterRootUserData = {
  worldMeta?: { seaLevel?: number; water?: readonly ResolvedWater[] };
  heightBins?: AshfoxWaterHeightBinsInput;
  __ashfoxWaterMountChunk?: (chunk: THREE.Object3D) => void;
};

function findAncestorScene(obj?: THREE.Object3D): THREE.Scene | null {
  for (let cur: THREE.Object3D | null | undefined = obj; cur; cur = cur.parent) {
    if ((cur as THREE.Scene).isScene) return cur as THREE.Scene;
  }
  return null;
}

function syncWaterEnvUniforms(
  mat: THREE.ShaderMaterial,
  env?: Partial<AshfoxWorldWaterEnv> & {
    readonly envMap?: THREE.Texture | null;
  },
): void {
  if (!env) return;
  const u = mat.uniforms;
  if (env.sunDir) (u.uSunDir!.value as THREE.Vector3).copy(env.sunDir).normalize();
  if (env.sunColor) (u.uSunColor!.value as THREE.Color).copy(env.sunColor);
  if (env.skyColor) (u.uSkyColor!.value as THREE.Color).copy(env.skyColor);
  if (env.horizonColor) (u.uHorizonColor!.value as THREE.Color).copy(env.horizonColor);
  if (env.fogColor) (u.uFogColor!.value as THREE.Color).copy(env.fogColor);
  if (typeof env.fogDensity === 'number') u.uFogDensity!.value = env.fogDensity;
  if ('envMap' in env) applyWaterEnvMap(u, env.envMap);
}

function collectWaterMeshes(
  root: THREE.Object3D | undefined,
  existing?: ReadonlySet<THREE.Mesh>,
): { readonly found: THREE.Mesh[]; exportedWater?: AshfoxExportedWaterConfig } {
  const found: THREE.Mesh[] = [];
  let exportedWater: AshfoxExportedWaterConfig | undefined;
  root?.traverse((obj) => {
    if (!isWorldWaterMesh(obj) || existing?.has(obj)) return;
    found.push(obj);
    exportedWater ??= readExportedWaterConfig(obj.material);
  });
  return { found, exportedWater };
}

function bindWaterMeshMaterials(
  found: readonly THREE.Mesh[],
  meshes: Set<THREE.Mesh>,
  surfaceMat: THREE.ShaderMaterial,
  variants: Map<string, THREE.ShaderMaterial>,
  mats: Set<THREE.ShaderMaterial>,
): void {
  for (const mesh of found) {
    const rawMats = Array.isArray(mesh.material) ? mesh.material : [mesh.material];
    const isCascade = rawMats.some((m) => m?.name === 'world_water_cascade');
    const variant = waterMaterialForGeometry(surfaceMat, variants, mesh, isCascade);
    mesh.material = variant;
    mats.add(variant);
    mesh.layers.enable(0);
    mesh.layers.enable(ASHFOX_WATER_COMPOSITE_LAYER);
    meshes.add(mesh);
  }
}

function unregisterSceneHook(scene: THREE.Scene | null, hook: BeforeRenderHook): void {
  if (!scene) return;
  const hooks = (scene.userData as { __ashfoxBeforeRender?: BeforeRenderHook[] })
    .__ashfoxBeforeRender;
  if (!hooks) return;
  const idx = hooks.indexOf(hook);
  if (idx >= 0) hooks.splice(idx, 1);
}

function syncMountScene(
  hookScene: THREE.Scene | null,
  root: THREE.Object3D | undefined,
  hook: BeforeRenderHook,
  meshes: Set<THREE.Mesh>,
  mats: Set<THREE.ShaderMaterial>,
): THREE.Scene | null {
  const next = findAncestorScene(root);
  if (next === hookScene) return hookScene;
  unregisterSceneHook(hookScene, hook);
  unregisterWaterPostEntries(hookScene, meshes, mats);
  if (!next) return null;
  const ud = next.userData as { __ashfoxBeforeRender?: BeforeRenderHook[] };
  (ud.__ashfoxBeforeRender ??= []).push(hook);
  registerWaterPostEntries(next, meshes, mats);
  return next;
}

function mountStreamedWaterChunk(
  s: WaterMountState,
  chunkRoot: THREE.Object3D,
  runBeforeRender: BeforeRenderHook,
): void {
  if (s.disposed) return;
  const { found, exportedWater } = collectWaterMeshes(chunkRoot, s.meshes);
  if (found.length === 0) return;
  s.exportedWater ??= exportedWater;
  const created = s.surfaceMat === null;
  const resolved = resolveWaterBody(s.waterBodies, s.exportedWater);
  s.surfaceMat ??= createAshfoxWaterMaterial(
    new Set(found),
    s.exportedWater,
    resolved ? { resolved } : undefined,
  );
  if (created) {
    s.surfaceMat.uniforms.uTime!.value = s.elapsed;
    syncWaterEnvUniforms(s.surfaceMat, s.lastEnv);
  }
  bindWaterMeshMaterials(found, s.meshes, s.surfaceMat, s.variants, s.mats);
  s.planar.refreshMeshes(
    s.meshes,
    s.seaLevel,
    (s.root?.userData as WaterRootUserData | undefined)?.heightBins ?? s.heightBins,
  );
  if (s.hookScene) registerWaterPostEntries(s.hookScene, s.meshes, s.mats);
  else s.hookScene = syncMountScene(s.hookScene, s.root, runBeforeRender, s.meshes, s.mats);
}

/** Mounts AAA WorldWaterShader onto `*_water` meshes with planar reflections and Snell/Rayleigh optics. */
export function mountAshfoxWorldWater(root?: THREE.Object3D): AshfoxMountedWorldWater {
  if (root) assignLoaderReflectionLayers(root);
  const meshes = new Set<THREE.Mesh>();
  const { found, exportedWater } = collectWaterMeshes(root);
  let surfaceMat: THREE.ShaderMaterial | null = null;
  const variants = new Map<string, THREE.ShaderMaterial>();
  const mats = new Set<THREE.ShaderMaterial>();
  const udRoot = root?.userData as WaterRootUserData | undefined;
  const waterBodies = udRoot?.worldMeta?.water;
  const resolved = resolveWaterBody(waterBodies, exportedWater);
  if (found.length > 0) {
    surfaceMat = createAshfoxWaterMaterial(
      new Set(found),
      exportedWater,
      resolved ? { resolved } : undefined,
    );
    bindWaterMeshMaterials(found, meshes, surfaceMat, variants, mats);
  }
  const s: WaterMountState = {
    root,
    meshes,
    mats,
    planar: createAshfoxPlanarWaterController(),
    seaLevel: udRoot?.worldMeta?.seaLevel ?? 0,
    waterBodies,
    heightBins: udRoot?.heightBins,
    surfaceMat,
    variants,
    exportedWater,
    elapsed: 0,
    disposed: false,
    hookScene: null,
    lastEnv: undefined,
  };
  s.planar.refreshMeshes(s.meshes, s.seaLevel, s.heightBins);
  const runBeforeRender: BeforeRenderHook = (renderer, scene, camera) => {
    if (s.disposed) return;
    camera.layers.enable(ASHFOX_REFL_DETAIL_LAYER);
    if (!s.surfaceMat) return;
    const uwClarity =
      s.exportedWater?.underwaterClarity ?? WORLD_WATER_DEFAULT_SETTINGS.underwaterClarity;
    const ud = scene.userData as {
      __ashfoxUnderwater?: number;
      __ashfoxUnderwaterTime?: number;
    };
    ud.__ashfoxUnderwater = s.planar.updateUnderwater(scene, camera, s.mats, uwClarity);
    ud.__ashfoxUnderwaterTime = s.elapsed;
    s.planar.renderReflection(renderer, scene, camera, s.mats, s.meshes);
  };
  const mountChunk = (chunkRoot: THREE.Object3D) =>
    mountStreamedWaterChunk(s, chunkRoot, runBeforeRender);
  if (udRoot) udRoot.__ashfoxWaterMountChunk = mountChunk;
  s.hookScene = syncMountScene(null, root, runBeforeRender, s.meshes, s.mats);
  return {
    update(dt, env) {
      if (s.disposed || !(dt >= 0)) return;
      s.elapsed += dt;
      if (env) s.lastEnv = env;
      if (s.surfaceMat) {
        s.surfaceMat.uniforms.uTime!.value = s.elapsed;
        syncWaterEnvUniforms(s.surfaceMat, env);
      }
      s.hookScene = syncMountScene(s.hookScene, s.root, runBeforeRender, s.meshes, s.mats);
    },
    renderReflection: (renderer, scene, camera) => runBeforeRender(renderer, scene, camera),
    dispose() {
      if (s.disposed) return;
      s.disposed = true;
      if (udRoot?.__ashfoxWaterMountChunk === mountChunk) delete udRoot.__ashfoxWaterMountChunk;
      unregisterSceneHook(s.hookScene, runBeforeRender);
      unregisterWaterPostEntries(s.hookScene, s.meshes, s.mats);
      if (s.hookScene) s.planar.dispose(s.hookScene);
      s.meshes.clear();
      s.surfaceMat?.dispose();
      for (const variant of s.variants.values()) variant.dispose();
      s.variants.clear();
      s.mats.clear();
    },
  };
}
