import { atlasMaterialKey, shareWorldAtlas } from './atlasPom';
import { WEATHER_TUNING } from '../../spec/ambient';
import { foliageSampler } from '../../spec/foliage';
import type { LookQualitySpec } from '../../spec/look';
import * as THREE from 'three';
import { hasSharedTextureSource, isSharedTexture } from './assets';
import { threeAdapter } from './adapter';
import { ASHFOX_WATER_COMPOSITE_LAYER } from '../../spec/water';
import type { ResolvedWater } from '../../spec/worldManifest';
import type { AshfoxExportedWaterConfig } from './worldTypes';

const floraChunks = () => threeAdapter().shaders.flora;

interface AshfoxObjectMeta {
  readonly ashfoxRole?: unknown;
  readonly ashfoxTier?: unknown;
  readonly ashfoxCastShadow?: unknown;
}

const readAshfoxRole = (obj: THREE.Object3D): string | undefined => {
  const role = (obj.userData as AshfoxObjectMeta | undefined)?.ashfoxRole;
  return typeof role === 'string' ? role : undefined;
};

const isShadowExcludedFlora = (mesh: THREE.Mesh, mats: readonly THREE.Material[]): boolean => {
  for (let cur: THREE.Object3D | null = mesh; cur; cur = cur.parent) {
    const ud = cur.userData as AshfoxObjectMeta | undefined;
    if (
      ud?.ashfoxCastShadow === false ||
      ud?.ashfoxTier === 2 ||
      ud?.ashfoxRole === 'flora_ground' ||
      ud?.ashfoxRole === 'horizon' ||
      ud?.ashfoxRole === 'water'
    ) {
      return true;
    }
  }
  return mats.some((m) => m?.name === 'world_flora_mask');
};

const hasExplicitCastShadow = (mesh: THREE.Mesh): boolean => {
  for (let cur: THREE.Object3D | null = mesh; cur; cur = cur.parent) {
    const flag = (cur.userData as AshfoxObjectMeta | undefined)?.ashfoxCastShadow;
    if (typeof flag === 'boolean') return flag;
  }
  return false;
};

export function isWorldWaterMesh(obj: THREE.Object3D): obj is THREE.Mesh {
  const mesh = obj as THREE.Mesh;
  if (!mesh.isMesh) return false;
  if (readAshfoxRole(mesh) === 'water') return true;
  const mats = Array.isArray(mesh.material) ? mesh.material : [mesh.material];
  return mats.some((m) => m && (m.name === 'world_water' || m.name === 'world_water_cascade'));
}

export function readExportedWaterConfig(
  mats: THREE.Material | THREE.Material[],
): AshfoxExportedWaterConfig | undefined {
  const list = Array.isArray(mats) ? mats : [mats];
  for (const m of list) {
    const raw = (m?.userData as { ashfoxWater?: Record<string, unknown> } | undefined)?.ashfoxWater;
    if (!raw || typeof raw !== 'object') continue;
    return {
      ...(typeof raw.bodyIndex === 'number' ? { bodyIndex: raw.bodyIndex } : {}),
      ...(typeof raw.flowSpeed === 'number' ? { flowSpeed: raw.flowSpeed } : {}),
      ...(typeof raw.godRayStrength === 'number' ? { godRayStrength: raw.godRayStrength } : {}),
      ...(typeof raw.underwaterClarity === 'number'
        ? { underwaterClarity: raw.underwaterClarity }
        : {}),
    };
  }
  return undefined;
}

/** Reads the exported water config stored on a water mesh (preserving bodyIndex across material swaps). */
export function readMeshWaterConfig(mesh: THREE.Mesh): AshfoxExportedWaterConfig | undefined {
  const cached = (mesh.userData as { ashfoxWaterConfig?: AshfoxExportedWaterConfig })
    .ashfoxWaterConfig;
  if (cached) return cached;
  return readExportedWaterConfig(mesh.material);
}

/** Resolves the `ResolvedWater` entry for a chunk water material from manifest `water[]`. */
export function resolveWaterBody(
  bodies: readonly ResolvedWater[] | undefined,
  cfg?: AshfoxExportedWaterConfig,
): ResolvedWater | undefined {
  if (!bodies || bodies.length === 0) return undefined;
  const idx = cfg?.bodyIndex ?? 0;
  return bodies[idx] ?? bodies[0];
}

