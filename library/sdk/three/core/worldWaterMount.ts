import * as THREE from 'three';
import type { LookQualityTier } from '../../spec/look';
import {
  ASHFOX_REFL_DETAIL_LAYER,
  ASHFOX_WATER_COMPOSITE_LAYER,
  WORLD_WATER_DEFAULT_SETTINGS,
} from '../../spec/water';
import type { ResolvedWater, WorldManifestWire } from '../../spec/worldManifest';
import {
  assignLoaderReflectionLayers,
  isWorldWaterMesh,
  readMeshWaterConfig,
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
  invalidateReflection(): void;
  dispose(): void;
}

interface WaterBodyMatPair {
  readonly surface: THREE.ShaderMaterial;
  readonly variants: Map<string, THREE.ShaderMaterial>;
}

interface CollectedWaterMesh {
  readonly mesh: THREE.Mesh;
  readonly exportedWater?: AshfoxExportedWaterConfig;
  readonly isCascade: boolean;
}

interface WaterMountState {
  readonly root: THREE.Object3D | undefined;
  readonly meshes: Set<THREE.Mesh>;
  readonly mats: Set<THREE.ShaderMaterial>;
  readonly bodyMats: Map<number, WaterBodyMatPair>;
  readonly planar: AshfoxPlanarWaterController;
  readonly seaLevel: number;
  readonly waterBodies: readonly ResolvedWater[] | undefined;
  readonly quality: LookQualityTier | undefined;
  readonly worldFlowSpeed: number | undefined;
  readonly heightBins: AshfoxWaterHeightBinsInput | undefined;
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
  worldMeta?: Partial<Pick<WorldManifestWire, 'seaLevel' | 'water' | 'waterFlowSpeed'>>;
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
  if (env.skyIrradiance) (u.uSkyIrradiance!.value as THREE.Color).copy(env.skyIrradiance);
  if (typeof env.daylight === 'number') u.uDaylight!.value = env.daylight;
  if (typeof env.cloudCoverage === 'number') u.uCloudCoverage!.value = env.cloudCoverage;
  if (typeof env.rainIntensity === 'number') u.uRainIntensity!.value = env.rainIntensity;
  if (typeof env.wetness === 'number') u.uWetness!.value = env.wetness;
  if (typeof env.rippleTime === 'number') u.uAshfoxRippleTime!.value = env.rippleTime;
  if ('envMap' in env) applyWaterEnvMap(u, env.envMap);
}

function collectWaterMeshes(
  root: THREE.Object3D | undefined,
  existing?: ReadonlySet<THREE.Mesh>,
): readonly CollectedWaterMesh[] {
  const found: CollectedWaterMesh[] = [];
  root?.traverse((obj) => {
    if (!isWorldWaterMesh(obj) || existing?.has(obj)) return;
    const ud = obj.userData as {
      ashfoxIsCascadeWater?: boolean;
      ashfoxWaterConfig?: AshfoxExportedWaterConfig;
    };
    const rawMats = Array.isArray(obj.material) ? obj.material : [obj.material];
    const isCascade =
      ud.ashfoxIsCascadeWater ?? rawMats.some((m) => m?.name === 'world_water_cascade');
    ud.ashfoxIsCascadeWater = isCascade;
    const exportedWater = readMeshWaterConfig(obj);
    if (exportedWater) ud.ashfoxWaterConfig ??= exportedWater;
    found.push({ mesh: obj, exportedWater, isCascade });
  });
  return found;
}

