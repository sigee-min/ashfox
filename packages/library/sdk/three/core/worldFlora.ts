import { atlasMaterialKey } from './atlasPom';
import { WEATHER_TUNING } from '../../spec/ambient';
import type { RegionalMaterialExtras } from '../../spec/regionalIndex';
import type { LookQualitySpec } from '../../spec/look';
import * as THREE from 'three';
import { cloneSharingUserData, collectRootMeshes } from './helpers';
import { threeAdapter } from './adapter';
import {
  copyLeafArrayBinding,
  getLeafArrayBinding,
  patchLeafDepthShader,
  type LeafArrayBinding,
} from './worldWaterPom';
import { copyArraySurface, getArrayCutout, patchArrayCutout } from './arraySurface';
import {
  LEAF_BLOCK_SSS_FRAG_BODY,
  LEAF_BLOCK_SSS_FRAG_PARS,
  LEAF_BLOCK_VERT_BODY,
  LEAF_BLOCK_VERT_PARS,
} from './worldLeafBlock';

const asMats = (m: THREE.Material | THREE.Material[]): THREE.Material[] =>
  Array.isArray(m) ? m : [m];

const PLANT_ROLES = new Set(['flora_ground', 'leaf_block']);
const isFloraMaterial = (m?: THREE.Material | null): m is THREE.Material =>
  !!m && (PLANT_ROLES.has(m.userData.ashfoxRole) || m.userData.ashfoxRole === 'scatter_solid');

