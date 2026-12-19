import { atlasMaterialKey, shareWorldAtlas } from './atlasPom';
import { WEATHER_TUNING } from '../../spec/ambient';
import { foliageSampler } from '../../spec/foliage';
import type { LookQualitySpec } from '../../spec/look';
import * as THREE from 'three';
import { hasSharedTextureSource, isSharedTexture } from './assets';
import { collectRootMeshes } from './helpers';
import { threeAdapter } from './adapter';
import { ASHFOX_WATER_COMPOSITE_LAYER } from '../../spec/water';
import type { ResolvedWater } from '../../spec/worldManifest';
import type { AshfoxExportedWaterConfig } from './worldTypes';

const asMats = (m: THREE.Material | THREE.Material[]): THREE.Material[] =>
  Array.isArray(m) ? m : [m];

const patchFoliageMap = (shader: THREE.WebGLProgramParametersWithUniforms): void => {
  if (typeof shader.fragmentShader !== 'string') return;
  shader.fragmentShader = shader.fragmentShader
    .replace(
      '#include <map_pars_fragment>',
      `#include <map_pars_fragment>\n#ifdef USE_MAP\n${foliageSampler('three')}\n#endif`,
    )
    .replace(
      '#include <map_fragment>',
      '\n#ifdef USE_MAP\n diffuseColor *= ashfoxFoliageSample(vMapUv);\n#endif',
    );
};

export function isWorldWaterMesh(obj: THREE.Object3D): obj is THREE.Mesh {
  const mesh = obj as THREE.Mesh;
  if (!mesh.isMesh) return false;
  if ((mesh.userData as AshfoxObjectMeta | undefined)?.ashfoxRole === 'water') return true;
  return asMats(mesh.material).some(
    (m) => m && (m.name === 'world_water' || m.name === 'world_water_cascade'),
  );
}