export function bindChunkWaterMeshes(
  root: THREE.Object3D,
  targetSet: Set<THREE.Mesh>,
  customMat: THREE.Material | null,
  onExportedConfig?: (cfg: AshfoxExportedWaterConfig) => void,
): void {
  root.traverse((obj) => {
    if (!isWorldWaterMesh(obj)) return;
    const ud = obj.userData as {
      ashfoxIsCascadeWater?: boolean;
      ashfoxWaterConfig?: AshfoxExportedWaterConfig;
    };
    if (ud.ashfoxIsCascadeWater === undefined) {
      const mats = Array.isArray(obj.material) ? obj.material : [obj.material];
      ud.ashfoxIsCascadeWater = mats.some((m) => m && m.name === 'world_water_cascade');
    }
    const exported = readExportedWaterConfig(obj.material);
    if (exported) {
      ud.ashfoxWaterConfig ??= exported;
      if (onExportedConfig) onExportedConfig(exported);
    }
    if (customMat) obj.material = customMat;
    obj.layers.enable(0);
    obj.layers.enable(ASHFOX_WATER_COMPOSITE_LAYER);
    targetSet.add(obj);
  });
}

export function registerWaterPostEntries(
  scene: THREE.Scene | null | undefined,
  meshes: Iterable<THREE.Mesh>,
  mats: Iterable<THREE.ShaderMaterial>,
): void {
  if (!scene) return;
  const ud = scene.userData as {
    __ashfoxWaterPostRegistry?: {
      readonly meshes: Set<THREE.Mesh>;
      readonly mats: Set<THREE.ShaderMaterial>;
    };
  };
  const reg = (ud.__ashfoxWaterPostRegistry ??= {
    meshes: new Set<THREE.Mesh>(),
    mats: new Set<THREE.ShaderMaterial>(),
  });
  for (const m of meshes) reg.meshes.add(m);
  for (const mat of mats) reg.mats.add(mat);
}

export function unregisterWaterPostEntries(
  scene: THREE.Scene | null | undefined,
  meshes: Iterable<THREE.Mesh>,
  mats: Iterable<THREE.ShaderMaterial>,
): void {
  const ud = scene?.userData as
    | {
        __ashfoxWaterPostRegistry?: {
          readonly meshes: Set<THREE.Mesh>;
          readonly mats: Set<THREE.ShaderMaterial>;
        };
      }
    | undefined;
  const reg = ud?.__ashfoxWaterPostRegistry;
  if (!reg) return;
  for (const m of meshes) reg.meshes.delete(m);
  for (const mat of mats) reg.mats.delete(mat);
}

export function unbindChunkWaterMeshes(
  root: THREE.Object3D,
  targetSet: Set<THREE.Mesh>,
  scene?: THREE.Scene | null,
): void {
  const reg = (
    scene?.userData as
      { __ashfoxWaterPostRegistry?: { readonly meshes: Set<THREE.Mesh> } } | undefined
  )?.__ashfoxWaterPostRegistry;
  root.traverse((obj) => {
    if ((obj as THREE.Mesh).isMesh) {
      targetSet.delete(obj as THREE.Mesh);
      reg?.meshes.delete(obj as THREE.Mesh);
    }
  });
}

export function advanceWaterMaterials(waterMeshes: Set<THREE.Mesh>, elapsed: number): void {
  const seen = new Set<THREE.Material>();
  for (const mesh of waterMeshes) {
    const mats = Array.isArray(mesh.material) ? mesh.material : [mesh.material];
    for (const mat of mats) {
      if (!mat || seen.has(mat)) continue;
      seen.add(mat);
      const shader = mat as THREE.ShaderMaterial;
      if (shader.uniforms?.uTime) shader.uniforms.uTime.value = elapsed;
    }
  }
}

const FLORA_MATS = new Set(['world_flora_mask', 'world_leaf_block', 'world_scatter']);
const isFloraMaterial = (m?: THREE.Material | null): m is THREE.Material =>
  Boolean(m && FLORA_MATS.has(m.name));

interface FloraDepthEntry {
  readonly material: THREE.MeshDepthMaterial;
  readonly release: () => void;
}
const FLORA_DEPTH_MATS = new WeakMap<{ value: number }, Map<string, FloraDepthEntry>>();

/** Disposes and evicts every cached sway depth material owned by `timeUniform`. */
export function releaseFloraDepthMaterials(timeUniform: { value: number }): void {
  const byKey = FLORA_DEPTH_MATS.get(timeUniform);
  if (!byKey) return;
  for (const entry of [...byKey.values()]) entry.release();
  byKey.clear();
  FLORA_DEPTH_MATS.delete(timeUniform);
}

