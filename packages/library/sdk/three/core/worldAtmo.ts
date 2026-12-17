import * as THREE from 'three';
import { WORLD_ATMO_TUNING, type AtmoTuningSpec } from '../../spec/atmo';
import { LOOK_QUALITY_TIERS, type LookQualitySpec, type LookQualityTier } from '../../spec/look';

const linearTint = (channel: number): number => {
  const v = channel / 255.0;
  return v <= 0.04045 ? v / 12.92 : Math.pow((v + 0.055) / 1.055, 2.4);
};
const gradeTint = (
  rgb: { readonly r: number; readonly g: number; readonly b: number },
  result: { r: number; g: number; b: number },
): void => {
  const r = linearTint(rgb.r);
  const g = linearTint(rgb.g);
  const b = linearTint(rgb.b);
  const weight = 0.35 / Math.max(0.2126 * r + 0.7152 * g + 0.0722 * b, 0.001);
  result.r = 0.65 + r * weight;
  result.g = 0.65 + g * weight;
  result.b = 0.65 + b * weight;
};
import { WORLD_WATER_TUNING, type WaterTuningSpec } from '../../spec/water';
import {
  DEFAULT_WETNESS_STATE,
  WETNESS_DYNAMICS,
  WETNESS_TUNING,
  WetnessController,
  type AshfoxWetnessState,
  type WetnessTuningSpec,
} from '../../spec/wetness';
import {
  WORLD_LIGHT_ST_ATTRIBUTE,
  WORLD_SKY_EDGE_ATTRIBUTE,
  type WorldAtmosphereWire,
} from '../../spec/worldManifest';
import { threeAdapter, type ThreeCsm, type ThreeSkyEnvironmentBaker } from './adapter';
import { getWorldLighting } from './worldLights';
import { WorldCascades } from './worldCascades';
import { WorldFrameClock } from './worldFrame';
import {
  computeCsmSplits,
  computeStageEmissiveGain,
  computeWorldFogDensity,
  computeWorldSunParams,
  evalPhysicalSkyHorizonBasis,
  resolveWorldAtmoStage,
  type ComputedWorldSunParams,
  type ResolvedWorldAtmoStage,
} from './worldAtmoMath';
import type {
  AshfoxWetnessUniforms,
  AshfoxWorldAtmosphere,
  AshfoxWorldCameraSpawn,
  AshfoxWorldStateMeta,
  AshfoxWorldTimeStage,
} from './worldTypes';
import { syncWorldFloraSunDir } from './worldFlora';
import type { AshfoxWaterElevationGrid } from './worldWaterMath';
import { installVariantHooks } from './atlasPom';
import { bindWorldRootPom } from './worldWaterPom';
import { findEntityWetExposureOwner, type AshfoxEntityWetExposureRef } from './worldWetExposure';
import { splitAerialMaterialState, type AshfoxAerialMaterialState } from './helpers';

const SKY_ZENITH_SCALE = 0.94;
const SKY_GROUND_SCALE = 0.55;
const CSM_LIGHT_FAR = 900;
const CSM_LIGHT_MARGIN = 120;
const CSM_SHADOW_BIAS = -0.00035;
const CSM_SHADOW_NORMAL_BIAS = 0.045;
const CSM_SHADOW_RADIUS = 2.0;
const SUN_DAY_BASE = 2.97;
const SCENE_ENV_BASE = 0.68;
const ENV_MAP_TERRAIN = 0.55;
const ENV_MAP_DEFAULT = 0.78;
const LIGHT_BAKE_ATTR = WORLD_LIGHT_ST_ATTRIBUTE.toLowerCase();
const SKY_EDGE_ATTR = WORLD_SKY_EDGE_ATTRIBUTE.toLowerCase();

const SHADOW_CAST_ROLES = new Set([
  'structure_shell',
  'scatter_solid',
  'terrain_lod0',
  'terrain_lod1',
]);
const NO_SHADOW_ROLES = new Set(['water', 'flora_ground', 'horizon', 'sky', 'vfx', 'canopy_mist']);
const NO_SHADOW_MATERIALS = new Set([
  'world_water',
  'world_water_cascade',
  'world_flora_mask',
  'world_sky',
  'world_canopy',
  'world_horizon',
]);
export interface AshfoxAtmoOptions {
  readonly tuning?: AtmoTuningSpec;
  readonly waterTuning?: WaterTuningSpec;
  readonly wetnessTuning?: WetnessTuningSpec;
  readonly wetnessController?: WetnessController;
  readonly quality?: LookQualityTier;
}

export interface AshfoxAerialUniforms {
  readonly uAerialHorizonBase: { value: THREE.Vector3 };
  readonly uAerialHorizonRayleigh: { value: THREE.Vector3 };
  readonly uAerialHorizonMie: { value: THREE.Vector3 };
  readonly uAerialUpperRayleigh: { value: THREE.Vector3 };
  readonly uAerialSunDir: { value: THREE.Vector3 };
  readonly uAerialFogDensity: { value: number };
  readonly uAerialHeightFalloff: { value: number };
  readonly uAerialRefY: { value: number };
  readonly uAerialMistAltitude: { value: number };
  readonly uAerialMistDensity: { value: number };
  readonly uCameraSubterraneanFactor: { value: number };
  readonly uAshfoxUnderwater: { value: number };
  readonly uAshfoxUnderwaterDensity: { value: number };
  readonly uAshfoxUnderwaterTint: { value: THREE.Vector3 };
}

interface AshfoxLightBakeUniforms {
  readonly uAshfoxBlockLightColor: { value: THREE.Color };
  readonly uAshfoxBlockLightGain: { value: number };
  readonly uAshfoxStageLightScale: { value: number };
}

/** Resolves urban/rural aerial fog density scaling for a time stage. */
export function resolveAerialPerspectiveProfile(
  _tuning: AtmoTuningSpec,
  stage: string,
  profile?: boolean,
): { readonly fogDensityScale: number } {
  return { fogDensityScale: !profile ? 1 : stage === 'night' ? 1.18 : 1.08 };
}

function syncAerialHorizonBasis(
  a: AshfoxAerialUniforms,
  sunY: number,
  sun: THREE.Color,
  zen: THREE.Color,
  hor: THREE.Color,
  mie: number,
  alp: number,
): void {
  const rgb = (c: THREE.Color): readonly [number, number, number] => [c.r, c.g, c.b];
  const b = evalPhysicalSkyHorizonBasis(sunY, rgb(sun), rgb(zen), rgb(hor), mie, alp);
  a.uAerialHorizonBase.value.set(...b[0]);
  a.uAerialHorizonRayleigh.value.set(...b[1]);
  a.uAerialHorizonMie.value.set(...b[2]);
  a.uAerialUpperRayleigh.value.set(...b[3]);
}

export function createAerialUniforms(t: AtmoTuningSpec): AshfoxAerialUniforms {
  const sunDir = new THREE.Vector3(0.45, 0.78, -0.42).normalize();
  const v3 = () => ({ value: new THREE.Vector3() });
  const a: AshfoxAerialUniforms = {
    uAerialHorizonBase: v3(),
    uAerialHorizonRayleigh: v3(),
    uAerialHorizonMie: v3(),
    uAerialUpperRayleigh: v3(),
    uAerialSunDir: { value: sunDir },
    uAerialFogDensity: { value: t.fallbackFogDensity },
    uAerialHeightFalloff: { value: t.defaultFogHeightFalloff },
    uAerialRefY: { value: 0 },
    uAerialMistAltitude: { value: 0 },
    uAerialMistDensity: { value: 0 },
    uCameraSubterraneanFactor: { value: 0 },
    uAshfoxUnderwater: { value: 0 },
    uAshfoxUnderwaterDensity: { value: 0 },
    uAshfoxUnderwaterTint: {
      value: new THREE.Vector3(...WORLD_WATER_TUNING.underwaterTint),
    },
  };
  const [s, z, h] = [
    new THREE.Color(1, 0.96, 0.88),
    new THREE.Color(t.fallbackSkyColor),
    new THREE.Color(t.fallbackHorizonColor),
  ];
  syncAerialHorizonBasis(a, sunDir.y, s, z, h, t.defaultMieHalo, t.defaultAlpenglow);
  return a;
}

function createShoreTexture(data: Uint8Array, width: number, height: number): THREE.DataTexture {
  const tex = new THREE.DataTexture(data, width, height, THREE.RGBAFormat, THREE.UnsignedByteType);
  tex.minFilter = tex.magFilter = THREE.NearestFilter;
  tex.wrapS = tex.wrapT = THREE.ClampToEdgeWrapping;
  tex.generateMipmaps = false;
  tex.needsUpdate = true;
  return tex;
}