export function readExportedWaterConfig(
  mats: THREE.Material | THREE.Material[],
): AshfoxExportedWaterConfig | undefined {
  for (const m of asMats(mats)) {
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
  meshes?: readonly THREE.Mesh[],
): THREE.Mesh[] {
  const bound: THREE.Mesh[] = [];
  for (const obj of meshes ?? collectRootMeshes(root)) {
    if (!isWorldWaterMesh(obj)) continue;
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
    bound.push(obj);
  }
  for (const obj of bound) targetSet.add(obj);
  return bound;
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
  threeAdapter().materialHooks.install(mat, {
    cacheKey: () => shaderKey,
    compile: (shader) => {
      const flora = threeAdapter().shaders.flora;
      shader.uniforms.uFloraTime = timeUniform;
      shader.uniforms.uFloraAmp = floraAmplitude(timeUniform, base, environment);
      shader.uniforms.uFloraFreq = { value: freq };
      shader.vertexShader = `${flora.vertPars}\n${shader.vertexShader}`.replace(
        '#include <begin_vertex>',
        flora.vertBody,
      );
      if (cutout) patchFoliageMap(shader);
    },
  });
  const targets: (THREE.Texture | THREE.Material)[] = [
    ...(map ? [map] : []),
    ...(alphaMap && alphaMap !== map ? [alphaMap] : []),
  ];
  if (targets.length === 0) targets.push(source);
  let released = false;
  const release = (): void => {
    if (released) return;
    released = true;
    byKey!.delete(key);
    for (const t of targets) t.removeEventListener('dispose', release);
    mat.map = null;
    mat.alphaMap = null;
    mat.dispose();
  };
  for (const t of targets) t.addEventListener('dispose', release);
  byKey.set(key, { material: mat, release });
  return mat;
}

interface AshfoxObjectMeta {
  readonly ashfoxRole?: unknown;
  readonly ashfoxTier?: unknown;
  readonly ashfoxCastShadow?: unknown;
}

interface FloraSssSpec {
  readonly grid?: readonly [number, number];
  readonly transmission?: readonly number[];
  readonly strength?: number;
  readonly power?: number;
}

function prepareFloraMaterialClone(
  mat: THREE.Material,
  timeUniform: { value: number },
  clones: Map<THREE.Material, THREE.Material>,
  sunDirUniform?: { value: THREE.Vector3 },
  environment?: FloraEnvironment,
): THREE.Material {
  if (!isFloraMaterial(mat)) return mat;
  const ud = mat.userData as {
    ashfoxFlora?: { windSway?: boolean; swayAmplitude?: number; swayFrequency?: number };
    ashfoxSss?: FloraSssSpec;
  };
  if (mat.name === 'world_scatter' && !ud?.ashfoxFlora?.windSway) return mat;
  const existing = clones.get(mat);
  if (existing) return existing;
  const cloned = mat.clone();
  const isGroundMat = mat.name === 'world_flora_mask';
  const isLeafBlock = mat.name === 'world_leaf_block';
  const isScatter = mat.name === 'world_scatter';
  const targetUd = cloned.userData as Record<string, unknown>;
  const sunRef =
    sunDirUniform ??
    (targetUd.__ashfoxFloraSunDir as { value: THREE.Vector3 } | undefined) ??
    ({ value: new THREE.Vector3(0.45, 0.78, -0.42).normalize() } as { value: THREE.Vector3 });
  targetUd.__ashfoxFloraSunDir = sunRef;
  const { windSway, amp, freq } = readFloraSwayConfig(mat);
  const amplitude = floraAmplitude(timeUniform, amp, environment);
  if (!isScatter) cloned.alphaToCoverage = cloned.alphaTest > 0 && !!environment?.alphaToCoverage;
  const { compile: prevCompile, cacheKey: prevKey } = threeAdapter().materialHooks.read(mat);
  const tag = isScatter
    ? windSway
      ? '|ashfox_scatter_sway'
      : ''
    : windSway
      ? '|ashfox_flora_sway'
      : '|ashfox_foliage_norm';
  const sssCfg = ud?.ashfoxSss;
  threeAdapter().materialHooks.install(cloned, {
    cacheKey: () => `${prevKey ? prevKey.call(cloned) : ''}${tag}:${isGroundMat}:${isLeafBlock}`,
    compile: (shader, r) => {
      if (prevCompile) prevCompile.call(cloned, shader, r);
      const flora = threeAdapter().shaders.flora;
      if (!isScatter && typeof shader.fragmentShader === 'string') {
        patchFoliageMap(shader);
        const transmission = new Float32Array(256);
        if (sssCfg?.transmission) transmission.set(sssCfg.transmission);
        Object.assign(shader.uniforms, {
          uSunDir: sunRef,
          uFloraSunColor: environment?.sunColor ?? { value: new THREE.Color(1, 1, 1) },
          uLeafGrid: { value: new THREE.Vector2(sssCfg?.grid?.[0] ?? 0, sssCfg?.grid?.[1] ?? 0) },
          uLeafTransmission: { value: transmission },
          uFloraSssStrength: {
            value:
              typeof sssCfg?.strength === 'number' ? sssCfg.strength : isGroundMat ? 0.22 : 0.34,
          },
          uFloraSssPower: { value: typeof sssCfg?.power === 'number' ? sssCfg.power : 2.2 },
        });
        shader.fragmentShader = `${flora.foliageSssFragPars}\n${shader.fragmentShader}`
          .replace('#include <normal_fragment_begin>', flora.foliageNormFrag)
          .replace('#include <lights_fragment_end>', flora.foliageSssFragBody);
        if (isGroundMat) {
          shader.fragmentShader = `${flora.fadeFragPars}\n${shader.fragmentShader}`.replace(
            '#include <alphatest_fragment>',
            flora.fadeFragBody,
          );
        }
      }
      const vertPars =
        (windSway || isGroundMat ? `${flora.vertPars}\n` : '') +
        (windSway ? '#define ASHFOX_HAS_FLORA_SWAY 1\n' : '') +
        (isGroundMat ? `${flora.fadeVertPars}\n` : '');
      if (vertPars) shader.vertexShader = vertPars + shader.vertexShader;
      if (windSway) {
        shader.uniforms.uFloraTime = timeUniform;
        shader.uniforms.uFloraAmp = amplitude;
        shader.uniforms.uFloraFreq = { value: freq };
        shader.vertexShader = shader.vertexShader.replace(
          '#include <begin_vertex>',
          flora.vertBody,
        );
      }
      if (isGroundMat) {
        shader.vertexShader = shader.vertexShader.replace(
          '#include <begin_vertex>',
          `#include <begin_vertex>\n${flora.fadeVertBody}`,
        );
      }
    },
  });
  cloned.needsUpdate = true;
  clones.set(mat, cloned);
  return cloned;
}

export function syncWorldFloraSunDir(
  root: THREE.Object3D,
  sunDir: THREE.Vector3,
  meshes?: readonly THREE.Mesh[],
): void {
  for (const mesh of meshes ?? collectRootMeshes(root)) {
    for (const m of asMats(mesh.material)) {
      if (!isFloraMaterial(m)) continue;
      const ud = m.userData as Record<string, unknown>;
      const u = (ud.__ashfoxFloraSunDir ??= { value: sunDir.clone() }) as { value: THREE.Vector3 };
      u.value.copy(sunDir);
    }
  }
}

export function bindChunkFloraMeshes(
  root: THREE.Object3D,
  timeUniform: { value: number },
  clones: Map<THREE.Material, THREE.Material>,
  sunDirUniform?: { value: THREE.Vector3 },
  environment?: FloraEnvironment,
  meshes?: readonly THREE.Mesh[],
): void {
  for (const rawMesh of meshes ?? collectRootMeshes(root)) {
    const role = (rawMesh.userData as AshfoxObjectMeta | undefined)?.ashfoxRole;
    const mats = asMats(rawMesh.material);
    if (role !== 'flora_ground' && role !== 'leaf_shell' && !mats.some(isFloraMaterial)) continue;
    let exclude = mats.some((m) => m?.name === 'world_flora_mask');
    let explicit: boolean | undefined;
    for (let cur: THREE.Object3D | null = rawMesh; cur && !exclude; cur = cur.parent) {
      const ud = cur.userData as AshfoxObjectMeta | undefined;
      if (
        ud?.ashfoxCastShadow === false ||
        ud?.ashfoxTier === 2 ||
        ud?.ashfoxRole === 'flora_ground' ||
        ud?.ashfoxRole === 'horizon' ||
        ud?.ashfoxRole === 'water'
      ) {
        exclude = true;
      } else if (explicit === undefined && typeof ud?.ashfoxCastShadow === 'boolean') {
        explicit = ud.ashfoxCastShadow;
      }
    }
    if (exclude) {
      rawMesh.castShadow = false;
      rawMesh.customDepthMaterial = undefined;
    } else if (explicit) {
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
    if (!exclude) {
      for (const m of next) {
        if (!isFloraMaterial(m)) continue;
        const cfg = readFloraSwayConfig(m);
        if (!cfg.windSway) continue;
        rawMesh.customDepthMaterial = getFloraSwayDepthMaterial(
          m,
          timeUniform,
          cfg.amp,
          cfg.freq,
          environment,
        );
        break;
      }
    }
  }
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
      protectedResources.add(tex.image);
    }
  }
}