/** Number of live cached sway depth materials owned by `timeUniform`. */
export function floraDepthMaterialCacheSize(timeUniform: { value: number }): number {
  return FLORA_DEPTH_MATS.get(timeUniform)?.size ?? 0;
}

export function floraCoverage(quality: LookQualitySpec, samples: number): boolean {
  return quality.alphaToCoverage && samples >= 2;
}

interface FloraEnvironment {
  windSpeed: number;
  readonly sunColor: { value: THREE.Color };
  alphaToCoverage: boolean;
}

const floraAmplitudes = new WeakMap<{ value: number }, Map<number, { value: number }>>();

function floraAmplitude(
  clock: { value: number },
  base: number,
  environment?: FloraEnvironment,
): { value: number } {
  let amps = floraAmplitudes.get(clock);
  if (!amps) {
    amps = new Map();
    floraAmplitudes.set(clock, amps);
  }
  const existing = amps.get(base);
  if (existing) return existing;
  const uniform = {
    get value() {
      return THREE.MathUtils.clamp(
        base * (environment?.windSpeed ?? 1),
        0,
        WEATHER_TUNING.floraMaxAmp,
      );
    },
  };
  amps.set(base, uniform);
  return uniform;
}

function readFloraSwayConfig(mat: THREE.Material): {
  readonly windSway: boolean;
  readonly amp: number;
  readonly freq: number;
} {
  const cfg = (
    mat.userData as {
      ashfoxFlora?: { windSway?: boolean; swayAmplitude?: number; swayFrequency?: number };
    }
  )?.ashfoxFlora;
  const scatterOrLeaf = mat.name === 'world_leaf_block' || mat.name === 'world_scatter';
  return {
    windSway: Boolean(cfg?.windSway),
    amp:
      typeof cfg?.swayAmplitude === 'number'
        ? cfg.swayAmplitude
        : scatterOrLeaf || mat.name !== 'world_flora_mask'
          ? WEATHER_TUNING.floraCanopyAmp
          : WEATHER_TUNING.floraGroundAmp,
    freq:
      typeof cfg?.swayFrequency === 'number'
        ? cfg.swayFrequency
        : scatterOrLeaf
          ? WEATHER_TUNING.floraCanopyFreq
          : WEATHER_TUNING.floraGroundFreq,
  };
}

function getFloraSwayDepthMaterial(
  source: THREE.Material,
  timeUniform: { value: number },
  base: number,
  freq: number,
  environment?: FloraEnvironment,
): THREE.MeshDepthMaterial {
  let byKey = FLORA_DEPTH_MATS.get(timeUniform);
  if (!byKey) {
    byKey = new Map();
    FLORA_DEPTH_MATS.set(timeUniform, byKey);
  }
  const std = source as THREE.MeshStandardMaterial;
  const map = std.map ?? null;
  const alphaMap = std.alphaMap ?? null;
  const alphaTest = source.alphaTest > 0 ? source.alphaTest : 0;
  const side = source.side;
  const cutout = source.name !== 'world_scatter' && alphaTest > 0 && Boolean(map);
  const key = `${base}:${freq}:${alphaTest}:${side}:${cutout ? 1 : 0}:${map?.uuid ?? ''}:${alphaMap?.uuid ?? ''}`;
  const cached = byKey.get(key);
  if (cached) return cached.material;
  const mat = new THREE.MeshDepthMaterial({
    depthPacking: THREE.RGBADepthPacking,
    ...(map && alphaTest > 0 ? { map } : {}),
    ...(alphaMap && alphaTest > 0 ? { alphaMap } : {}),
    ...(alphaTest > 0 ? { alphaTest } : {}),
    side,
  });
  const shaderKey = `ashfox_flora_depth_${base}_${freq}_${cutout ? 1 : 0}_${alphaTest > 0 ? 1 : 0}_${side}`;
  threeAdapter().materialHooks.install(mat, { cacheKey: () => shaderKey });
  threeAdapter().materialHooks.install(mat, {
    compile: (shader) => {
      shader.uniforms.uFloraTime = timeUniform;
      shader.uniforms.uFloraAmp = floraAmplitude(timeUniform, base, environment);
      shader.uniforms.uFloraFreq = { value: freq };
      shader.vertexShader = `${floraChunks().vertPars}\n${shader.vertexShader}`.replace(
        '#include <begin_vertex>',
        floraChunks().vertBody,
      );
      if (cutout && typeof shader.fragmentShader === 'string') {
        shader.fragmentShader = shader.fragmentShader
          .replace(
            '#include <map_pars_fragment>',
            `#include <map_pars_fragment>\n#ifdef USE_MAP\n${foliageSampler('three')}\n#endif`,
          )
          .replace(
            '#include <map_fragment>',
            '\n#ifdef USE_MAP\n diffuseColor *= ashfoxFoliageSample(vMapUv);\n#endif',
          );
      }
    },
  });
  let released = false;
  const release = (): void => {
    if (released) return;
    released = true;
    byKey!.delete(key);
    if (map) map.removeEventListener('dispose', release);
    if (alphaMap && alphaMap !== map) alphaMap.removeEventListener('dispose', release);
    if (!map && !alphaMap) source.removeEventListener('dispose', release);
    mat.map = null;
    mat.alphaMap = null;
    mat.dispose();
  };
  if (map) map.addEventListener('dispose', release);
  if (alphaMap && alphaMap !== map) alphaMap.addEventListener('dispose', release);
  if (!map && !alphaMap) source.addEventListener('dispose', release);
  byKey.set(key, { material: mat, release });
  return mat;
}