const SHORE_NEIGHBORS: readonly (readonly [number, number, number])[] = [
  [-1, 0, 1],
  [1, 0, 1],
  [0, -1, 1],
  [0, 1, 1],
  [-1, -1, 0.72],
  [1, -1, 0.72],
  [-1, 1, 0.72],
  [1, 1, 0.72],
];

function packShoreGridTexture(
  grid: AshfoxWaterElevationGrid | null,
  existing: THREE.DataTexture | null,
) {
  if (!grid || grid.cols <= 0 || grid.rows <= 0) return null;
  let [minH, maxH] = [Infinity, -Infinity];
  const total = grid.cols * grid.rows;
  for (let i = 0; i < total; i += 1) {
    const wy = grid.wetMask[i] === 1 ? grid.maxWaterY[i]! : NaN;
    if (Number.isFinite(wy)) {
      if (wy < minH) minH = wy;
      if (wy > maxH) maxH = wy;
    }
  }
  if (!Number.isFinite(minH)) return null;
  minH -= 1;
  const spanH = Math.max(1, maxH + 1 - minH);
  const reusable =
    existing &&
    existing.image.width === grid.cols &&
    existing.image.height === grid.rows &&
    existing.image.data instanceof Uint8Array &&
    existing.image.data.length === total * 4;
  const data = reusable ? (existing.image.data as Uint8Array) : new Uint8Array(total * 4);
  let dirty = !reusable;
  for (let gz = 0; gz < grid.rows; gz += 1) {
    for (let gx = 0; gx < grid.cols; gx += 1) {
      const idx = gz * grid.cols + gx;
      let [wy, prox] = [-Infinity, 0];
      if (grid.wetMask[idx] === 1 && Number.isFinite(grid.maxWaterY[idx])) {
        [wy, prox] = [grid.maxWaterY[idx]!, 1];
      } else {
        for (const [dx, dz, w] of SHORE_NEIGHBORS) {
          const [nx, nz] = [gx + dx, gz + dz];
          if (nx < 0 || nx >= grid.cols || nz < 0 || nz >= grid.rows) continue;
          const nIdx = nz * grid.cols + nx;
          const nw = grid.wetMask[nIdx] === 1 ? grid.maxWaterY[nIdx]! : NaN;
          if (Number.isFinite(nw) && (w > prox || (w === prox && nw > wy))) [prox, wy] = [w, nw];
        }
      }
      const o = idx * 4;
      const valid = prox > 0 && Number.isFinite(wy);
      const q = valid ? Math.round(Math.min(1, Math.max(0, (wy - minH) / spanH)) * 65535) : 0;
      const [r, g, b] = [(q >> 8) & 0xff, q & 0xff, valid ? Math.round(prox * 255) : 0];
      if (data[o] !== r || data[o + 1] !== g || data[o + 2] !== b || data[o + 3] !== 255) {
        [data[o], data[o + 1], data[o + 2], data[o + 3]] = [r, g, b, 255];
        dirty = true;
      }
    }
  }
  const texture = reusable ? existing : createShoreTexture(data, grid.cols, grid.rows);
  if (reusable && dirty) texture.needsUpdate = true;
  return {
    texture,
    minH,
    spanH,
    minX: grid.minX,
    minZ: grid.minZ,
    invSpanX: 1 / Math.max(1e-4, grid.cols * grid.cellSize),
    invSpanZ: 1 / Math.max(1e-4, grid.rows * grid.cellSize),
  };
}

function createWetnessUniforms(
  w: WetnessTuningSpec,
  emptyShoreTex: THREE.DataTexture,
): AshfoxWetnessUniforms {
  return {
    uAshfoxSnowIntensity: { value: 0 },
    uAshfoxRainIntensity: { value: 0 },
    uAshfoxSurfaceWetness: { value: 0 },
    uAshfoxPuddleCoverage: { value: 0 },
    uAshfoxRippleTime: { value: 0 },
    uAshfoxShoreMap: { value: emptyShoreTex },
    uAshfoxShoreBounds: { value: new THREE.Vector4(0, 0, 0, 0) },
    uAshfoxShoreRange: { value: new THREE.Vector4(0, 1, 0, 0) },
    uAshfoxWetTuning: {
      value: new THREE.Vector4(
        w.porosityDarkening,
        w.roughnessDrop,
        w.minWetRoughness,
        w.normalFlatten,
      ),
    },
    uAshfoxWetRipple: {
      value: new THREE.Vector4(
        w.rippleFrequency,
        w.rippleSpeed,
        w.verticalSheenGain,
        w.skyExposureDryCutoff,
      ),
    },
  };
}

function syncWetnessUniforms(wu: AshfoxWetnessUniforms, ctrl: WetnessController): void {
  const st = ctrl.getState();
  wu.uAshfoxSnowIntensity.value = ctrl.getSnowIntensity();
  wu.uAshfoxRainIntensity.value = st.rainIntensity;
  wu.uAshfoxSurfaceWetness.value = st.surfaceWetness;
  wu.uAshfoxPuddleCoverage.value = st.puddleCoverage;
  wu.uAshfoxRippleTime.value = ctrl.getRippleTime();
}

type WetExposureMode = 'none' | 'attr' | 'scatter' | 'inst' | 'dyn';

function materialWetMode(std: THREE.MeshStandardMaterial): WetExposureMode {
  if (std.defines?.ASHFOX_HAS_SKY_EXPOSURE) return 'attr';
  if (std.defines?.ASHFOX_SCATTER_SKY_EXPOSURE) return 'scatter';
  if (std.defines?.ASHFOX_HAS_INST_WET_EXPOSURE) return 'inst';
  if (std.defines?.ASHFOX_DYNAMIC_WET_EXPOSURE) return 'dyn';
  return 'none';
}

function readMeshEntityExposureRef(mesh: THREE.Mesh): AshfoxEntityWetExposureRef | undefined {
  return (
    mesh.userData as { __ashfoxEntityWetExposureRef?: AshfoxEntityWetExposureRef } | undefined
  )?.__ashfoxEntityWetExposureRef;
}

function meshWetMode(mesh: THREE.Mesh, std: THREE.MeshStandardMaterial): WetExposureMode {
  if (mesh.geometry?.getAttribute('aAshfoxWetExposure')) return 'inst';
  if (readMeshEntityExposureRef(mesh)) return 'dyn';
  if (mesh.geometry?.getAttribute(SKY_EDGE_ATTR)) return 'attr';
  if (
    (std.name === 'world_scatter' || std.name === 'world_scatter_emissive') &&
    mesh.geometry?.getAttribute('uv1')
  ) {
    return 'scatter';
  }
  return 'none';
}

function applySkyDefines(
  defines: Record<string, unknown>,
  hasSky: boolean,
  hasBake: boolean,
  wetMode: WetExposureMode,
): void {
  if (hasSky) defines.ASHFOX_HAS_SKY_ACCESS = 1;
  else delete defines.ASHFOX_HAS_SKY_ACCESS;
  if (hasBake) defines.ASHFOX_HAS_LIGHT_BAKE = 1;
  else delete defines.ASHFOX_HAS_LIGHT_BAKE;
  delete defines.ASHFOX_HAS_SKY_EXPOSURE;
  delete defines.ASHFOX_SCATTER_SKY_EXPOSURE;
  delete defines.ASHFOX_HAS_INST_WET_EXPOSURE;
  delete defines.ASHFOX_DYNAMIC_WET_EXPOSURE;
  if (wetMode === 'attr') defines.ASHFOX_HAS_SKY_EXPOSURE = 1;
  else if (wetMode === 'scatter') defines.ASHFOX_SCATTER_SKY_EXPOSURE = 1;
  else if (wetMode === 'inst') defines.ASHFOX_HAS_INST_WET_EXPOSURE = 1;
  else if (wetMode === 'dyn') defines.ASHFOX_DYNAMIC_WET_EXPOSURE = 1;
}