function bindCollectedWaterMeshes(s: WaterMountState, found: readonly CollectedWaterMesh[]): void {
  const groups = new Map<
    number,
    { readonly items: CollectedWaterMesh[]; cfg?: AshfoxExportedWaterConfig }
  >();
  for (const item of found) {
    const cfg = item.exportedWater ?? s.exportedWater;
    const bodyIndex = cfg?.bodyIndex ?? 0;
    let group = groups.get(bodyIndex);
    if (!group) {
      group = { items: [], cfg };
      groups.set(bodyIndex, group);
    }
    group.items.push(item);
    group.cfg ??= cfg;
  }
  for (const [bodyIndex, group] of groups) {
    const cfg = group.cfg ?? { bodyIndex };
    let pair = s.bodyMats.get(bodyIndex);
    if (!pair) {
      const resolved = resolveWaterBody(s.waterBodies, cfg);
      const surface = createAshfoxWaterMaterial(new Set(group.items.map((i) => i.mesh)), cfg, {
        hasSkyExposure: false,
        hasSkyAccess: false,
        hasDepth: false,
        resolved,
        quality: s.quality,
        worldFlowSpeed: s.worldFlowSpeed,
      });
      pair = { surface, variants: new Map() };
      s.bodyMats.set(bodyIndex, pair);
      surface.uniforms.uTime!.value = s.elapsed;
      syncWaterEnvUniforms(surface, s.lastEnv);
    }
    for (const item of group.items) {
      const variant = waterMaterialForGeometry(
        pair.surface,
        pair.variants,
        item.mesh,
        item.isCascade,
      );
      item.mesh.material = variant;
      s.mats.add(variant);
      item.mesh.layers.enable(0);
      item.mesh.layers.enable(ASHFOX_WATER_COMPOSITE_LAYER);
      s.meshes.add(item.mesh);
    }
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
  const found = collectWaterMeshes(chunkRoot, s.meshes);
  if (found.length === 0) return;
  s.exportedWater ??= found.find((f) => f.exportedWater)?.exportedWater;
  bindCollectedWaterMeshes(s, found);
  s.planar.refreshMeshes(
    s.meshes,
    s.seaLevel,
    (s.root?.userData as WaterRootUserData | undefined)?.heightBins ?? s.heightBins,
  );
  if (s.hookScene) registerWaterPostEntries(s.hookScene, s.meshes, s.mats);
  else s.hookScene = syncMountScene(s.hookScene, s.root, runBeforeRender, s.meshes, s.mats);
}

/** Mounts AAA WorldWaterShader onto `*_water` meshes with planar reflections and Snell/Rayleigh optics. */
export function mountAshfoxWorldWater(
  root?: THREE.Object3D,
  opts?: { readonly quality?: LookQualityTier },
): AshfoxMountedWorldWater {
  if (root) assignLoaderReflectionLayers(root);
  const meshes = new Set<THREE.Mesh>();
  const found = collectWaterMeshes(root);
  const mats = new Set<THREE.ShaderMaterial>();
  const bodyMats = new Map<number, WaterBodyMatPair>();
  const udRoot = root?.userData as WaterRootUserData | undefined;
  const waterBodies = udRoot?.worldMeta?.water;
  const exportedWater = found.find((f) => f.exportedWater)?.exportedWater;
  const s: WaterMountState = {
    root,
    meshes,
    mats,
    bodyMats,
    planar: createAshfoxPlanarWaterController(),
    seaLevel: udRoot?.worldMeta?.seaLevel ?? 0,
    waterBodies,
    quality: opts?.quality,
    worldFlowSpeed: udRoot?.worldMeta?.waterFlowSpeed,
    heightBins: udRoot?.heightBins,
    exportedWater,
    elapsed: 0,
    disposed: false,
    hookScene: null,
    lastEnv: undefined,
  };
  if (found.length > 0) bindCollectedWaterMeshes(s, found);
  s.planar.refreshMeshes(s.meshes, s.seaLevel, s.heightBins);
  const runBeforeRender: BeforeRenderHook = (renderer, scene, camera) => {
    if (s.disposed) return;
    camera.layers.enable(ASHFOX_REFL_DETAIL_LAYER);
    if (s.mats.size === 0) return;
    const uwClarity =
      s.waterBodies?.[0]?.underwaterClarity ??
      s.exportedWater?.underwaterClarity ??
      WORLD_WATER_DEFAULT_SETTINGS.underwaterClarity;
    const ud = scene.userData as { __ashfoxUnderwater?: number; __ashfoxUnderwaterTime?: number };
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
      for (const mat of s.mats) {
        mat.uniforms.uTime!.value = s.elapsed;
        syncWaterEnvUniforms(mat, env);
      }
      s.hookScene = syncMountScene(s.hookScene, s.root, runBeforeRender, s.meshes, s.mats);
    },
    renderReflection: (renderer, scene, camera) => runBeforeRender(renderer, scene, camera),
    invalidateReflection: () => s.planar.invalidateReflection(),
    dispose() {
      if (s.disposed) return;
      s.disposed = true;
      if (udRoot?.__ashfoxWaterMountChunk === mountChunk) delete udRoot.__ashfoxWaterMountChunk;
      unregisterSceneHook(s.hookScene, runBeforeRender);
      unregisterWaterPostEntries(s.hookScene, s.meshes, s.mats);
      if (s.hookScene) s.planar.dispose(s.hookScene);
      s.meshes.clear();
      for (const pair of s.bodyMats.values()) {
        pair.surface.dispose();
        for (const variant of pair.variants.values()) variant.dispose();
        pair.variants.clear();
      }
      s.bodyMats.clear();
      s.mats.clear();
    },
  };
}