function attachSwayDepthIfNeeded(
  mesh: THREE.Mesh,
  mats: readonly THREE.Material[],
  resolveTime: (mat: THREE.Material) => { value: number } | undefined,
  environment?: FloraEnvironment,
): void {
  for (const m of mats) {
    if (!isFloraMaterial(m)) continue;
    const cfg = readFloraSwayConfig(m);
    if (!cfg.windSway) continue;
    const tRef = resolveTime(m);
    if (tRef) {
      mesh.customDepthMaterial = getFloraSwayDepthMaterial(m, tRef, cfg.amp, cfg.freq, environment);
      return;
    }
  }
}

function isWorldFloraMesh(obj: THREE.Object3D): obj is THREE.Mesh {
  const mesh = obj as THREE.Mesh;
  if (!mesh.isMesh) return false;
  const role = readAshfoxRole(mesh);
  if (role === 'flora_ground' || role === 'leaf_shell') return true;
  const mats = Array.isArray(mesh.material) ? mesh.material : [mesh.material];
  return mats.some(isFloraMaterial);
}

interface FloraSssSpec {
  readonly grid?: readonly [number, number];
  readonly transmission?: readonly number[];
  readonly strength?: number;
  readonly power?: number;
}

function patchFloraShader(
  shader: THREE.WebGLProgramParametersWithUniforms,
  isGroundMat: boolean,
  isScatter: boolean,
  windSway: boolean,
  timeUniform: { value: number },
  amp: { value: number },
  freq: number,
  sunDirUniform: { value: THREE.Vector3 },
  sssCfg?: FloraSssSpec,
  environment?: FloraEnvironment,
): void {
  if (!isScatter && typeof shader.fragmentShader === 'string') {
    shader.fragmentShader = shader.fragmentShader
      .replace(
        '#include <map_pars_fragment>',
        `#include <map_pars_fragment>
#ifdef USE_MAP
${foliageSampler('three')}
#endif`,
      )
      .replace(
        '#include <map_fragment>',
        `
#ifdef USE_MAP
 diffuseColor *= ashfoxFoliageSample(vMapUv);
#endif`,
      );
    const sssStrength =
      typeof sssCfg?.strength === 'number' ? sssCfg.strength : isGroundMat ? 0.22 : 0.34;
    const sssPow = typeof sssCfg?.power === 'number' ? sssCfg.power : 2.2;
    shader.uniforms.uSunDir = sunDirUniform;
    shader.uniforms.uFloraSunColor = environment?.sunColor ?? { value: new THREE.Color(1, 1, 1) };
    const grid = sssCfg?.grid;
    shader.uniforms.uLeafGrid = { value: new THREE.Vector2(grid?.[0] ?? 0, grid?.[1] ?? 0) };
    const transmission = new Float32Array(256);
    if (sssCfg?.transmission) transmission.set(sssCfg.transmission);
    shader.uniforms.uLeafTransmission = { value: transmission };
    shader.uniforms.uFloraSssStrength = { value: sssStrength };
    shader.uniforms.uFloraSssPower = { value: sssPow };
    shader.fragmentShader = shader.fragmentShader.replace(
      '#include <normal_fragment_begin>',
      floraChunks().foliageNormFrag,
    );
    shader.fragmentShader = `${floraChunks().foliageSssFragPars}\n${shader.fragmentShader}`.replace(
      '#include <lights_fragment_end>',
      floraChunks().foliageSssFragBody,
    );
    if (isGroundMat) {
      shader.fragmentShader = `${floraChunks().fadeFragPars}\n${shader.fragmentShader}`.replace(
        '#include <alphatest_fragment>',
        floraChunks().fadeFragBody,
      );
    }
  }
  const vertPars =
    (windSway || isGroundMat ? `${floraChunks().vertPars}\n` : '') +
    (windSway ? '#define ASHFOX_HAS_FLORA_SWAY 1\n' : '') +
    (isGroundMat ? `${floraChunks().fadeVertPars}\n` : '');
  if (vertPars) shader.vertexShader = vertPars + shader.vertexShader;
  if (windSway) {
    shader.uniforms.uFloraTime = timeUniform;
    shader.uniforms.uFloraAmp = amp;
    shader.uniforms.uFloraFreq = { value: freq };
    shader.vertexShader = shader.vertexShader.replace(
      '#include <begin_vertex>',
      floraChunks().vertBody,
    );
  }
  if (isGroundMat) {
    shader.vertexShader = shader.vertexShader.replace(
      '#include <begin_vertex>',
      `#include <begin_vertex>\n${floraChunks().fadeVertBody}`,
    );
  }
}