function createLightBakeUniforms(): AshfoxLightBakeUniforms {
  return {
    uAshfoxBlockLightColor: { value: new THREE.Color('#ffc27a') },
    uAshfoxBlockLightGain: { value: 0 },
    uAshfoxStageLightScale: { value: 1 },
  };
}
function injectAerialShader(
  shader: THREE.WebGLProgramParametersWithUniforms,
  au: AshfoxAerialUniforms,
  wu: AshfoxWetnessUniforms,
  entityExposureRef?: AshfoxEntityWetExposureRef,
): void {
  Object.assign(shader.uniforms, au, wu);
  if (entityExposureRef) shader.uniforms.uAshfoxEntitySkyExposure = entityExposureRef;
  const aerial = threeAdapter().shaders.aerial;
  shader.vertexShader = shader.vertexShader
    .replace('#include <common>', `#include <common>\n${aerial.vertPars}`)
    .replace('#include <worldpos_vertex>', aerial.vertBody);
  shader.fragmentShader = shader.fragmentShader
    .replace('#include <common>', `#include <common>\n${aerial.fragPars}`)
    .replace(
      '#include <lights_fragment_begin>',
      `${aerial.wetnessBody}\n#include <lights_fragment_begin>`,
    )
    .replace('#include <aomap_fragment>', aerial.lightsBody)
    // Physical sky radiance is linear HDR. Composite before the common tone map
    // and output encoding, rather than treating it as already encoded fog color.
    .replace('#include <opaque_fragment>', `#include <opaque_fragment>\n${aerial.fragBody}`)
    .replace('#include <fog_fragment>', '');
}

function injectShadowAndBakeShader(
  shader: THREE.WebGLProgramParametersWithUniforms,
  bake: AshfoxLightBakeUniforms,
  usePcss: boolean,
  hasBake: boolean,
): void {
  const sb = threeAdapter().shaders.shadowBake;
  if (usePcss) {
    shader.fragmentShader = shader.fragmentShader.replace(
      '#include <shadowmap_pars_fragment>',
      `#include <shadowmap_pars_fragment>\n${sb.pcssPars}`,
    );
  }
  if (!hasBake) return;
  Object.assign(shader.uniforms, bake);
  shader.vertexShader = shader.vertexShader
    .replace('#include <common>', `#include <common>\n${sb.bakeVertPars}`)
    .replace('#include <worldpos_vertex>', `#include <worldpos_vertex>\n${sb.bakeVertBody}`);
  const bakeHeader = threeAdapter().shaders.lightBakeHeader();
  // Single fragment anchor next to #362 / CSM's `lights_fragment_begin` anchor.
  shader.fragmentShader = shader.fragmentShader
    .replace('#include <common>', `#include <common>\n${bakeHeader}${sb.bakeFragPars}`)
    .replace(
      '#include <lights_fragment_begin>',
      `\n${sb.bakeFragBody}\n#include <lights_fragment_begin>`,
    );
}

interface AerialMaterialState extends AshfoxAerialMaterialState {
  __ashfoxCsm?: ThreeCsm | null;
  __ashfoxEntityWetExposureRef?: AshfoxEntityWetExposureRef;
}

interface WetVariantStore {
  readonly assignedSig: Map<THREE.Material, string>;
  readonly variantClones: Map<THREE.Material, Map<string, THREE.Material>>;
  readonly variantSource: Map<
    THREE.Material,
    { readonly source: THREE.Material; readonly sig: string }
  >;
  readonly ownedVariants: Set<THREE.Material>;
  readonly variantOwners: Map<THREE.Material, Set<THREE.Object3D>>;
  readonly rootVariants: Map<THREE.Object3D, Set<THREE.Material>>;
  readonly rootMeshes: Map<THREE.Object3D, Set<THREE.Mesh>>;
  readonly sourceListeners: Map<THREE.Material, () => void>;
}

function createWetVariantStore(): WetVariantStore {
  return {
    assignedSig: new Map(),
    variantClones: new Map(),
    variantSource: new Map(),
    ownedVariants: new Set(),
    variantOwners: new Map(),
    rootVariants: new Map(),
    rootMeshes: new Map(),
    sourceListeners: new Map(),
  };
}

function trackVariantMesh(
  store: WetVariantStore,
  ownerRoot: THREE.Object3D,
  mesh: THREE.Mesh,
): void {
  let meshes = store.rootMeshes.get(ownerRoot);
  if (!meshes) {
    meshes = new Set<THREE.Mesh>();
    store.rootMeshes.set(ownerRoot, meshes);
  }
  meshes.add(mesh);
}

function restoreMeshVariants(store: WetVariantStore, mesh: THREE.Mesh): void {
  const raw = Array.isArray(mesh.material) ? mesh.material : [mesh.material];
  let changed = false;
  const restored = raw.map((mat) => {
    const src = store.variantSource.get(mat)?.source;
    if (!src) return mat;
    changed = true;
    return src;
  });
  if (changed) mesh.material = Array.isArray(mesh.material) ? restored : restored[0]!;
}

function syncVariantEmissive(store: WetVariantStore): void {
  for (const [mat, info] of store.variantSource) {
    const src = info.source as THREE.MeshStandardMaterial;
    const dst = mat as THREE.MeshStandardMaterial;
    if (!src.isMeshStandardMaterial || !dst.isMeshStandardMaterial) continue;
    dst.emissive.copy(src.emissive);
    dst.emissiveIntensity = src.emissiveIntensity;
  }
}

function trackVariantOwner(
  store: WetVariantStore,
  ownerRoot: THREE.Object3D,
  variant: THREE.Material,
): void {
  let owners = store.variantOwners.get(variant);
  if (!owners) {
    owners = new Set<THREE.Object3D>();
    store.variantOwners.set(variant, owners);
  }
  owners.add(ownerRoot);
  let owned = store.rootVariants.get(ownerRoot);
  if (!owned) {
    owned = new Set<THREE.Material>();
    store.rootVariants.set(ownerRoot, owned);
  }
  owned.add(variant);
}

function watchSourceDispose(store: WetVariantStore, source: THREE.Material): void {
  if (store.sourceListeners.has(source)) return;
  const onDispose = (): void => {
    store.assignedSig.delete(source);
    store.variantClones.delete(source);
    store.sourceListeners.delete(source);
  };
  source.addEventListener('dispose', onDispose);
  store.sourceListeners.set(source, onDispose);
}

function releaseVariantRoot(store: WetVariantStore, ownerRoot: THREE.Object3D): void {
  const meshes = store.rootMeshes.get(ownerRoot);
  if (meshes) {
    store.rootMeshes.delete(ownerRoot);
    for (const mesh of meshes) restoreMeshVariants(store, mesh);
  }
  const used = store.rootVariants.get(ownerRoot);
  if (!used) return;
  store.rootVariants.delete(ownerRoot);
  for (const mat of used) {
    const owners = store.variantOwners.get(mat);
    owners?.delete(ownerRoot);
    if (owners && owners.size > 0) continue;
    store.variantOwners.delete(mat);
    store.ownedVariants.delete(mat);
    store.assignedSig.delete(mat);
    const srcInfo = store.variantSource.get(mat);
    if (srcInfo) {
      store.variantSource.delete(mat);
      const bySig = store.variantClones.get(srcInfo.source);
      if (bySig && bySig.get(srcInfo.sig) === mat) {
        bySig.delete(srcInfo.sig);
        if (bySig.size === 0) store.variantClones.delete(srcInfo.source);
      }
    }
    mat.dispose();
  }
}

function disposeAllOwnedVariants(store: WetVariantStore): void {
  for (const meshes of store.rootMeshes.values()) {
    for (const mesh of meshes) restoreMeshVariants(store, mesh);
  }
  store.rootMeshes.clear();
  for (const [source, listener] of store.sourceListeners) {
    source.removeEventListener('dispose', listener);
  }
  store.sourceListeners.clear();
  for (const mat of [...store.ownedVariants]) mat.dispose();
  store.ownedVariants.clear();
  store.assignedSig.clear();
  store.variantClones.clear();
  store.variantSource.clear();
  store.variantOwners.clear();
  store.rootVariants.clear();
}

// CSM.setupMaterial() keeps a strong map entry (material + compiled uniforms) until the CSM
// itself is disposed; drop it when the material goes away so disposed crowds never accumulate.
function releaseAerialCsm(event: { target: THREE.Material }): void {
  const mat = event.target;
  (mat.userData as AerialMaterialState).__ashfoxCsm?.shaders.delete(mat);
}

function syncPcssDefine(std: THREE.MeshStandardMaterial, usePcss: boolean): void {
  if (usePcss) {
    std.defines = { ...std.defines, ASHFOX_CSM_PCSS: 1 };
    return;
  }
  if (std.defines && 'ASHFOX_CSM_PCSS' in std.defines) delete std.defines.ASHFOX_CSM_PCSS;
}

