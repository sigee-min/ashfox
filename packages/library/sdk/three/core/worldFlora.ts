import { atlasMaterialKey, shareWorldAtlas } from './atlasPom';
import { WEATHER_TUNING } from '../../spec/ambient';
import { foliageSampler } from '../../spec/foliage';
import type { LookQualitySpec } from '../../spec/look';
import * as THREE from 'three';
import { isSharedTexture } from './assets';
import { cloneSharingUserData, collectRootMeshes } from './helpers';
import { threeAdapter } from './adapter';
import {
  copyLeafArrayBinding,
  getLeafArrayBinding,
  isArrayBoundMaterial,
  patchLeafDepthShader,
  uploadTerrainArrayTextures,
  type LeafArrayBinding,
} from './worldWaterPom';
import {
  copyArraySurface,
  getArrayCutout,
  patchArrayCutout,
  type ArraySurface,
} from './arraySurface';
import {
  LEAF_BLOCK_SSS_FRAG_BODY,
  LEAF_BLOCK_SSS_FRAG_PARS,
  LEAF_BLOCK_VERT_BODY,
  LEAF_BLOCK_VERT_PARS,
} from './worldLeafBlock';

const asMats = (m: THREE.Material | THREE.Material[]): THREE.Material[] =>
  Array.isArray(m) ? m : [m];

const patchFoliageMap = (shader: THREE.WebGLProgramParametersWithUniforms): void => {
  if (typeof shader.fragmentShader !== 'string') return;
  shader.fragmentShader = shader.fragmentShader
    .replace(
      '#include <map_pars_fragment>',
      `#include <map_pars_fragment>\n#ifdef USE_MAP\n${foliageSampler()}\n#endif`,
    )
    .replace(
      '#include <map_fragment>',
      '\n#ifdef USE_MAP\n diffuseColor *= ashfoxFoliageSample(vMapUv);\n#endif',
    );
};

const FLORA_MATS = new Set(['world_flora_mask', 'world_leaf_block', 'world_scatter']);
const isFloraMaterial = (m?: THREE.Material | null): m is THREE.Material =>
  Boolean(m && FLORA_MATS.has(m.name));

const PLANT_ROLES = new Set(['flora_ground', 'leaf_block']);
/**
 * Whether a surface is a plant: what the role of its mesh says and, where it carries none, the
 * material of ground flora or of leaves. `world_scatter` is the material of every scattered prop.
 */
export const isFoliage = (object: THREE.Object3D, material: THREE.Material): boolean => {
  for (let at: THREE.Object3D | null = object; at; at = at.parent) {
    const role = at.userData.ashfoxRole;
    if (typeof role === 'string') return PLANT_ROLES.has(role);
  }
  return material.name === 'world_flora_mask' || material.name === 'world_leaf_block';
};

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

export function floraCoverage(quality: LookQualitySpec, samples: number): boolean {
  return quality.alphaToCoverage && samples >= 2;
}

interface FloraEnvironment {
  windSpeed: number;
  readonly sunColor: { value: THREE.Color };
  alphaToCoverage: boolean;
}

const floraAmplitudes = new WeakMap<{ value: number }, Map<number, { value: number }>>();
const floraEnvAmplitudes = new WeakMap<FloraEnvironment, Map<number, { value: number }>>();
const floraEnvIds = new WeakMap<FloraEnvironment, number>();
let nextFloraEnvId = 1;

function floraEnvId(environment?: FloraEnvironment): number {
  if (!environment) return 0;
  let id = floraEnvIds.get(environment);
  if (id === undefined) {
    id = nextFloraEnvId++;
    floraEnvIds.set(environment, id);
  }
  return id;
}