function installFloraCompileHook(
  target: THREE.Material,
  source: THREE.Material,
  isGroundMat: boolean,
  isLeafBlock: boolean,
  isScatter: boolean,
  timeUniform: { value: number },
  sunDirUniform?: { value: THREE.Vector3 },
  environment?: FloraEnvironment,
): { readonly windSway: boolean; readonly timeUniform: { value: number } } {
  const ud = source.userData as {
    ashfoxFlora?: { windSway?: boolean; swayAmplitude?: number; swayFrequency?: number };
    ashfoxSss?: FloraSssSpec;
  };
  const targetUd = target.userData as Record<string, unknown>;
  const sunRef =
    sunDirUniform ??
    (targetUd.__ashfoxFloraSunDir as { value: THREE.Vector3 } | undefined) ??
    ({ value: new THREE.Vector3(0.45, 0.78, -0.42).normalize() } as { value: THREE.Vector3 });
  targetUd.__ashfoxFloraSunDir = sunRef;
  const { windSway, amp, freq } = readFloraSwayConfig(source);
  const amplitude = floraAmplitude(timeUniform, amp, environment);
  if (!isScatter) target.alphaToCoverage = target.alphaTest > 0 && !!environment?.alphaToCoverage;
  const prevCompile = threeAdapter().materialHooks.read(source).compile;
  const prevKey = threeAdapter().materialHooks.read(source).cacheKey;
  const tag = isScatter
    ? windSway
      ? '|ashfox_scatter_sway'
      : ''
    : windSway
      ? '|ashfox_flora_sway'
      : '|ashfox_foliage_norm';
  threeAdapter().materialHooks.install(target, {
    cacheKey: () => `${prevKey ? prevKey.call(target) : ''}${tag}:${isGroundMat}:${isLeafBlock}`,
  });
  threeAdapter().materialHooks.install(target, {
    compile: (shader, r) => {
      if (prevCompile) prevCompile.call(target, shader, r);
      patchFloraShader(
        shader,
        isGroundMat,
        isScatter,
        windSway,
        timeUniform,
        amplitude,
        freq,
        sunRef,
        ud?.ashfoxSss,
        environment,
      );
    },
  });
  target.needsUpdate = true;
  return { windSway, timeUniform };
}

function prepareFloraMaterialClone(
  mat: THREE.Material,
  timeUniform: { value: number },
  clones: Map<THREE.Material, THREE.Material>,
  sunDirUniform?: { value: THREE.Vector3 },
  environment?: FloraEnvironment,
): THREE.Material {
  if (!isFloraMaterial(mat)) return mat;
  if (
    mat.name === 'world_scatter' &&
    !(mat.userData as { ashfoxFlora?: { windSway?: boolean } } | undefined)?.ashfoxFlora?.windSway
  ) {
    return mat;
  }
  const existing = clones.get(mat);
  if (existing) return existing;
  const cloned = mat.clone();
  installFloraCompileHook(
    cloned,
    mat,
    mat.name === 'world_flora_mask',
    mat.name === 'world_leaf_block',
    mat.name === 'world_scatter',
    timeUniform,
    sunDirUniform,
    environment,
  );
  clones.set(mat, cloned);
  return cloned;
}

export function syncWorldFloraSunDir(root: THREE.Object3D, sunDir: THREE.Vector3): void {
  root.traverse((obj) => {
    const mesh = obj as THREE.Mesh;
    if (!mesh.isMesh) return;
    const mats = Array.isArray(mesh.material) ? mesh.material : [mesh.material];
    for (const m of mats) {
      if (!isFloraMaterial(m)) continue;
      const ud = m.userData as Record<string, unknown>;
      const u = (ud.__ashfoxFloraSunDir ??= { value: sunDir.clone() }) as { value: THREE.Vector3 };
      u.value.copy(sunDir);
    }
  });
}