function bindAerialWorldMaterial(
  mat: THREE.Material,
  csm: ThreeCsm | null,
  au: AshfoxAerialUniforms,
  wu: AshfoxWetnessUniforms,
  bake: AshfoxLightBakeUniforms,
  usePcss: boolean,
): void {
  const std = mat as THREE.MeshStandardMaterial;
  if (
    !std ||
    !std.isMeshStandardMaterial ||
    std.name === 'world_water' ||
    std.name === 'world_water_cascade'
  )
    return;
  const ud = std.userData as AerialMaterialState;
  if (!ud.__ashfoxBaseCompile) {
    const authored = threeAdapter().materialHooks.read(std);
    ud.__ashfoxBaseCompile = authored.compile;
    ud.__ashfoxBaseKey = authored.cacheKey;
  }
  const scatter = std.userData.ashfoxScatterGrid;
  const hasBake = Boolean(std.defines?.ASHFOX_HAS_LIGHT_BAKE);
  const sig = `${usePcss ? 'pcss' : 'pcf'}|${hasBake ? 'bake' : 'nobake'}`;
  if (
    ud.__ashfoxAerialBound &&
    ud.__ashfoxCsm === csm &&
    ud.__ashfoxAerialSig === sig &&
    (!csm || csm.shaders.has(std))
  )
    return;
  if (ud.__ashfoxCsm !== csm) ud.__ashfoxCsm?.shaders.delete(std);
  const baseCompile = ud.__ashfoxBaseCompile;
  const baseKey = ud.__ashfoxBaseKey;
  const entityRef = ud.__ashfoxEntityWetExposureRef;
  if (csm) {
    csm.setupMaterial(std);
    std.addEventListener('dispose', releaseAerialCsm);
  }
  syncPcssDefine(std, usePcss);
  const hooks = threeAdapter().materialHooks;
  const csmCompile = csm ? hooks.read(std).compile : undefined;
  hooks.install(std, {
    cacheKey: () => {
      const base = baseKey ? baseKey.call(std) : '';
      const pcss = std.defines?.ASHFOX_CSM_PCSS ? '|pcss' : '';
      const sky = std.defines?.ASHFOX_HAS_SKY_ACCESS ? 'sky' : 'nosky';
      const lb = std.defines?.ASHFOX_HAS_LIGHT_BAKE ? '|lightbake' : '';
      return `${base}|wet:${materialWetMode(std)}|${csm ? 'csm' : ''}${pcss}|${sky}${lb}|aerial${scatter ? JSON.stringify(scatter) : ''}`;
    },
    compile: (shader, r) => {
      if (baseCompile && baseCompile !== csmCompile) baseCompile.call(std, shader, r);
      if (csmCompile) csmCompile.call(std, shader, r);
      if (scatter) threeAdapter().shaders.patchScatterGrid(shader, scatter);
      injectAerialShader(shader, au, wu, entityRef);
      injectShadowAndBakeShader(shader, bake, usePcss, Boolean(std.defines?.ASHFOX_HAS_LIGHT_BAKE));
    },
  });
  ud.__ashfoxAerialBound = true;
  ud.__ashfoxAerialSig = sig;
  ud.__ashfoxCsm = csm;
  std.needsUpdate = true;
}

function cloneSkyAccessMaterial(
  source: THREE.MeshStandardMaterial,
  hasSky: boolean,
  hasBake: boolean,
  wetMode: WetExposureMode,
  entityRef?: AshfoxEntityWetExposureRef,
) {
  const original = source.userData;
  const { state, baseData } = splitAerialMaterialState(original);
  // Three serializes userData when cloning; never serialize the live CSM or its shaders.
  source.userData = baseData;
  let clone: THREE.MeshStandardMaterial;
  try {
    clone = source.clone();
  } finally {
    source.userData = original;
  }
  clone.userData = entityRef ? { ...baseData, __ashfoxEntityWetExposureRef: entityRef } : baseData;
  const hooks = threeAdapter().materialHooks;
  const authored = hooks.read(source);
  installVariantHooks(source, clone, {
    compile: state.__ashfoxBaseCompile ?? authored.compile,
    cacheKey: state.__ashfoxBaseKey ?? authored.cacheKey,
  });
  clone.defines = { ...source.defines };
  applySkyDefines(clone.defines, hasSky, hasBake, wetMode);
  return clone;
}

function resolveWorldMaterialVariants(
  mesh: THREE.Mesh,
  ownerRoot: THREE.Object3D,
  store: WetVariantStore,
): THREE.Material[] {
  const hasSky = Boolean(mesh.geometry?.getAttribute(SKY_EDGE_ATTR));
  const hasBake = Boolean(mesh.geometry?.getAttribute(LIGHT_BAKE_ATTR));
  const entityRef = readMeshEntityExposureRef(mesh);
  const raw = Array.isArray(mesh.material) ? mesh.material : [mesh.material];
  let replaced = false;
  const out = raw.map((m) => {
    const std = m as THREE.MeshStandardMaterial;
    if (!m || !std.isMeshStandardMaterial) return m;
    const wetMode = meshWetMode(mesh, std);
    const sig = `${hasSky ? 1 : 0}|${hasBake ? 1 : 0}|${wetMode}`;
    if (wetMode === 'dyn' && entityRef) {
      const matUd = std.userData as AerialMaterialState;
      if (
        store.ownedVariants.has(m) &&
        matUd.__ashfoxEntityWetExposureRef === entityRef &&
        store.assignedSig.get(m) === sig
      ) {
        trackVariantOwner(store, ownerRoot, m);
        trackVariantMesh(store, ownerRoot, mesh);
        return m;
      }
      const source = (store.variantSource.get(m)?.source ?? m) as THREE.MeshStandardMaterial;
      const clone = cloneSkyAccessMaterial(source, hasSky, hasBake, 'dyn', entityRef);
      store.variantSource.set(clone, { source, sig });
      store.ownedVariants.add(clone);
      store.assignedSig.set(clone, sig);
      trackVariantOwner(store, ownerRoot, clone);
      trackVariantMesh(store, ownerRoot, mesh);
      replaced = true;
      return clone;
    }
    const existingSig = store.assignedSig.get(m);
    if (existingSig === sig) {
      if (store.ownedVariants.has(m)) {
        trackVariantOwner(store, ownerRoot, m);
        trackVariantMesh(store, ownerRoot, mesh);
      }
      return m;
    }
    const source = (store.variantSource.get(m)?.source ?? m) as THREE.MeshStandardMaterial;
    if (
      source === m &&
      !existingSig &&
      !(std.userData as AerialMaterialState).__ashfoxAerialBound
    ) {
      std.defines = { ...std.defines };
      applySkyDefines(std.defines, hasSky, hasBake, wetMode);
      store.assignedSig.set(m, sig);
      watchSourceDispose(store, m);
      return m;
    }
    watchSourceDispose(store, source);
    let bySig = store.variantClones.get(source);
    if (!bySig) {
      bySig = new Map<string, THREE.Material>();
      store.variantClones.set(source, bySig);
    }
    let clone = bySig.get(sig);
    if (!clone) {
      clone = cloneSkyAccessMaterial(source, hasSky, hasBake, wetMode);
      bySig.set(sig, clone);
      store.variantSource.set(clone, { source, sig });
      store.ownedVariants.add(clone);
      store.assignedSig.set(clone, sig);
    }
    trackVariantOwner(store, ownerRoot, clone);
    trackVariantMesh(store, ownerRoot, mesh);
    replaced = true;
    return clone;
  });
  if (replaced) mesh.material = Array.isArray(mesh.material) ? out : out[0]!;
  return out;
}

function isShadowExcludedMaterial(m: THREE.Material | undefined): boolean {
  if (!m) return false;
  return (
    m.blending === THREE.AdditiveBlending ||
    (m.transparent && (m.opacity < 0.95 || m.depthWrite === false)) ||
    NO_SHADOW_MATERIALS.has(m.name)
  );
}

function readShadowAncestry(mesh: THREE.Mesh): {
  readonly blocked: boolean;
  readonly castFlag: boolean | undefined;
  readonly role: string | undefined;
  readonly tier: number | undefined;
} {
  let castFlag: boolean | undefined;
  let role: string | undefined;
  let tier: number | undefined;
  for (let cur: THREE.Object3D | null = mesh; cur; cur = cur.parent) {
    const ud = cur.userData as {
      __ashfoxNoCastShadow?: boolean;
      ashfoxCastShadow?: unknown;
      ashfoxRole?: unknown;
      ashfoxTier?: unknown;
    };
    if (ud.__ashfoxNoCastShadow) return { blocked: true, castFlag, role, tier };
    if (castFlag === undefined && typeof ud.ashfoxCastShadow === 'boolean') {
      castFlag = ud.ashfoxCastShadow;
    }
    if (role === undefined && typeof ud.ashfoxRole === 'string') role = ud.ashfoxRole;
    if (tier === undefined && typeof ud.ashfoxTier === 'number') tier = ud.ashfoxTier;
  }
  return { blocked: false, castFlag, role, tier };
}