function floraAmplitude(
  clock: { value: number },
  base: number,
  environment?: FloraEnvironment,
): { value: number } {
  let amps = environment ? floraEnvAmplitudes.get(environment) : floraAmplitudes.get(clock);
  if (!amps) {
    amps = new Map();
    if (environment) floraEnvAmplitudes.set(environment, amps);
    else floraAmplitudes.set(clock, amps);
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

function hasFloraCutout(source: THREE.Material): boolean {
  const std = source as THREE.MeshStandardMaterial;
  return (
    source.name !== 'world_scatter' &&
    source.alphaTest > 0 &&
    Boolean(std.map || std.alphaMap || getLeafArrayBinding(source) || getArrayCutout(source))
  );
}

function installFloraDepthHook(
  mat: THREE.MeshDepthMaterial,
  shaderKey: string,
  timeUniform: { value: number },
  isLeafBlock: boolean,
  windSway: boolean,
  patchMap: boolean,
  base: number,
  freq: number,
  environment?: FloraEnvironment,
  leafArr?: LeafArrayBinding,
  arrayCut?: ArraySurface,
): void {
  threeAdapter().materialHooks.install(mat, {
    cacheKey: () => shaderKey,
    compile: (shader) => {
      if (windSway) {
        const amp = floraAmplitude(timeUniform, base, environment);
        const freqU = { value: freq };
        if (isLeafBlock) {
          shader.uniforms.uLeafTime = timeUniform;
          shader.uniforms.uLeafAmp = amp;
          shader.uniforms.uLeafFreq = freqU;
          shader.vertexShader = `${LEAF_BLOCK_VERT_PARS}\n${shader.vertexShader}`.replace(
            '#include <begin_vertex>',
            LEAF_BLOCK_VERT_BODY,
          );
        } else {
          const flora = threeAdapter().shaders.flora;
          shader.uniforms.uFloraTime = timeUniform;
          shader.uniforms.uFloraAmp = amp;
          shader.uniforms.uFloraFreq = freqU;
          shader.vertexShader = `${flora.vertPars}\n${shader.vertexShader}`.replace(
            '#include <begin_vertex>',
            flora.vertBody,
          );
        }
      }
      if (arrayCut) patchArrayCutout(shader, arrayCut);
      if (leafArr) patchLeafDepthShader(shader, leafArr);
      else if (patchMap) patchFoliageMap(shader);
    },
  });
}

function resolveFloraDepthSpec(
  source: THREE.Material,
  windSway: boolean,
  base: number,
  freq: number,
  environment?: FloraEnvironment,
) {
  const std = source as THREE.MeshStandardMaterial;
  const map = std.map ?? null;
  const alphaMap = std.alphaMap ?? null;
  const alphaTest = source.alphaTest > 0 ? source.alphaTest : 0;
  const side = source.side;
  const shadowSide = source.shadowSide;
  const isLeafBlock = source.name === 'world_leaf_block';
  const kind = isLeafBlock ? 'leaf_block' : 'flora';
  const cutout = hasFloraCutout(source);
  const leafArr = isLeafBlock && cutout ? getLeafArrayBinding(source) : undefined;
  const envKey = windSway ? floraEnvId(environment) : 0;
  const patchMap = cutout && Boolean(map) && !leafArr;
  const arrayCut = cutout ? getArrayCutout(source) : undefined;
  return {
    map,
    alphaMap,
    alphaTest,
    side,
    shadowSide,
    isLeafBlock,
    patchMap,
    leafArr,
    arrayCut,
    key: `${kind}:${windSway ? 1 : 0}:${envKey}:${base}:${freq}:${alphaTest}:${side}:${shadowSide ?? -1}:${cutout ? 1 : 0}:${map?.uuid ?? ''}:${alphaMap?.uuid ?? ''}:${leafArr?.key ?? ''}:${arrayCut?.base.uuid ?? ''}`,
    shaderKey: `ashfox_${kind}_depth_${windSway ? 1 : 0}_${patchMap ? 1 : 0}_${leafArr ? 1 : 0}_${arrayCut ? 1 : 0}_${alphaTest > 0 ? 1 : 0}_${alphaMap ? 1 : 0}_${side}_${shadowSide ?? -1}`,
  };
}

function getFloraSwayDepthMaterial(
  source: THREE.Material,
  timeUniform: { value: number },
  windSway: boolean,
  base: number,
  freq: number,
  environment?: FloraEnvironment,
): THREE.MeshDepthMaterial {
  let byKey = FLORA_DEPTH_MATS.get(timeUniform);
  if (!byKey) {
    byKey = new Map();
    FLORA_DEPTH_MATS.set(timeUniform, byKey);
  }
  const spec = resolveFloraDepthSpec(source, windSway, base, freq, environment);
  const cached = byKey.get(spec.key);
  if (cached) return cached.material;
  const mat = new THREE.MeshDepthMaterial({
    depthPacking: THREE.RGBADepthPacking,
    ...(spec.map && spec.alphaTest > 0 ? { map: spec.map } : {}),
    ...(spec.alphaMap && spec.alphaTest > 0 ? { alphaMap: spec.alphaMap } : {}),
    ...(spec.alphaTest > 0 ? { alphaTest: spec.alphaTest } : {}),
    side: spec.side,
    ...(spec.shadowSide !== null ? { shadowSide: spec.shadowSide } : {}),
  });
  installFloraDepthHook(
    mat,
    spec.shaderKey,
    timeUniform,
    spec.isLeafBlock,
    windSway,
    spec.patchMap,
    base,
    freq,
    environment,
    spec.leafArr,
    spec.arrayCut,
  );
  const targets: (THREE.Texture | THREE.Material)[] = [];
  if (spec.map) targets.push(spec.map);
  if (spec.alphaMap && spec.alphaMap !== spec.map) targets.push(spec.alphaMap);
  if (targets.length === 0) targets.push(spec.leafArr?.base ?? spec.arrayCut?.base ?? source);
  let released = false;
  const release = (): void => {
    if (released) return;
    released = true;
    byKey!.delete(spec.key);
    for (const t of targets) t.removeEventListener('dispose', release);
    mat.map = mat.alphaMap = null;
    mat.dispose();
  };
  for (const t of targets) t.addEventListener('dispose', release);
  byKey.set(spec.key, { material: mat, release });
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

const buildLeafTransmissionUniforms = (sssCfg?: FloraSssSpec) => {
  const transmission = new Float32Array(256);
  if (sssCfg?.transmission) transmission.set(sssCfg.transmission.slice(0, 256));
  return {
    uLeafGrid: { value: new THREE.Vector2(sssCfg?.grid?.[0] ?? 0, sssCfg?.grid?.[1] ?? 0) },
    uLeafTransmission: { value: transmission },
  };
};

function patchLeafBlockCompile(
  shader: THREE.WebGLProgramParametersWithUniforms,
  sunRef: { value: THREE.Vector3 },
  environment: FloraEnvironment | undefined,
  sssCfg: FloraSssSpec | undefined,
  leafArr: LeafArrayBinding | undefined,
  leafSssBody: string,
): void {
  if (typeof shader.fragmentShader !== 'string') return;
  if (!leafArr) patchFoliageMap(shader);
  Object.assign(shader.uniforms, {
    uSunDir: sunRef,
    uLeafSunColor: environment?.sunColor ?? { value: new THREE.Color(1, 1, 1) },
    ...buildLeafTransmissionUniforms(sssCfg),
    uLeafSssStrength: {
      value: typeof sssCfg?.strength === 'number' ? sssCfg.strength : 0.34,
    },
    uLeafSssPower: { value: typeof sssCfg?.power === 'number' ? sssCfg.power : 2.2 },
  });
  shader.fragmentShader = `${LEAF_BLOCK_SSS_FRAG_PARS}\n${shader.fragmentShader}`.replace(
    '#include <lights_fragment_end>',
    leafSssBody,
  );
}

function resolveLeafSssBody(
  src: THREE.Material,
  dst: THREE.Material,
): {
  readonly leafArr: LeafArrayBinding | undefined;
  readonly body: string;
} {
  const leafArr = getLeafArrayBinding(src);
  if (!leafArr) return { leafArr: undefined, body: LEAF_BLOCK_SSS_FRAG_BODY };
  copyLeafArrayBinding(src, dst);
  return {
    leafArr,
    body: LEAF_BLOCK_SSS_FRAG_BODY.replace('#ifdef USE_MAP', '#if 1').replace(
      'vMapUv',
      'vAshfoxLeafUv',
    ),
  };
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
  const cloned = cloneSharingUserData(mat);
  copyArraySurface(mat, cloned);
  const { leafArr, body: leafSssBody } = resolveLeafSssBody(mat, cloned);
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
    : isLeafBlock
      ? windSway
        ? '|ashfox_leaf_block_sway'
        : '|ashfox_leaf_block'
      : windSway
        ? '|ashfox_flora_sway'
        : '|ashfox_foliage_norm';
  const sssCfg = ud?.ashfoxSss;
  threeAdapter().materialHooks.install(cloned, {
    cacheKey: () => `${prevKey ? prevKey.call(cloned) : ''}${tag}:${isGroundMat}:${isLeafBlock}`,
    compile: (shader, r) => {
      if (prevCompile) prevCompile.call(cloned, shader, r);
      if (isLeafBlock) {
        patchLeafBlockCompile(shader, sunRef, environment, sssCfg, leafArr, leafSssBody);
        if (windSway) {
          shader.uniforms.uLeafTime = timeUniform;
          shader.uniforms.uLeafAmp = amplitude;
          shader.uniforms.uLeafFreq = { value: freq };
          shader.vertexShader = `${LEAF_BLOCK_VERT_PARS}\n${shader.vertexShader}`.replace(
            '#include <begin_vertex>',
            LEAF_BLOCK_VERT_BODY,
          );
        }
        return;
      }
      const flora = threeAdapter().shaders.flora;
      if (!isScatter && typeof shader.fragmentShader === 'string') {
        patchFoliageMap(shader);
        Object.assign(shader.uniforms, {
          uSunDir: sunRef,
          uFloraSunColor: environment?.sunColor ?? { value: new THREE.Color(1, 1, 1) },
          ...buildLeafTransmissionUniforms(sssCfg),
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

function selectFloraDepthMaterial(
  mats: readonly THREE.Material[],
  timeUniform: { value: number },
  environment?: FloraEnvironment,
): THREE.MeshDepthMaterial | undefined {
  for (const m of mats) {
    if (!isFloraMaterial(m)) continue;
    const cfg = readFloraSwayConfig(m);
    if (!cfg.windSway && !hasFloraCutout(m)) continue;
    return getFloraSwayDepthMaterial(m, timeUniform, cfg.windSway, cfg.amp, cfg.freq, environment);
  }
  return undefined;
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
    if (role !== 'flora_ground' && role !== 'leaf_block' && !mats.some(isFloraMaterial)) continue;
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
      rawMesh.customDepthMaterial = selectFloraDepthMaterial(next, timeUniform, environment);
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

interface TexImageLike {
  readonly currentSrc?: string;
  readonly src?: string;
  readonly data?: unknown;
  readonly width?: number;
  readonly height?: number;
  readonly depth?: number;
}

interface TexExtraFields extends THREE.Texture {
  readonly wrapR?: number;
  readonly isDataTexture?: boolean;
  readonly isDataArrayTexture?: boolean;
  readonly isData3DTexture?: boolean;
  readonly isCompressedTexture?: boolean;
  readonly isCompressedArrayTexture?: boolean;
}

interface DedupEntry {
  readonly material: THREE.Material;
  readonly isLod12: boolean;
  readonly metaKey: string;
}

const WORLD_MAT_BUCKETS = new WeakMap<Map<string, THREE.Material>, Map<string, DedupEntry[]>>();

function texImage(tex: THREE.Texture): TexImageLike | null | undefined {
  return (tex.source?.data ?? tex.image) as TexImageLike | null | undefined;
}

function texUrl(img: TexImageLike | null | undefined): string {
  const raw =
    typeof img?.currentSrc === 'string' && img.currentSrc
      ? img.currentSrc
      : typeof img?.src === 'string'
        ? img.src
        : '';
  return raw && !raw.startsWith('blob:') ? raw : '';
}

function texUvKey(tex: THREE.Texture | null | undefined): string {
  return !tex?.isTexture
    ? '0'
    : `${tex.offset.x},${tex.offset.y},${tex.repeat.x},${tex.repeat.y},${tex.center.x},${tex.center.y},${tex.rotation}`;
}

function texIdentityKey(tex: THREE.Texture | null | undefined): string {
  if (!tex?.isTexture) return '0';
  const img = texImage(tex);
  const raw = texUrl(img);
  let id: string;
  if (raw) {
    id = `u:${raw}`;
  } else if (img && ArrayBuffer.isView(img.data)) {
    // Candidate bucket fingerprint only; full equivalence is checked before aliasing or disposal.
    const bytes = new Uint8Array(img.data.buffer, img.data.byteOffset, img.data.byteLength);
    let h = 2166136261;
    for (let i = 0, step = Math.max(1, Math.ceil(bytes.length / 128)); i < bytes.length; i += step)
      h = Math.imul(h ^ bytes[i]!, 16777619) >>> 0;
    id = `${img.width ?? 0}x${img.height ?? 0}x${img.depth ?? 0}:${img.data.constructor.name}:b:${bytes.length}:${h}`;
  } else {
    id = tex.source?.uuid ?? tex.uuid;
  }
  const ex = tex as TexExtraFields;
  const flags = `${ex.isDataTexture ? 1 : 0}${ex.isDataArrayTexture ? 1 : 0}${ex.isData3DTexture ? 1 : 0}${ex.isCompressedTexture ? 1 : 0}${ex.isCompressedArrayTexture ? 1 : 0}`;
  return `${id}@${texUvKey(tex)}@${tex.wrapS},${tex.wrapT},${ex.wrapR ?? 0},${tex.magFilter},${tex.minFilter},${tex.anisotropy},${tex.format},${tex.type},${tex.internalFormat ?? ''},${tex.colorSpace},${tex.flipY ? 1 : 0},${tex.premultiplyAlpha ? 1 : 0},${tex.unpackAlignment},${tex.generateMipmaps ? 1 : 0},${tex.matrixAutoUpdate ? 1 : 0},${tex.channel ?? 0},${flags},${tex.mipmaps?.length ?? 0}`;
}

function areTypedViewsEqual(a: ArrayBufferView, b: ArrayBufferView): boolean {
  if (a === b) return true;
  if (a.constructor !== b.constructor || a.byteLength !== b.byteLength) return false;
  if (a.buffer === b.buffer && a.byteOffset === b.byteOffset) return true;
  const len = a.byteLength;
  let i = 0;
  if (len >= 4 && ((a.byteOffset | b.byteOffset) & 3) === 0) {
    const words = len >>> 2;
    const u32a = new Uint32Array(a.buffer, a.byteOffset, words);
    const u32b = new Uint32Array(b.buffer, b.byteOffset, words);
    for (let w = 0; w < words; w += 1) {
      if (u32a[w] !== u32b[w]) return false;
    }
    i = words << 2;
  }
  const u8a = new Uint8Array(a.buffer, a.byteOffset, len);
  const u8b = new Uint8Array(b.buffer, b.byteOffset, len);
  for (; i < len; i += 1) {
    if (u8a[i] !== u8b[i]) return false;
  }
  return true;
}

function areTexDimsEqual(
  a: TexImageLike | null | undefined,
  b: TexImageLike | null | undefined,
): boolean {
  return (
    (a?.width ?? 0) === (b?.width ?? 0) &&
    (a?.height ?? 0) === (b?.height ?? 0) &&
    (a?.depth ?? 0) === (b?.depth ?? 0)
  );
}

function areMipmapsEqual(a: readonly unknown[], b: readonly unknown[]): boolean {
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i += 1) {
    const ma = a[i] as TexImageLike | null | undefined;
    const mb = b[i] as TexImageLike | null | undefined;
    if (!areTexDimsEqual(ma, mb)) return false;
    const da = ma?.data;
    const db = mb?.data;
    if (ArrayBuffer.isView(da) || ArrayBuffer.isView(db)) {
      if (!ArrayBuffer.isView(da) || !ArrayBuffer.isView(db) || !areTypedViewsEqual(da, db)) {
        return false;
      }
    } else if (da !== db) {
      return false;
    }
  }
  return true;
}

function areTexMatrixEqual(a: THREE.Texture, b: THREE.Texture): boolean {
  if (a.matrixAutoUpdate !== b.matrixAutoUpdate) return false;
  if (a.matrixAutoUpdate) return true;
  for (let i = 0; i < 16; i += 1) {
    if (a.matrix.elements[i] !== b.matrix.elements[i]) return false;
  }
  return true;
}

function areTexSamplingEqual(a: THREE.Texture, b: THREE.Texture): boolean {
  if (texUvKey(a) !== texUvKey(b) || !areTexMatrixEqual(a, b)) return false;
  const ea = a as TexExtraFields;
  const eb = b as TexExtraFields;
  return (
    a.wrapS === b.wrapS &&
    a.wrapT === b.wrapT &&
    ea.wrapR === eb.wrapR &&
    a.magFilter === b.magFilter &&
    a.minFilter === b.minFilter &&
    a.anisotropy === b.anisotropy &&
    a.format === b.format &&
    a.type === b.type &&
    a.internalFormat === b.internalFormat &&
    a.colorSpace === b.colorSpace &&
    a.flipY === b.flipY &&
    a.premultiplyAlpha === b.premultiplyAlpha &&
    a.unpackAlignment === b.unpackAlignment &&
    a.generateMipmaps === b.generateMipmaps &&
    a.channel === b.channel &&
    Boolean(ea.isDataTexture) === Boolean(eb.isDataTexture) &&
    Boolean(ea.isDataArrayTexture) === Boolean(eb.isDataArrayTexture) &&
    Boolean(ea.isData3DTexture) === Boolean(eb.isData3DTexture) &&
    Boolean(ea.isCompressedTexture) === Boolean(eb.isCompressedTexture) &&
    Boolean(ea.isCompressedArrayTexture) === Boolean(eb.isCompressedArrayTexture)
  );
}

function areTexturesEquivalent(
  a: THREE.Texture | null | undefined,
  b: THREE.Texture | null | undefined,
): boolean {
  if (!a?.isTexture || !b?.isTexture) return Boolean(a?.isTexture) === Boolean(b?.isTexture);
  if (a === b) return true;
  if (!areTexSamplingEqual(a, b)) return false;
  if ((a.mipmaps?.length || b.mipmaps?.length) && !areMipmapsEqual(a.mipmaps, b.mipmaps)) {
    return false;
  }
  const imgA = texImage(a);
  const imgB = texImage(b);
  if (a.source && a.source === b.source && imgA === imgB) return true;
  const urlA = texUrl(imgA);
  const urlB = texUrl(imgB);
  if (urlA || urlB) return Boolean(urlA) && urlA === urlB && areTexDimsEqual(imgA, imgB);
  const dA = imgA?.data;
  const dB = imgB?.data;
  if (ArrayBuffer.isView(dA) || ArrayBuffer.isView(dB)) {
    return (
      ArrayBuffer.isView(dA) &&
      ArrayBuffer.isView(dB) &&
      areTexDimsEqual(imgA, imgB) &&
      areTypedViewsEqual(dA, dB)
    );
  }
  return (a.source?.uuid ?? a.uuid) === (b.source?.uuid ?? b.uuid);
}

function terrainUvKey(mat: THREE.Material, tex: THREE.Texture | null | undefined): string {
  if (tex?.isTexture) return texUvKey(tex);
  return (mat.userData as { __ashfoxTerrainUv?: string }).__ashfoxTerrainUv ?? '0';
}

function areMaterialTexturesEquivalent(a: THREE.Material, b: THREE.Material): boolean {
  const arrA = (a.userData as { __ashfoxTerrainArr?: THREE.Texture }).__ashfoxTerrainArr;
  const arrB = (b.userData as { __ashfoxTerrainArr?: THREE.Texture }).__ashfoxTerrainArr;
  const hasArr = Boolean(arrA || arrB);
  if (hasArr && !areTexturesEquivalent(arrA, arrB)) return false;
  const pa = a as THREE.MeshPhysicalMaterial;
  const pb = b as THREE.MeshPhysicalMaterial;
  for (const slot of MAT_TEX_SLOTS) {
    if (hasArr && TERRAIN_ARR_SLOTS.has(slot)) {
      if (slot === 'map' && terrainUvKey(pa, pa[slot]) !== terrainUvKey(pb, pb[slot])) return false;
      continue;
    }
    if (!areTexturesEquivalent(pa[slot], pb[slot])) return false;
  }
  return true;
}

function matColorKey(color: THREE.Color | undefined): string {
  return color?.isColor ? `${color.r},${color.g},${color.b}` : '';
}

function matScalarSignature(mat: THREE.Material): string {
  const alphaMode = mat.transparent ? 'B' : mat.alphaTest > 0 ? 'M' : 'O';
  const colored = mat as THREE.Material & {
    readonly color?: THREE.Color;
    readonly emissive?: THREE.Color;
  };
  const common = `${alphaMode}|${mat.alphaTest}|${mat.opacity}|${mat.side}|${mat.shadowSide ?? -1}|${mat.vertexColors ? 1 : 0}|${mat.blending}|${mat.depthWrite ? 1 : 0}|${mat.depthTest ? 1 : 0}|${mat.alphaToCoverage ? 1 : 0}|${matColorKey(colored.color)}|${matColorKey(colored.emissive)}`;
  const std = mat as THREE.MeshStandardMaterial;
  if (!std.isMeshStandardMaterial) return common;
  const p = std as THREE.MeshPhysicalMaterial;
  const phys = p.isMeshPhysicalMaterial
    ? [
        p.ior,
        p.specularIntensity,
        ...p.specularColor.toArray(),
        p.anisotropy,
        p.anisotropyRotation,
        p.clearcoat,
        p.clearcoatRoughness,
        p.clearcoatNormalScale.x,
        p.clearcoatNormalScale.y,
        p.iridescence,
        p.iridescenceIOR,
        ...p.iridescenceThicknessRange,
        p.sheen,
        p.sheenRoughness,
        ...p.sheenColor.toArray(),
        p.transmission,
        p.thickness,
        p.attenuationDistance,
        ...p.attenuationColor.toArray(),
        p.dispersion,
      ].join('|')
    : '';
  const ns = std.normalScale ? `${std.normalScale.x},${std.normalScale.y}` : '';
  return `${common}|${std.roughness}|${std.metalness}|${std.emissiveIntensity}|${ns}|${std.aoMapIntensity}|${std.envMapIntensity}|${std.flatShading ? 1 : 0}|${phys}`;
}

function matNonTexKey(mat: THREE.Material, isLod12: boolean): string {
  const ud = mat.userData as {
    ashfoxTerrainArray?: unknown;
    ashfoxWater?: unknown;
    ashfoxFlora?: unknown;
    ashfoxSss?: unknown;
    __ashfoxLeafArrKey?: string;
    __ashfoxScatterArrKey?: string;
  };
  const progKey = threeAdapter().materialHooks.read(mat).cacheKey;
  const prog = progKey ? progKey.call(mat) : '';
  const meta = `${JSON.stringify(ud?.ashfoxTerrainArray ?? null)}|${JSON.stringify(ud?.ashfoxWater ?? null)}|${JSON.stringify(ud?.ashfoxFlora ?? null)}|${JSON.stringify(ud?.ashfoxSss ?? null)}|${ud?.__ashfoxLeafArrKey ?? ''}|${ud?.__ashfoxScatterArrKey ?? ''}`;
  return `${mat.type}|${mat.name}|${isLod12 ? 1 : 0}|${matScalarSignature(mat)}|${prog}|${atlasMaterialKey(mat)}|${meta}`;
}

function worldMaterialKey(mat: THREE.Material, metaKey: string): string {
  const phys = mat as THREE.MeshPhysicalMaterial;
  const arr = (mat.userData as { __ashfoxTerrainArr?: THREE.Texture }).__ashfoxTerrainArr;
  const arrKey = arr ? `arr:${texIdentityKey(arr)}` : '';
  const texSig = MAT_TEX_SLOTS.map((slot) => {
    const tex = phys[slot];
    if (arrKey && TERRAIN_ARR_SLOTS.has(slot)) {
      return slot === 'map' ? `${arrKey}@${terrainUvKey(mat, tex)}` : arrKey;
    }
    return texIdentityKey(tex);
  }).join(';');
  return `${metaKey}|${texSig}`;
}

function getWorldMatBuckets(shared: Map<string, THREE.Material>): Map<string, DedupEntry[]> {
  let buckets = WORLD_MAT_BUCKETS.get(shared);
  if (!buckets) {
    buckets = new Map();
    WORLD_MAT_BUCKETS.set(shared, buckets);
  } else if (shared.size === 0 && buckets.size > 0) {
    buckets.clear();
  }
  return buckets;
}

function findEquivalentCandidate(
  buckets: ReadonlyMap<string, DedupEntry[]>,
  key: string,
  mat: THREE.Material,
  isLod12: boolean,
  metaKey: string,
): THREE.Material | undefined {
  const bucket = buckets.get(key);
  if (!bucket) return undefined;
  for (const entry of bucket) {
    if (entry.material === mat) return entry.material;
    if (entry.isLod12 !== isLod12 || entry.metaKey !== metaKey) continue;
    if (areMaterialTexturesEquivalent(entry.material, mat)) return entry.material;
  }
  return undefined;
}

function recordDedupCandidate(
  buckets: Map<string, DedupEntry[]>,
  shared: Map<string, THREE.Material>,
  key: string,
  entry: DedupEntry,
): void {
  const bucket = buckets.get(key);
  if (bucket) bucket.push(entry);
  else buckets.set(key, [entry]);
  shared.set(shared.has(key) ? `${key}\0${entry.material.uuid}` : key, entry.material);
}

/** Deduplicates named chunk materials across `worldRoot` and disposes superseded duplicates + textures. */
export function deduplicateWorldMaterials(
  partRoot: THREE.Object3D,
  worldRoot: THREE.Object3D,
  meshes?: readonly THREE.Mesh[],
): void {
  const ud = worldRoot.userData as { __ashfoxSharedWorldMats?: Map<string, THREE.Material> };
  const shared = (ud.__ashfoxSharedWorldMats ??= new Map<string, THREE.Material>());
  const buckets = getWorldMatBuckets(shared);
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
      const isLod12 = !usedInLod0.has(m);
      const metaKey = matNonTexKey(m, isLod12);
      const key = worldMaterialKey(m, metaKey);
      const canon = findEquivalentCandidate(buckets, key, m, isLod12, metaKey);
      if (!canon) {
        recordDedupCandidate(buckets, shared, key, { material: m, isLod12, metaKey });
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
    const phys = dup as THREE.MeshPhysicalMaterial;
    for (const slot of MAT_TEX_SLOTS) {
      const tex = phys[slot];
      if (!tex?.isTexture || protectedResources.has(tex) || isSharedTexture(tex)) continue;
      protectedResources.add(tex);
      tex.dispose();
      phys[slot] = null;
    }
    dup.dispose();
  }
}

function isDetachedArraySlot(
  mat: THREE.Material,
  tex: THREE.Texture,
  isArrBound: boolean,
): boolean {
  if (!isArrBound) return false;
  const std = mat as THREE.MeshStandardMaterial;
  return (
    tex === std.map ||
    tex === std.roughnessMap ||
    tex === std.metalnessMap ||
    tex === std.normalMap ||
    tex === std.aoMap ||
    tex === std.emissiveMap
  );
}

export function initPartTextures(
  root: THREE.Object3D,
  renderer?: THREE.WebGLRenderer,
  worldRoot?: THREE.Object3D | null,
  meshes?: readonly THREE.Mesh[],
): void {
  if (!renderer || typeof renderer.initTexture !== 'function') return;
  const partMeshes = meshes ?? collectRootMeshes(root);
  uploadTerrainArrayTextures(root, renderer, worldRoot, partMeshes);
  const ud = worldRoot?.userData as { __ashfoxInitedTexs?: Set<THREE.Texture> } | undefined;
  const seen = ud ? (ud.__ashfoxInitedTexs ??= new Set<THREE.Texture>()) : new Set<THREE.Texture>();
  for (const mesh of partMeshes) {
    const mats = Array.isArray(mesh.material) ? mesh.material : [mesh.material];
    for (const mat of mats) {
      if (!mat) continue;
      const isArrBound = isArrayBoundMaterial(mat);
      for (const val of Object.values(mat)) {
        const tex = val as THREE.Texture | null | undefined;
        if (!tex?.isTexture || seen.has(tex)) continue;
        if (isDetachedArraySlot(mat, tex, isArrBound)) continue;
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
      seen.add(arrTex);
    }
  }
}