export const isFoliage = (object: THREE.Object3D, material: THREE.Material): boolean => {
  for (let at: THREE.Object3D | null = object; at; at = at.parent) {
    const role = at.userData.ashfoxRole;
    if (typeof role === 'string') return PLANT_ROLES.has(role);
  }
  return PLANT_ROLES.has(material.userData.ashfoxRole);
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

const floraAmplitudes = new WeakMap<
  FloraEnvironment | { value: number },
  Map<number, { value: number }>
>();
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
  const owner = environment ?? clock;
  let amps = floraAmplitudes.get(owner);
  if (!amps) {
    amps = new Map();
    floraAmplitudes.set(owner, amps);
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

const stillFlora = { windSway: false, swayAmplitude: 0, swayFrequency: 0 };

export function readFloraSwayConfig(mat: THREE.Material) {
  const cfg = mat.userData.ashfoxFlora as typeof stillFlora | undefined;
  return cfg?.windSway ? cfg : stillFlora;
}

function patchFloraSway(
  shader: THREE.WebGLProgramParametersWithUniforms,
  isLeafBlock: boolean,
  time: { value: number },
  amplitude: { value: number },
  frequency: number,
  declarations = isLeafBlock ? LEAF_BLOCK_VERT_PARS : threeAdapter().shaders.flora.vertPars,
): void {
  const prefix = isLeafBlock ? 'uLeaf' : 'uFlora';
  shader.uniforms[`${prefix}Time`] = time;
  shader.uniforms[`${prefix}Amp`] = amplitude;
  shader.uniforms[`${prefix}Freq`] = { value: frequency };
  if (declarations) shader.vertexShader = `${declarations}\n${shader.vertexShader}`;
  shader.vertexShader = shader.vertexShader.replace(
    '#include <begin_vertex>',
    isLeafBlock ? LEAF_BLOCK_VERT_BODY : threeAdapter().shaders.flora.vertBody,
  );
}

function floraCutoutBindings(source: THREE.Material) {
  if (source.userData.ashfoxRole === 'scatter_solid' || !(source.alphaTest > 0)) return;
  const std = source as THREE.MeshStandardMaterial;
  const leafBinding = getLeafArrayBinding(source);
  const arrayCut = getArrayCutout(source);
  if (std.map || std.alphaMap || leafBinding || arrayCut) return { leafBinding, arrayCut };
}

function resolveFloraDepthSpec(source: THREE.Material, environment?: FloraEnvironment) {
  const { windSway, swayAmplitude: base, swayFrequency: freq } = readFloraSwayConfig(source);
  const std = source as THREE.MeshStandardMaterial;
  const map = std.map ?? null;
  const alphaMap = std.alphaMap ?? null;
  const alphaTest = source.alphaTest > 0 ? source.alphaTest : 0;
  const side = source.side;
  const shadowSide = source.shadowSide;
  const isLeafBlock = source.userData.ashfoxRole === 'leaf_block';
  const kind = isLeafBlock ? 'leaf_block' : 'flora';
  const cutout = floraCutoutBindings(source);
  if (!windSway && !cutout) return undefined;
  const leafArr = isLeafBlock ? cutout?.leafBinding : undefined;
  const arrayCut = cutout?.arrayCut;
  const envKey = windSway ? floraEnvId(environment) : 0;
  const patchMap = Boolean(cutout && map && !leafArr);
  return {
    windSway,
    base,
    freq,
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

function getFloraDepthMaterial(
  source: THREE.Material,
  timeUniform: { value: number },
  environment?: FloraEnvironment,
): THREE.MeshDepthMaterial | undefined {
  const spec = resolveFloraDepthSpec(source, environment);
  if (!spec) return undefined;
  let byKey = FLORA_DEPTH_MATS.get(timeUniform);
  if (!byKey) {
    byKey = new Map();
    FLORA_DEPTH_MATS.set(timeUniform, byKey);
  }
  const cached = byKey.get(spec.key);
  if (cached) return cached.material;
  const mat = new THREE.MeshDepthMaterial({
    depthPacking: THREE.RGBADepthPacking,
    map: spec.alphaTest > 0 ? spec.map : null,
    alphaMap: spec.alphaTest > 0 ? spec.alphaMap : null,
    alphaTest: spec.alphaTest,
    side: spec.side,
    shadowSide: spec.shadowSide,
  });
  threeAdapter().materialHooks.install(mat, {
    cacheKey: () => spec.shaderKey,
    compile: (shader) => {
      if (spec.windSway) {
        patchFloraSway(
          shader,
          spec.isLeafBlock,
          timeUniform,
          floraAmplitude(timeUniform, spec.base, environment),
          spec.freq,
        );
      }
      if (spec.arrayCut) patchArrayCutout(shader, spec.arrayCut);
      if (spec.leafArr) patchLeafDepthShader(shader, spec.leafArr);
      else if (spec.patchMap) threeAdapter().shaders.flora.patchMap(shader);
    },
  });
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
  if (!leafArr) threeAdapter().shaders.flora.patchMap(shader);
  Object.assign(shader.uniforms, {
    uSunDir: sunRef,
    uLeafSunColor: environment?.sunColor ?? { value: new THREE.Color(1, 1, 1) },
    ...buildLeafTransmissionUniforms(sssCfg),
    uLeafSssStrength: {
      value: sssCfg?.strength ?? 0,
    },
    uLeafSssPower: { value: sssCfg?.power ?? 0 },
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
    ashfoxSss?: FloraSssSpec;
    ashfoxArray?: string;
  };
  const { windSway, swayAmplitude: amp, swayFrequency: freq } = readFloraSwayConfig(mat);
  if (mat.userData.ashfoxRole === 'scatter_solid' && !windSway) return mat;
  const existing = clones.get(mat);
  if (existing) return existing;
  const cloned = cloneSharingUserData(mat);
  copyArraySurface(mat, cloned);
  const { leafArr, body: leafSssBody } = resolveLeafSssBody(mat, cloned);
  const isGroundMat = mat.userData.ashfoxRole === 'flora_ground';
  const isLeafBlock = mat.userData.ashfoxRole === 'leaf_block';
  const isScatter = mat.userData.ashfoxRole === 'scatter_solid';
  const targetUd = cloned.userData as Record<string, unknown>;
  const sunRef =
    sunDirUniform ??
    (targetUd.__ashfoxFloraSunDir as { value: THREE.Vector3 } | undefined) ??
    ({ value: new THREE.Vector3(0.45, 0.78, -0.42).normalize() } as { value: THREE.Vector3 });
  targetUd.__ashfoxFloraSunDir = sunRef;
  const amplitude = floraAmplitude(timeUniform, amp, environment);
  if (!isScatter) cloned.alphaToCoverage = cloned.alphaTest > 0 && !!environment?.alphaToCoverage;
  const { compile: prevCompile, cacheKey: prevKey } = threeAdapter().materialHooks.read(mat);
  const tag = `|ashfox_flora:${isScatter}:${isGroundMat}:${isLeafBlock}:${windSway}:${ud.ashfoxArray ?? ''}`;
  const sssCfg = ud?.ashfoxSss;
  threeAdapter().materialHooks.install(cloned, {
    cacheKey: () => `${prevKey ? prevKey.call(cloned) : ''}${tag}`,
    compile: (shader, r) => {
      if (prevCompile) prevCompile.call(cloned, shader, r);
      if (isLeafBlock) {
        if (!ud.ashfoxArray)
          patchLeafBlockCompile(shader, sunRef, environment, sssCfg, leafArr, leafSssBody);
        if (windSway) {
          patchFloraSway(shader, true, timeUniform, amplitude, freq);
        }
        return;
      }
      const flora = threeAdapter().shaders.flora;
      if (!isScatter && typeof shader.fragmentShader === 'string') {
        flora.patchMap(shader);
        Object.assign(shader.uniforms, {
          uSunDir: sunRef,
          uFloraSunColor: environment?.sunColor ?? { value: new THREE.Color(1, 1, 1) },
          ...buildLeafTransmissionUniforms(sssCfg),
          uFloraSssStrength: {
            value: sssCfg?.strength ?? 0,
          },
          uFloraSssPower: { value: sssCfg?.power ?? 0 },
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
        patchFloraSway(shader, false, timeUniform, amplitude, freq, '');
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
    const depth = getFloraDepthMaterial(m, timeUniform, environment);
    if (depth) return depth;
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
    let exclude = mats.some((m) => m?.userData.ashfoxRole === 'flora_ground');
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

export function matNonTexKey(mat: THREE.Material, isLod12: boolean): string {
  const ud = mat.userData as RegionalMaterialExtras & {
    ashfoxTerrainArray?: unknown;
    ashfoxScatterGrid?: unknown;
    ashfoxPatches?: unknown;
    pomDepthM?: number;
    __ashfoxLeafArrKey?: string;
    __ashfoxScatterArrKey?: string;
  };
  const progKey = threeAdapter().materialHooks.read(mat).cacheKey;
  return JSON.stringify([
    mat.type,
    isLod12,
    matScalarSignature(mat),
    progKey?.call(mat),
    atlasMaterialKey(mat),
    ud.ashfoxRole,
    ud.ashfoxArray,
    ud.ashfoxPane,
    ud.ashfoxBackingRoom,
    ud.ashfoxEmissionOnly,
    ud.ashfoxWater,
    ud.ashfoxTerrainArray,
    ud.ashfoxScatterGrid,
    ud.ashfoxFlora,
    ud.ashfoxSss,
    ud.ashfoxPatches,
    ud.pomDepthM,
    ud.__ashfoxLeafArrKey,
    ud.__ashfoxScatterArrKey,
  ]);
}