function resolveMeshCastShadow(mesh: THREE.Mesh, mats: readonly THREE.Material[]): boolean {
  if (mats.some(isShadowExcludedMaterial)) return false;
  const { blocked, castFlag, role, tier } = readShadowAncestry(mesh);
  if (blocked) return false;
  if (typeof castFlag === 'boolean') return castFlag;
  if (role !== undefined) {
    if (NO_SHADOW_ROLES.has(role)) return false;
    if (role === 'terrain' || role === 'leaf_shell') return tier !== 2;
    return SHADOW_CAST_ROLES.has(role) && tier !== 2;
  }
  return tier !== 2;
}

/** Independent stills use the same shadow bounds as a newly constructed CSM. */
function setStillCamera(csm: ThreeCsm, camera: THREE.Camera, lastProjection: THREE.Matrix4): void {
  const projectionChanged = !lastProjection.equals(camera.projectionMatrix);
  csm.camera = camera;
  if (!projectionChanged) return;
  // Three's CSM constructs its frusta before fade is enabled. Match that initial capture
  // footprint while updating the already-bound shaders with the new projection uniforms.
  const fade = csm.fade;
  csm.fade = false;
  csm.updateFrustums();
  const bounds = csm.lights.map(({ shadow: { camera: c } }) => [c.left, c.right, c.top, c.bottom]);
  csm.fade = fade;
  csm.updateFrustums();
  csm.lights.forEach(({ shadow: { camera: c } }, i) => {
    [c.left, c.right, c.top, c.bottom] = bounds[i]!;
    c.updateProjectionMatrix();
  });
  lastProjection.copy(camera.projectionMatrix);
}

function createSkyMaterial(t: AtmoTuningSpec, cloudLayers: number): THREE.ShaderMaterial {
  return new THREE.ShaderMaterial({
    name: 'world_sky',
    side: THREE.BackSide,
    depthTest: true,
    depthWrite: false,
    depthFunc: THREE.LessEqualDepth,
    fog: false,
    uniforms: {
      uZenith: { value: new THREE.Color(t.fallbackSkyColor) },
      uHorizon: { value: new THREE.Color(t.fallbackHorizonColor) },
      uHaze: { value: new THREE.Color(t.fallbackFogColor) },
      uGround: { value: new THREE.Color(t.hemiGroundCoolHex) },
      uSunDir: { value: new THREE.Vector3(0, 1, 0) },
      uSunColor: { value: new THREE.Color('#fff5e4') },
      uTime: new WorldFrameClock(),
      uCloudCover: { value: t.defaultCloudCoverage },
      uCloudAltitude: { value: t.defaultCloudAltitude },
      uCloudLayers: { value: cloudLayers },
      uMieHalo: { value: t.defaultMieHalo },
      uAlpenglow: { value: t.defaultAlpenglow },
      uGradeCool: { value: new THREE.Vector3(1, 1, 1) },
      uGradeWarm: { value: new THREE.Vector3(1, 1, 1) },
      uRainHaze: { value: 0 },
      uAshfoxUnderwater: { value: 0 },
      uAshfoxUnderwaterTint: {
        value: new THREE.Vector3(...WORLD_WATER_TUNING.underwaterTint),
      },
    },
    vertexShader: threeAdapter().shaders.worldSkyVert,
    fragmentShader: threeAdapter().shaders.worldSkyFrag,
  });
}

interface WorldAtmoMeta {
  readonly size?: number;
  readonly seaLevel?: number;
  readonly atmosphere?: WorldAtmosphereWire;
  readonly cameraSpawn?: AshfoxWorldCameraSpawn;
  readonly worldState?: AshfoxWorldStateMeta;
}

function readWorldAtmoMeta(root: THREE.Object3D | null): WorldAtmoMeta | undefined {
  return (root?.userData as { worldMeta?: WorldAtmoMeta } | undefined)?.worldMeta;
}