export function bindChunkFloraMeshes(
  root: THREE.Object3D,
  timeUniform: { value: number },
  clones: Map<THREE.Material, THREE.Material>,
  sunDirUniform?: { value: THREE.Vector3 },
  environment?: FloraEnvironment,
): void {
  root.traverse((obj) => {
    const rawMesh = obj as THREE.Mesh;
    if (!rawMesh.isMesh) return;
    if (!isWorldFloraMesh(obj)) return;
    const mats = Array.isArray(rawMesh.material) ? rawMesh.material : [rawMesh.material];
    const skipShadow = isShadowExcludedFlora(rawMesh, mats);
    if (skipShadow) {
      rawMesh.castShadow = false;
      rawMesh.customDepthMaterial = undefined;
    } else if (hasExplicitCastShadow(rawMesh)) {
      rawMesh.castShadow = true;
    }
    rawMesh.receiveShadow = true;
    let changed = false;
    const next = mats.map((mat) => {
      const rep = prepareFloraMaterialClone(mat, timeUniform, clones, sunDirUniform, environment);
      if (rep !== mat) changed = true;
      return rep;
    });
    if (changed) rawMesh.material = Array.isArray(rawMesh.material) ? next : next[0]!;
    if (!skipShadow) attachSwayDepthIfNeeded(rawMesh, next, () => timeUniform, environment);
  });
}

function isLod12Descendant(obj: THREE.Object3D, stopAt: THREE.Object3D | null): boolean {
  for (let cur: THREE.Object3D | null = obj; cur && cur !== stopAt; cur = cur.parent) {
    const tier = (cur.userData as AshfoxObjectMeta | undefined)?.ashfoxTier;
    if (tier === 1 || tier === 2) return true;
  }
  return false;
}

const MAT_TEX_SLOTS = [
  'map',
  'roughnessMap',
  'metalnessMap',
  'normalMap',
  'emissiveMap',
  'aoMap',
  'alphaMap',
  'bumpMap',
  'displacementMap',
  'specularColorMap',
  'specularIntensityMap',
  'anisotropyMap',
  'clearcoatMap',
  'clearcoatNormalMap',
  'clearcoatRoughnessMap',
  'iridescenceMap',
  'iridescenceThicknessMap',
  'sheenColorMap',
  'sheenRoughnessMap',
  'transmissionMap',
  'thicknessMap',
] as const;

const TERRAIN_ARR_SLOTS = new Set<string>(['map', 'roughnessMap', 'metalnessMap', 'normalMap']);

function protectMatTextures(
  mats: Iterable<THREE.Material>,
  protectedResources: Set<unknown>,
): void {
  for (const mat of mats) {
    for (const value of Object.values(mat)) {
      const tex = value as THREE.Texture | null | undefined;
      if (!tex?.isTexture) continue;
      protectedResources.add(tex);
      // Texture clones may share the same image even when their wrappers differ.
      protectedResources.add(tex.image);
    }
  }
}

function disposeSupersededMat(mat: THREE.Material, protectedResources: Set<unknown>): void {
  const rec = mat as unknown as Record<string, unknown>;
  for (const slot of MAT_TEX_SLOTS) {
    const tex = rec[slot] as THREE.Texture | undefined;
    if (!tex?.isTexture || protectedResources.has(tex) || isSharedTexture(tex)) continue;
    protectedResources.add(tex);
    const img = tex.image as { close?: () => void } | undefined;
    if (
      typeof img?.close === 'function' &&
      !protectedResources.has(img) &&
      !hasSharedTextureSource(tex)
    ) {
      protectedResources.add(img);
      img.close();
    }
    tex.dispose();
    rec[slot] = null;
  }
  mat.dispose();
}

function hashBufferSample(view: ArrayBufferView): string {
  const bytes = new Uint8Array(view.buffer, view.byteOffset, view.byteLength);
  let h = 2166136261;
  const step = Math.max(1, Math.ceil(bytes.length / 128));
  for (let i = 0; i < bytes.length; i += step) {
    h = Math.imul(h ^ bytes[i]!, 16777619) >>> 0;
  }
  return `b:${bytes.length}:${h}`;
}