function texUvKey(tex: THREE.Texture | null | undefined): string {
  return !tex?.isTexture
    ? '0'
    : `${tex.offset.x},${tex.offset.y},${tex.repeat.x},${tex.repeat.y},${tex.center.x},${tex.center.y},${tex.rotation}`;
}

function texIdentityKey(tex: THREE.Texture | null | undefined): string {
  if (!tex?.isTexture) return '0';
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
  let id: string;
  if (raw && !raw.startsWith('blob:')) {
    id = `u:${raw}`;
  } else if (img && ArrayBuffer.isView(img.data)) {
    const bytes = new Uint8Array(img.data.buffer, img.data.byteOffset, img.data.byteLength);
    let h = 2166136261;
    for (let i = 0, step = Math.max(1, Math.ceil(bytes.length / 128)); i < bytes.length; i += step)
      h = Math.imul(h ^ bytes[i]!, 16777619) >>> 0;
    id = `${img.width ?? 0}x${img.height ?? 0}:b:${bytes.length}:${h}`;
  } else {
    id = tex.source?.uuid ?? tex.uuid;
  }
  return `${id}@${texUvKey(tex)}@${tex.wrapS},${tex.wrapT},${tex.magFilter},${tex.minFilter},${tex.colorSpace},${tex.flipY ? 1 : 0},${tex.channel ?? 0}`;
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

/** Deduplicates named chunk materials across `worldRoot` and disposes superseded duplicates + textures. */
export function deduplicateWorldMaterials(
  partRoot: THREE.Object3D,
  worldRoot: THREE.Object3D,
  meshes?: readonly THREE.Mesh[],
): void {
  const ud = worldRoot.userData as { __ashfoxSharedWorldMats?: Map<string, THREE.Material> };
  const shared = (ud.__ashfoxSharedWorldMats ??= new Map<string, THREE.Material>());
  const targets = meshes ?? collectRootMeshes(partRoot);
  const usedInLod0 = new Set<THREE.Material>();
  for (const mesh of targets) {
    let lod12 = false;
    for (let cur: THREE.Object3D | null = mesh; cur && cur !== partRoot; cur = cur.parent) {
      const tier = (cur.userData as AshfoxObjectMeta | undefined)?.ashfoxTier;
      if (tier === 1 || tier === 2) {
        lod12 = true;
        break;
      }
    }
    if (lod12) continue;
    for (const m of asMats(mesh.material)) if (m) usedInLod0.add(m);
  }
  const survivingLocal = new Set<THREE.Material>();
  const superseded = new Set<THREE.Material>();
  for (const mesh of targets) {
    const isArr = Array.isArray(mesh.material);
    let changed = false;
    const next = asMats(mesh.material).map((m) => {
      if (
        !m ||
        !m.name ||
        (m as THREE.ShaderMaterial).isShaderMaterial ||
        m.name === 'world_water' ||
        m.name === 'world_water_cascade'
      ) {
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
  }
  if (superseded.size === 0) return;
  const protectedResources = new Set<unknown>();
  protectMatTextures(shared.values(), protectedResources);
  protectMatTextures(survivingLocal, protectedResources);
  for (const dup of superseded) {
    if (survivingLocal.has(dup)) continue;
    const rec = dup as unknown as Record<string, unknown>;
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
    dup.dispose();
  }
}

export function initPartTextures(
  root: THREE.Object3D,
  renderer?: THREE.WebGLRenderer,
  worldRoot?: THREE.Object3D | null,
  meshes?: readonly THREE.Mesh[],
): void {
  if (!renderer || typeof renderer.initTexture !== 'function') return;
  const ud = worldRoot?.userData as { __ashfoxInitedTexs?: Set<THREE.Texture> } | undefined;
  const seen = ud ? (ud.__ashfoxInitedTexs ??= new Set<THREE.Texture>()) : new Set<THREE.Texture>();
  for (const mesh of meshes ?? collectRootMeshes(root)) {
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
  }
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