export function createAshfoxWorldAtmosphere(
  scene: THREE.Scene,
  renderer?: THREE.WebGLRenderer,
  options?: AshfoxAtmoOptions,
): AshfoxWorldAtmosphere {
  const tuning = options?.tuning ?? WORLD_ATMO_TUNING;
  const tier: LookQualityTier = options?.quality ?? 'balanced';
  const qualitySpec: LookQualitySpec = LOOK_QUALITY_TIERS[tier];
  const cloudLayers = qualitySpec.cloudLayers;
  const skyMat = createSkyMaterial(tuning, cloudLayers);
  const sky = new THREE.Mesh(new THREE.SphereGeometry(tuning.skyRadius, 32, 16), skyMat);
  sky.name = 'ashfoxWorldSky';
  sky.frustumCulled = false;
  sky.renderOrder = 900;
  const hemi = new THREE.HemisphereLight('#bcd6f5', tuning.hemiGroundCoolHex, tuning.hemiDayBase);
  hemi.name = 'ashfoxWorldSkyFill';
  const group = new THREE.Group();
  group.name = 'ashfoxWorldAtmosphere';
  group.add(sky, hemi);
  group.visible = false;
  scene.add(group);

  const aerial = createAerialUniforms(tuning);
  skyMat.uniforms.uAshfoxUnderwater = aerial.uAshfoxUnderwater;
  skyMat.uniforms.uAshfoxUnderwaterTint = aerial.uAshfoxUnderwaterTint;
  const wetnessTuning = options?.wetnessTuning ?? WETNESS_TUNING;
  const wetness =
    options?.wetnessController ?? new WetnessController(DEFAULT_WETNESS_STATE, WETNESS_DYNAMICS);
  const emptyShoreTex = createShoreTexture(new Uint8Array([0, 0, 0, 255]), 1, 1);
  let ownedShoreTex: THREE.DataTexture | null = null;
  const wetnessUniforms = createWetnessUniforms(wetnessTuning, emptyShoreTex);
  syncWetnessUniforms(wetnessUniforms, wetness);
  const variantStore = createWetVariantStore();
  const lightBake = createLightBakeUniforms();
  const sunDir = new THREE.Vector3(0, 1, 0);
  const lightDir = new THREE.Vector3(0, 1, 0);
  const sunColor = new THREE.Color('#fff5e4');
  const skyIrradiance = new THREE.Color('#91b9e4');
  const waterSkyColor = new THREE.Color(tuning.fallbackSkyColor);
  const waterHorizonColor = new THREE.Color(tuning.fallbackHorizonColor);
  const gradeCool = new THREE.Vector3(1, 1, 1);
  const gradeWarm = new THREE.Vector3(1, 1, 1);
  const gradeHorizon = new THREE.Vector3(1, 1, 1);
  const gradeMie = new THREE.Vector3(1, 1, 1);
  const rainMist = new THREE.Vector3(1, 1, 1);
  const gradeTmp = { r: 1, g: 1, b: 1 };
  const skyBounceColor = new THREE.Color('#70a0ff');
  const groundBounceColor = new THREE.Color('#7a8a52');
  let stageDaylight = 1;
  const fillColor = new THREE.Color();
  const neutralFill = new THREE.Color(0xffffff);
  const nightSkyFill = new THREE.Color(tuning.nightSkyFillHex);
  const nightBounceFill = new THREE.Color(tuning.nightBounceFillHex);
  let csm: ThreeCsm | null = null;
  const csmProjection = new THREE.Matrix4();
  let sunLight: THREE.DirectionalLight | null = null;
  let attached = false;
  let enabled = false;
  let fog: THREE.FogExp2 | null = null;
  let envRT: THREE.WebGLRenderTarget | null = null;
  let envBaker: ThreeSkyEnvironmentBaker | null = null;
  let lastBakedKey: string | null = null;
  let pendingBake = false;
  let stateSaved = false;
  let savedEnv: THREE.Texture | null = null;
  let savedEnvIntensity = 1;
  let savedBg: THREE.Scene['background'] = null;
  let savedFog: THREE.Scene['fog'] = null;
  let savedExposure: number | null = null;
  const resolvedExposureEv = (): number | undefined => {
    const meta = readWorldAtmoMeta(worldRoot);
    return meta?.cameraSpawn?.camera?.exposure.targetEv ?? meta?.atmosphere?.exposureEv;
  };
  let worldRoot: THREE.Object3D | null = null;
  let worldSize = 0;
  const skyTime = skyMat.uniforms.uTime! as WorldFrameClock;
  let sunIntensity = SUN_DAY_BASE;
  let environmentIntensity = SCENE_ENV_BASE;
  const cascades = new WorldCascades();

  const bakeEnvironment = (force = false): void => {
    if (!renderer) return;
    // Capture the effective shader inputs and look bounce tints, not the stage label or weather fog.
    // Cloud animation is frozen at a deterministic time in every environment bake.
    const key = JSON.stringify([
      ...Object.entries(skyMat.uniforms)
        .filter(([name]) => name !== 'uTime' && name !== 'uRainHaze')
        .map(([name, { value }]) => [
          name,
          value instanceof THREE.Color || value instanceof THREE.Vector3 ? value.toArray() : value,
        ]),
      ['skyBounce', skyBounceColor.toArray()],
      ['groundBounce', groundBounceColor.toArray()],
    ]);
    if (!force && lastBakedKey === key && envRT) {
      pendingBake = false;
      return;
    }
    envRT?.dispose();
    envRT = null;
    const envScene = new THREE.Scene();
    const envSky = new THREE.Mesh(sky.geometry, skyMat);
    envSky.scale.setScalar(10 / tuning.skyRadius);
    envScene.add(envSky);
    const time = skyMat.uniforms.uTime!;
    const uZenith = skyMat.uniforms.uZenith!.value as THREE.Color;
    const uGround = skyMat.uniforms.uGround!.value as THREE.Color;
    const savedTime = time.value;
    const savedZenith = uZenith.clone();
    const savedGround = uGround.clone();
    try {
      time.value = 0;
      uZenith.lerp(skyBounceColor, 0.35);
      uGround.lerp(groundBounceColor, 0.45);
      envBaker ??= threeAdapter().materialHooks.createSkyEnvironmentBaker(renderer);
      envRT = envBaker.bake(envScene);
      lastBakedKey = key;
      pendingBake = false;
    } finally {
      time.value = savedTime;
      uZenith.copy(savedZenith);
      uGround.copy(savedGround);
    }
  };

  const prepareMeshes = (root: THREE.Object3D): void => {
    if (root === worldRoot && !('isMesh' in root)) {
      // Direct world children are the unloadable stream roots (or persistent world assets).
      for (const child of root.children) prepareMeshes(child);
      return;
    }
    bindWorldRootPom(root, worldRoot ?? root, {
      waterTuning: options?.waterTuning,
      quality: tier,
    });
    syncWorldFloraSunDir(root, sunDir);
    const bound = new Set<THREE.Material>();
    const usePcss = Boolean(csm && qualitySpec.shadowFilter === 'pcss');
    root.traverse((obj) => {
      const mesh = obj as THREE.Mesh;
      if (!mesh.isMesh) return;
      const mats = resolveWorldMaterialVariants(
        mesh,
        findEntityWetExposureOwner(mesh) ?? root,
        variantStore,
      );
      mesh.castShadow = resolveMeshCastShadow(mesh, mats);
      mesh.receiveShadow = !mats.some((m) => m?.blending === THREE.AdditiveBlending);
      for (const m of mats) {
        if (!m) continue;
        const std = m as THREE.MeshStandardMaterial;
        if ('envMapIntensity' in std) {
          std.envMapIntensity = /terrain|road/i.test(std.name) ? ENV_MAP_TERRAIN : ENV_MAP_DEFAULT;
        }
        if (m.blending !== THREE.AdditiveBlending && !bound.has(m)) {
          bound.add(m);
          bindAerialWorldMaterial(m, csm, aerial, wetnessUniforms, lightBake, usePcss);
        }
      }
    });
  };

  const disposeUnshadowedSun = (): void => {
    if (!sunLight) return;
    sunLight.target.removeFromParent();
    sunLight.removeFromParent();
    sunLight.dispose?.();
    sunLight = null;
  };

  const ensureUnshadowedSun = (): void => {
    if (!sunLight) {
      sunLight = new THREE.DirectionalLight(sunColor, sunIntensity);
      sunLight.name = 'ashfoxWorldSunLight';
      sunLight.castShadow = false;
      group.add(sunLight, sunLight.target);
    }
    sunLight.color.copy(sunColor);
    sunLight.intensity = sunIntensity;
    sunLight.position.copy(lightDir).multiplyScalar(100);
    sunLight.updateMatrixWorld();
  };

  const ensureCsm = (camera?: THREE.Camera): void => {
    if (renderer && !renderer.shadowMap.enabled) {
      ensureUnshadowedSun();
      return;
    }
    disposeUnshadowedSun();
    if (csm || !camera) return;
    csm = threeAdapter().materialHooks.createCsm({
      camera,
      parent: group,
      cascades: qualitySpec.csmCascades,
      maxFar: qualitySpec.csmMaxFar,
      mode: 'custom',
      customSplitsCallback: computeCsmSplits,
      shadowMapSize: qualitySpec.csmMapSize,
      shadowBias: CSM_SHADOW_BIAS,
      lightDirection: lightDir.clone().negate(),
      lightIntensity: sunIntensity,
      lightFar: CSM_LIGHT_FAR,
      lightMargin: CSM_LIGHT_MARGIN,
    });
    csm.fade = true;
    csmProjection.copy(camera.projectionMatrix);
    csm.lights.forEach((l, idx) => {
      l.shadow.normalBias = CSM_SHADOW_NORMAL_BIAS;
      l.shadow.radius = CSM_SHADOW_RADIUS;
      l.color.copy(sunColor);
      l.intensity = sunIntensity;
      if (idx > 0) {
        l.shadow.autoUpdate = false;
        l.shadow.needsUpdate = true;
      }
    });
    cascades.reset();
    if (worldRoot && attached) prepareMeshes(worldRoot);
  };

  const syncLookBounceAndBake = (resolved: ResolvedWorldAtmoStage): void => {
    const [sbr, sbg, sbb] = resolved.skyBounceRgb;
    const sbMax = Math.max(sbr, sbg, sbb, 1e-4);
    skyBounceColor.setRGB(sbr / sbMax, sbg / sbMax, sbb / sbMax);
    const [gbr, gbg, gbb] = resolved.groundBounceRgb;
    groundBounceColor.setRGB(gbr / 255, gbg / 255, gbb / 255, THREE.SRGBColorSpace);
    const [blr, blg, blb] = resolved.blockLightRgb;
    lightBake.uAshfoxBlockLightColor.value.setRGB(
      blr / 255,
      blg / 255,
      blb / 255,
      THREE.SRGBColorSpace,
    );
    lightBake.uAshfoxBlockLightGain.value = computeStageEmissiveGain(
      resolved.stage,
      resolved.nightEmissiveGain,
    );
  };

  const applyStageFill = (resolved: ResolvedWorldAtmoStage, sun: ComputedWorldSunParams): void => {
    const nightness = 1 - sun.daylight;
    const isNight = resolved.stage === 'night';
    const twilightness = isNight ? 0 : nightness;
    const fillRatio = isNight ? tuning.nightFillRatio : 1;
    const hemiBoost = isNight ? tuning.nightHemiBoost : tuning.twilightHemiBoost;
    syncLookBounceAndBake(resolved);
    sunColor.set(sun.sunHex);
    sunIntensity = sun.sunIntensity;
    lightBake.uAshfoxStageLightScale.value = sun.stageLightScale;
    if (nightness > tuning.nightKeyTintThreshold)
      sunColor.lerp(nightSkyFill, nightness * tuning.nightKeyTintMix);
    hemi.color
      .copy(skyMat.uniforms.uZenith!.value as THREE.Color)
      .lerp(skyBounceColor, tuning.hemiSkyBounceMix)
      .lerp(neutralFill, tuning.hemiSkyMixWhite * 0.65)
      .lerp(fillColor.setRGB(...resolved.ambientRgb), sun.daylight * tuning.hemiDayAmbientMix)
      .lerp(nightSkyFill, nightness * tuning.nightHemiSkyMix);
    hemi.groundColor
      .copy(groundBounceColor)
      .lerp(
        fillColor
          .copy(skyMat.uniforms.uHaze!.value as THREE.Color)
          .multiplyScalar(SKY_GROUND_SCALE),
        tuning.hemiGroundFogMix,
      )
      .lerp(
        fillColor.set(tuning.hemiGroundWarmHex).lerp(neutralFill, tuning.hemiGroundWarmWhiteMix),
        sun.daylight * tuning.hemiGroundDayMix,
      )
      .lerp(nightBounceFill, nightness * tuning.nightHemiBounceMix);
    hemi.intensity =
      sun.hemiIntensity *
      (1 + tuning.hemiDayBoost * sun.daylight + hemiBoost * nightness) *
      fillRatio;
    environmentIntensity =
      SCENE_ENV_BASE *
      (0.75 + 0.25 * sun.bounceScale) *
      (1 + tuning.twilightEnvBoost * twilightness) *
      sun.stageLightScale;
    if (attached && enabled && envRT) scene.environmentIntensity = environmentIntensity;
    if (csm) {
      csm.lightDirection.copy(lightDir).negate();
      csm.lights.forEach((l, idx) => {
        l.color.copy(sunColor);
        l.intensity = sunIntensity;
        if (idx > 0) l.shadow.needsUpdate = true;
      });
      cascades.invalidate();
    }
    if (sunLight) ensureUnshadowedSun();
  };

  const applyStage = (plain: AshfoxWorldTimeStage, weatherMult = 1): void => {
    const meta = readWorldAtmoMeta(worldRoot);
    const resolved = resolveWorldAtmoStage(
      {
        timeStages: [plain],
        defaultStage: meta?.worldState?.defaultStage ?? plain.stage,
      },
      plain.stage,
      tuning,
      meta?.atmosphere,
    );
    const sun = computeWorldSunParams(resolved, tuning);
    sunDir.set(sun.sunDir[0], sun.sunDir[1], sun.sunDir[2]).normalize();
    lightDir.set(sun.lightDir[0], sun.lightDir[1], sun.lightDir[2]).normalize();
    const u = skyMat.uniforms;
    const grade = meta?.atmosphere?.grade;
    if (grade) {
      gradeTint({ r: grade.coolRgb[0], g: grade.coolRgb[1], b: grade.coolRgb[2] }, gradeTmp);
      gradeCool.set(gradeTmp.r, gradeTmp.g, gradeTmp.b);
      gradeTint({ r: grade.warmRgb[0], g: grade.warmRgb[1], b: grade.warmRgb[2] }, gradeTmp);
      gradeWarm.set(gradeTmp.r, gradeTmp.g, gradeTmp.b);
    } else {
      gradeCool.set(1, 1, 1);
      gradeWarm.set(1, 1, 1);
    }
    (u.uGradeCool!.value as THREE.Vector3).copy(gradeCool);
    (u.uGradeWarm!.value as THREE.Vector3).copy(gradeWarm);
    (u.uZenith!.value as THREE.Color).set(resolved.skyColor).multiplyScalar(SKY_ZENITH_SCALE);
    (u.uHorizon!.value as THREE.Color).set(resolved.horizonColor);
    (u.uHaze!.value as THREE.Color).set(resolved.fogColor);
    (u.uCloudCover as { value: number }).value = resolved.cloudCoverage;
    (u.uCloudAltitude as { value: number }).value = resolved.cloudAltitude;
    (u.uMieHalo as { value: number }).value = resolved.mieHalo;
    (u.uAlpenglow as { value: number }).value = resolved.alpenglow;
    aerial.uAerialSunDir.value.copy(sunDir);
    stageDaylight = sun.daylight;
    applyStageFill(resolved, sun);
    hemi.color.setRGB(
      hemi.color.r * gradeCool.x,
      hemi.color.g * gradeCool.y,
      hemi.color.b * gradeCool.z,
    );
    hemi.groundColor.setRGB(
      hemi.groundColor.r * gradeCool.x,
      hemi.groundColor.g * gradeCool.y,
      hemi.groundColor.b * gradeCool.z,
    );
    waterSkyColor
      .copy(u.uZenith!.value as THREE.Color)
      .setRGB(
        (u.uZenith!.value as THREE.Color).r * gradeCool.x,
        (u.uZenith!.value as THREE.Color).g * gradeCool.y,
        (u.uZenith!.value as THREE.Color).b * gradeCool.z,
      );
    waterHorizonColor
      .copy(u.uHorizon!.value as THREE.Color)
      .setRGB(
        (u.uHorizon!.value as THREE.Color).r * gradeCool.x,
        (u.uHorizon!.value as THREE.Color).g * gradeCool.y,
        (u.uHorizon!.value as THREE.Color).b * gradeCool.z,
      );
    skyIrradiance.copy(waterHorizonColor).lerp(waterSkyColor, 0.5);
    (u.uGround!.value as THREE.Color)
      .copy(u.uHaze!.value as THREE.Color)
      .multiplyScalar(SKY_GROUND_SCALE)
      .lerp(groundBounceColor, 0.35 * (0.25 + 0.75 * sun.daylight));
    (u.uSunDir!.value as THREE.Vector3).copy(sunDir);
    (u.uSunColor!.value as THREE.Color)
      .copy(sunColor)
      .multiplyScalar(tuning.skyNightSunScale + (1 - tuning.skyNightSunScale) * sun.daylight);
    syncAerialHorizonBasis(
      aerial,
      sunDir.y,
      u.uSunColor!.value as THREE.Color,
      u.uZenith!.value as THREE.Color,
      u.uHorizon!.value as THREE.Color,
      resolved.mieHalo,
      resolved.alpenglow,
    );
    const isNightStage = resolved.stage === 'night';
    const horizonDaylight = isNightStage ? 0 : sun.daylight;
    const rainHaze = THREE.MathUtils.clamp((weatherMult - 1) / 0.8, 0, 1);
    (u.uRainHaze as { value: number }).value = rainHaze;
    gradeHorizon.copy(gradeCool).lerp(gradeWarm, horizonDaylight * 0.58);
    aerial.uAerialHorizonBase.value.multiply(gradeHorizon);
    aerial.uAerialHorizonRayleigh.value.multiply(gradeHorizon);
    aerial.uAerialUpperRayleigh.value.multiply(gradeHorizon);
    gradeMie.copy(gradeHorizon).lerp(gradeWarm, 0.35 + horizonDaylight * 0.2);
    aerial.uAerialHorizonMie.value.multiply(gradeMie);
    if (rainHaze > 0) {
      const mistMix = rainHaze * 0.48;
      const baseLuma =
        0.2126 * aerial.uAerialHorizonBase.value.x +
        0.7152 * aerial.uAerialHorizonBase.value.y +
        0.0722 * aerial.uAerialHorizonBase.value.z;
      const mistLevel = Math.max(baseLuma, 0.14 + 0.58 * horizonDaylight);
      rainMist.set(mistLevel, mistLevel * 1.01, mistLevel * 1.03);
      aerial.uAerialHorizonBase.value.lerp(rainMist, mistMix);
      const rayLuma =
        0.2126 * aerial.uAerialHorizonRayleigh.value.x +
        0.7152 * aerial.uAerialHorizonRayleigh.value.y +
        0.0722 * aerial.uAerialHorizonRayleigh.value.z;
      rainMist.set(rayLuma, rayLuma, rayLuma);
      aerial.uAerialHorizonRayleigh.value.lerp(rainMist, mistMix);
      const upLuma =
        0.2126 * aerial.uAerialUpperRayleigh.value.x +
        0.7152 * aerial.uAerialUpperRayleigh.value.y +
        0.0722 * aerial.uAerialUpperRayleigh.value.z;
      rainMist.set(upLuma, upLuma, upLuma);
      aerial.uAerialUpperRayleigh.value.lerp(rainMist, mistMix);
    }
    const metaProfile = meta?.worldState?.urbanStageLighting;
    const aerialProf = resolveAerialPerspectiveProfile(tuning, resolved.stage, metaProfile);
    const density =
      computeWorldFogDensity(worldSize, resolved.fogDensity, weatherMult) *
      aerialProf.fogDensityScale *
      (1 + rainHaze * 0.55);
    aerial.uAerialFogDensity.value = density;
    aerial.uAerialHeightFalloff.value = resolved.fogHeightFalloff;
    aerial.uAerialRefY.value = typeof meta?.seaLevel === 'number' ? meta.seaLevel : 0;
    aerial.uAerialMistAltitude.value = resolved.valleyMistAltitude;
    aerial.uAerialMistDensity.value = resolved.valleyMistDensity;
    const sceneUd = scene.userData as {
      __ashfoxStage?: string;
      __ashfoxAtmosphereProfile?: boolean;
    };
    sceneUd.__ashfoxStage = resolved.stage;
    sceneUd.__ashfoxAtmosphereProfile = metaProfile;
    const hazeCol = u.uHaze!.value as THREE.Color;
    let fogR = hazeCol.r * gradeHorizon.x;
    let fogG = hazeCol.g * gradeHorizon.y;
    let fogB = hazeCol.b * gradeHorizon.z;
    if (rainHaze > 0) {
      const fogLuma = Math.max(
        0.2126 * fogR + 0.7152 * fogG + 0.0722 * fogB,
        0.16 + 0.58 * horizonDaylight,
      );
      const mistMix = rainHaze * 0.52;
      fogR = fogR * (1 - mistMix) + fogLuma * mistMix;
      fogG = fogG * (1 - mistMix) + fogLuma * 1.01 * mistMix;
      fogB = fogB * (1 - mistMix) + fogLuma * 1.03 * mistMix;
    }
    if (fog) {
      fog.color.setRGB(fogR, fogG, fogB);
      fog.density = density;
    } else {
      fog = new THREE.FogExp2(new THREE.Color(fogR, fogG, fogB), density);
    }
    if (attached && enabled && renderer) renderer.setClearColor(fog.color, 1);
    if (worldRoot) syncWorldFloraSunDir(worldRoot, sunDir);
  };

  const applyEnabled = (): void => {
    const on = attached && enabled;
    group.visible = on;
    if (on) {
      if (!stateSaved) {
        savedEnv = scene.environment;
        savedEnvIntensity = scene.environmentIntensity;
        savedBg = scene.background;
        savedFog = scene.fog;
        savedExposure = renderer ? renderer.toneMappingExposure : null;
        stateSaved = true;
      }
      if (pendingBake || !envRT) bakeEnvironment();
      if (envRT) {
        scene.environment = envRT.texture;
        scene.environmentIntensity = environmentIntensity;
      }
      scene.background = null;
      scene.fog = fog;
      (scene.userData as { __ashfoxAerial?: AshfoxAerialUniforms }).__ashfoxAerial = aerial;
      const ev = resolvedExposureEv();
      if (renderer && ev !== undefined) renderer.toneMappingExposure = 2 ** ev;
      if (renderer && fog) renderer.setClearColor(fog.color, 1);
    } else if (stateSaved) {
      const ud = scene.userData as { __ashfoxAerial?: AshfoxAerialUniforms };
      if (ud.__ashfoxAerial === aerial) delete ud.__ashfoxAerial;
      aerial.uAshfoxUnderwater.value = 0;
      scene.environment = savedEnv;
      scene.environmentIntensity = savedEnvIntensity;
      scene.background = savedBg;
      scene.fog = savedFog;
      if (renderer && savedExposure !== null) renderer.toneMappingExposure = savedExposure;
      stateSaved = false;
      savedEnv = null;
      savedBg = null;
      savedFog = null;
      savedExposure = null;
    }
  };

  return {
    attach(root, camera) {
      worldRoot = root;
      getWorldLighting(root)?.attachPointShadows(scene);
      const meta = readWorldAtmoMeta(root);
      worldSize = typeof meta?.size === 'number' && meta.size > 0 ? meta.size : 0;
      fog = null;
      envRT?.dispose();
      envRT = null;
      lastBakedKey = null;
      pendingBake = true;
      applyStage(resolveWorldAtmoStage(meta?.worldState, undefined, tuning, meta?.atmosphere));
      if (camera) ensureCsm(camera);
      prepareMeshes(root);
      attached = true;
      if (enabled) applyEnabled();
    },
    prepareRoot: (root) => {
      if (attached) prepareMeshes(root);
    },
    releaseRoot: (root) => {
      releaseVariantRoot(variantStore, root);
    },
    detach() {
      enabled = false;
      applyEnabled();
      attached = false;
      disposeAllOwnedVariants(variantStore);
      worldRoot = null;
      fog = null;
      envRT?.dispose();
      envRT = null;
      envBaker?.dispose();
      envBaker = null;
      lastBakedKey = null;
      pendingBake = false;
      csm?.remove();
      for (const light of csm?.lights ?? []) light.dispose();
      csm?.dispose();
      csm = null;
      disposeUnshadowedSun();
    },
    setEnabled: (next) => {
      enabled = Boolean(next);
      applyEnabled();
      return attached && enabled;
    },
    update(camera, delta = 0) {
      if (!attached || !enabled) return;
      const ev = resolvedExposureEv();
      if (renderer && ev !== undefined) renderer.toneMappingExposure = 2 ** ev;
      skyTime.advance(delta);
      if (delta > 0) {
        wetness.update(delta);
        syncWetnessUniforms(wetnessUniforms, wetness);
      }
      if (worldRoot) getWorldLighting(worldRoot)?.update(camera, delta);
      if (!camera) return;
      if (!sky.position.equals(camera.position)) sky.position.copy(camera.position);
      ensureCsm(camera);
      if (csm) {
        cascades.update(csm, camera);
        csmProjection.copy(camera.projectionMatrix);
      }
    },
    updateStill(camera) {
      if (!attached || !enabled) return;
      if (worldRoot) getWorldLighting(worldRoot)?.reset();
      if (csm) {
        setStillCamera(csm, camera, csmProjection);
        cascades.still(camera);
      }
      this.update(camera, 0);
    },
    setStage(plain, opts) {
      if (!attached || !plain) return;
      const weather = opts?.weatherMultiplier ?? 1;
      applyStage(plain, weather);
      if (worldRoot && plain.stage) getWorldLighting(worldRoot)?.setStage(plain.stage);
      syncVariantEmissive(variantStore);
      if (opts?.bake) {
        if (enabled) {
          bakeEnvironment();
          applyEnabled();
        } else {
          pendingBake = true;
        }
      }
    },
    resetStage() {
      if (!attached) return false;
      const meta = readWorldAtmoMeta(worldRoot);
      const stage = resolveWorldAtmoStage(meta?.worldState, undefined, tuning, meta?.atmosphere);
      applyStage(stage, 1);
      if (worldRoot) getWorldLighting(worldRoot)?.setStage(stage.stage);
      syncVariantEmissive(variantStore);
      if (enabled) {
        bakeEnvironment();
        applyEnabled();
      } else {
        pendingBake = true;
      }
      return true;
    },
    rebake: () => {
      if (!attached) return;
      if (enabled) {
        bakeEnvironment(true);
        applyEnabled();
      } else {
        lastBakedKey = null;
        pendingBake = true;
      }
    },
    isAttached: () => attached,
    isActive: () => attached && enabled,
    setSubterraneanFactor: (factor) => {
      aerial.uCameraSubterraneanFactor.value = factor < 0 ? 0 : factor > 1 ? 1 : factor;
    },
    setWetness: (partial: Partial<AshfoxWetnessState>) => {
      const next = wetness.setWetness(partial);
      syncWetnessUniforms(wetnessUniforms, wetness);
      return next;
    },
    getWetness: () => wetness.getState(),
    setRainTarget: (intensity: number) => {
      wetness.setTargetRain(intensity);
    },
    setShoreGrid: (grid: AshfoxWaterElevationGrid | null) => {
      const packed = packShoreGridTexture(grid, ownedShoreTex);
      if (!packed) {
        ownedShoreTex?.dispose();
        ownedShoreTex = null;
        wetnessUniforms.uAshfoxShoreMap.value = emptyShoreTex;
        wetnessUniforms.uAshfoxShoreBounds.value.set(0, 0, 0, 0);
        wetnessUniforms.uAshfoxShoreRange.value.set(0, 1, 0, 0);
        return;
      }
      if (ownedShoreTex && ownedShoreTex !== packed.texture) ownedShoreTex.dispose();
      ownedShoreTex = packed.texture;
      wetnessUniforms.uAshfoxShoreMap.value = packed.texture;
      wetnessUniforms.uAshfoxShoreBounds.value.set(
        packed.minX,
        packed.minZ,
        packed.invSpanX,
        packed.invSpanZ,
      );
      wetnessUniforms.uAshfoxShoreRange.value.set(packed.minH, packed.spanH, 1, 0);
    },
    syncWetness: () => {
      syncWetnessUniforms(wetnessUniforms, wetness);
    },
    getWetnessUniforms: () => wetnessUniforms,
    getWaterEnv: () => {
      const wet = wetness.getState();
      return {
        sunDir,
        sunColor,
        skyColor: waterSkyColor,
        horizonColor: waterHorizonColor,
        aerial: attached && enabled ? aerial : null,
        skyIrradiance,
        daylight: stageDaylight,
        cloudCoverage: (skyMat.uniforms.uCloudCover as { value: number }).value,
        rainIntensity: wet.rainIntensity,
        wetness: wet.surfaceWetness,
        rippleTime: wetness.getRippleTime(),
      };
    },
    getSkyColor: () => skyMat.uniforms.uZenith!.value as THREE.Color,
    getSunDirection: () => sunDir.clone(),
    getSunColor: () => sunColor.clone(),
    dispose() {
      this.detach();
      ownedShoreTex?.dispose();
      ownedShoreTex = null;
      emptyShoreTex.dispose();
      group.removeFromParent();
      sky.geometry.dispose();
      skyMat.dispose();
    },
  };
}