function texImageId(tex: THREE.Texture): string {
  const img = (tex.source?.data ?? tex.image) as
    | { currentSrc?: string; src?: string; data?: unknown; width?: number; height?: number }
    | null
    | undefined;
  const raw =
    typeof img?.currentSrc === 'string' && img.currentSrc
      ? img.currentSrc
      : typeof img?.src === 'string'
        ? img.src
        : '';
  if (raw && !raw.startsWith('blob:')) return `u:${raw}`;
  if (img && ArrayBuffer.isView(img.data)) {
    return `${img.width ?? 0}x${img.height ?? 0}:${hashBufferSample(img.data)}`;
  }
  return tex.source?.uuid ?? tex.uuid;
}

function texUvKey(tex: THREE.Texture | null | undefined): string {
  if (!tex || !tex.isTexture) return '0';
  return `${tex.offset.x},${tex.offset.y},${tex.repeat.x},${tex.repeat.y},${tex.center.x},${tex.center.y},${tex.rotation}`;
}

function texIdentityKey(tex: THREE.Texture | null | undefined): string {
  if (!tex || !tex.isTexture) return '0';
  const id = texImageId(tex);
  const uv = texUvKey(tex);
  const smp = `${tex.wrapS},${tex.wrapT},${tex.magFilter},${tex.minFilter},${tex.colorSpace},${tex.flipY ? 1 : 0},${tex.channel ?? 0}`;
  return `${id}@${uv}@${smp}`;
}

function matScalarSignature(mat: THREE.Material): string {
  const alphaMode = mat.transparent ? 'B' : mat.alphaTest > 0 ? 'M' : 'O';
  const common = `${alphaMode}|${mat.alphaTest}|${mat.opacity}|${mat.side}|${mat.vertexColors ? 1 : 0}|${mat.blending}|${mat.depthWrite ? 1 : 0}|${mat.depthTest ? 1 : 0}|${mat.alphaToCoverage ? 1 : 0}`;
  const std = mat as THREE.MeshStandardMaterial;
  if (!std.isMeshStandardMaterial) return common;
  const physical = std as THREE.MeshPhysicalMaterial;
  const physicalValues = physical.isMeshPhysicalMaterial
    ? [
        physical.ior,
        physical.specularIntensity,
        ...physical.specularColor.toArray(),
        physical.anisotropy,
        physical.anisotropyRotation,
        physical.clearcoat,
        physical.clearcoatRoughness,
        physical.clearcoatNormalScale.x,
        physical.clearcoatNormalScale.y,
        physical.iridescence,
        physical.iridescenceIOR,
        ...physical.iridescenceThicknessRange,
        physical.sheen,
        physical.sheenRoughness,
        ...physical.sheenColor.toArray(),
        physical.transmission,
        physical.thickness,
        physical.attenuationDistance,
        ...physical.attenuationColor.toArray(),
        physical.dispersion,
      ].join('|')
    : '';
  const col = std.color?.getHexString() ?? '';
  const em = std.emissive?.getHexString() ?? '';
  const ns = std.normalScale ? `${std.normalScale.x},${std.normalScale.y}` : '';
  return `${common}|${col}|${std.roughness}|${std.metalness}|${em}|${std.emissiveIntensity}|${ns}|${std.aoMapIntensity}|${std.envMapIntensity}|${std.flatShading ? 1 : 0}|${physicalValues}`;
}

function worldMaterialKey(mat: THREE.Material, isLod12: boolean): string {
  const rec = mat as unknown as Record<string, unknown>;
  const ud = mat.userData as {
    __ashfoxTerrainArr?: THREE.Texture;
    ashfoxTerrainArray?: unknown;
    ashfoxWater?: unknown;
    ashfoxFlora?: unknown;
  };
  const arrKey = ud?.__ashfoxTerrainArr ? `arr:${texIdentityKey(ud.__ashfoxTerrainArr)}` : '';
  const texSig = MAT_TEX_SLOTS.map((slot) => {
    const tex = rec[slot] as THREE.Texture | undefined;
    if (arrKey && TERRAIN_ARR_SLOTS.has(slot)) {
      return slot === 'map' ? `${arrKey}@${texUvKey(tex)}` : arrKey;
    }
    return texIdentityKey(tex);
  }).join(';');
  const progKey = threeAdapter().materialHooks.read(mat).cacheKey;
  const prog = progKey ? progKey.call(mat) : '';
  const meta = `${JSON.stringify(ud?.ashfoxTerrainArray ?? null)}|${JSON.stringify(ud?.ashfoxWater ?? null)}|${JSON.stringify(ud?.ashfoxFlora ?? null)}`;
  return `${mat.type}|${mat.name}|${isLod12 ? 1 : 0}|${matScalarSignature(mat)}|${texSig}|${prog}|${atlasMaterialKey(mat)}|${meta}`;
}

function canDeduplicateMat(mat: THREE.Material | null | undefined): mat is THREE.Material {
  if (!mat || !mat.name || (mat as THREE.ShaderMaterial).isShaderMaterial) return false;
  return mat.name !== 'world_water' && mat.name !== 'world_water_cascade';
}

/** Deduplicates named chunk materials across `worldRoot` and disposes superseded duplicates + textures. */
export function deduplicateWorldMaterials(
  partRoot: THREE.Object3D,
  worldRoot: THREE.Object3D,
): void {
  const ud = worldRoot.userData as { __ashfoxSharedWorldMats?: Map<string, THREE.Material> };
  const shared = (ud.__ashfoxSharedWorldMats ??= new Map<string, THREE.Material>());
  const usedInLod0 = new Set<THREE.Material>();
  partRoot.traverse((obj) => {
    const mesh = obj as THREE.Mesh;
    if (!mesh.isMesh || isLod12Descendant(obj, partRoot)) return;
    const mats = Array.isArray(mesh.material) ? mesh.material : [mesh.material];
    for (const m of mats) if (m) usedInLod0.add(m);
  });
  const survivingLocal = new Set<THREE.Material>();
  const superseded = new Set<THREE.Material>();
  partRoot.traverse((obj) => {
    const mesh = obj as THREE.Mesh;
    if (!mesh.isMesh) return;
    const isArr = Array.isArray(mesh.material);
    const mats: THREE.Material[] = isArr
      ? (mesh.material as THREE.Material[])
      : [mesh.material as THREE.Material];
    let changed = false;
    const next = mats.map((m) => {
      if (!canDeduplicateMat(m)) {
        if (m) survivingLocal.add(m);
        return m;
      }
      const key = worldMaterialKey(m, !usedInLod0.has(m));
      const canon = shared.get(key);
      if (!canon) {
        shared.set(key, m);
        survivingLocal.add(m);
        return m;
      }
      if (canon !== m) {
        changed = true;
        if (!superseded.has(m)) shareWorldAtlas(m, canon, partRoot);
        superseded.add(m);
      }
      return canon;
    });
    if (changed) mesh.material = isArr ? next : next[0]!;
  });
  if (superseded.size === 0) return;
  const protectedResources = new Set<unknown>();
  protectMatTextures(shared.values(), protectedResources);
  protectMatTextures(survivingLocal, protectedResources);
  for (const dup of superseded) {
    if (!survivingLocal.has(dup)) disposeSupersededMat(dup, protectedResources);
  }
}

export function initPartTextures(
  root: THREE.Object3D,
  renderer?: THREE.WebGLRenderer,
  worldRoot?: THREE.Object3D | null,
): void {
  if (!renderer || typeof renderer.initTexture !== 'function') return;
  const ud = worldRoot?.userData as { __ashfoxInitedTexs?: Set<THREE.Texture> } | undefined;
  const seen = ud ? (ud.__ashfoxInitedTexs ??= new Set<THREE.Texture>()) : new Set<THREE.Texture>();
  root.traverse((obj) => {
    const mesh = obj as THREE.Mesh;
    if (!mesh.isMesh) return;
    const mats = Array.isArray(mesh.material) ? mesh.material : [mesh.material];
    for (const mat of mats) {
      if (!mat) continue;
      const isArrBound = Boolean(
        (mat.userData as { __ashfoxTerrainArr?: unknown }).__ashfoxTerrainArr,
      );
      for (const val of Object.values(mat)) {
        const tex = val as THREE.Texture | null | undefined;
        if (!tex || !tex.isTexture || seen.has(tex)) continue;
        if (
          isArrBound &&
          (tex === (mat as THREE.MeshStandardMaterial).map ||
            tex === (mat as THREE.MeshStandardMaterial).roughnessMap ||
            tex === (mat as THREE.MeshStandardMaterial).metalnessMap ||
            tex === (mat as THREE.MeshStandardMaterial).normalMap)
        ) {
          continue;
        }
        seen.add(tex);
        renderer.initTexture(tex);
      }
    }
  });
  const arrCache = (
    worldRoot?.userData as { __ashfoxArrCache?: Map<string, THREE.Texture> } | undefined
  )?.__ashfoxArrCache;
  if (arrCache) {
    for (const arrTex of arrCache.values()) {
      if (!seen.has(arrTex)) {
        seen.add(arrTex);
        renderer.initTexture(arrTex);
      }
    }
  }
}
