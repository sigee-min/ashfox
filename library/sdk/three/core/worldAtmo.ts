import * as THREE from 'three';
import { WORLD_ATMO_TUNING, type AtmoTuningSpec } from '../../spec/atmo';
import { LOOK_QUALITY_TIERS, type LookQualitySpec, type LookQualityTier } from '../../spec/look';
import { type WaterTuningSpec } from '../../spec/water';
import {
  DEFAULT_WETNESS_STATE,
  WETNESS_DYNAMICS,
  WETNESS_TUNING,
  WetnessController,
  reflectionTierIndex,
  type AshfoxWetnessState,
  type WetnessTuningSpec,
} from '../../spec/wetness';
import type { WorldAtmosphereWire } from '../../spec/worldManifest';
import { threeAdapter, type ThreeCsm } from './adapter';
import { getWorldLighting } from './worldLights';
import { refreshWorldTransform, WorldFrameClock } from './worldFrame';
import { createWorldSunShafts } from './worldSunShafts';
import {
  DEFAULT_ALPENGLOW,
  DEFAULT_CLOUD_ALTITUDE,
  DEFAULT_CLOUD_COVERAGE,
  DEFAULT_FOG_HEIGHT_FALLOFF,
  DEFAULT_MIE_HALO,
  computeCsmSplits,
  computeWorldFogDensity,
  computeWorldSunParams,
  resolveWorldAtmoStage,
  type ComputedWorldSunParams,
  type ResolvedWorldAtmoStage,
} from './worldAtmoMath';
import type {
  AshfoxWetnessUniforms,
  AshfoxWorldAtmosphere,
  AshfoxWorldStateMeta,
  AshfoxWorldTimeStage,
} from './worldTypes';
import { syncWorldFloraSunDir } from './worldFlora';
import type { AshfoxWaterElevationGrid } from './worldWaterMath';
import { bindWorldRootPom } from './worldWaterPom';
import { findEntityWetExposureOwner, type AshfoxEntityWetExposureRef } from './worldWetExposure';
import { splitAerialMaterialState, type AshfoxAerialMaterialState } from './helpers';

const SKY_ZENITH_SCALE = 0.94;
const SKY_GROUND_SCALE = 0.55;
const SKY_NIGHT_SUN_SCALE = 0.2;

const SHADOW_EXCLUDE = /water|canopy|vfx|sky|flora|world_leaf_block|horizon|_lod2/i;
const SHADOW_CAST_ROLES = new Set([
  'structure_shell',
  'scatter_solid',
  'terrain_lod0',
  'terrain_lod1',
]);
const CSM_FAR_MOVE_THRESHOLD_M = 0.75;
const CSM_FAR_MOVE_THRESHOLD_SQ = CSM_FAR_MOVE_THRESHOLD_M * CSM_FAR_MOVE_THRESHOLD_M;
const ATMO_PMREM_CACHE = new WeakMap<THREE.WebGLRenderer, THREE.PMREMGenerator>();
const CSM_ORIGIN = new THREE.Vector3();
const CSM_UP = new THREE.Vector3(0, 1, 0);
const CSM_SNAP_POS = new THREE.Vector3();
const CSM_CAM_POS = new THREE.Vector3();

function getCachedAtmoPmrem(renderer: THREE.WebGLRenderer): THREE.PMREMGenerator {
  let gen = ATMO_PMREM_CACHE.get(renderer);
  if (!gen) {
    gen = threeAdapter().materialHooks.createPmrem(renderer);
    ATMO_PMREM_CACHE.set(renderer, gen);
  }
  return gen;
}

export interface AshfoxAtmoOptions {
  readonly tuning?: AtmoTuningSpec;
  readonly waterTuning?: WaterTuningSpec;
  readonly wetnessTuning?: WetnessTuningSpec;
  readonly wetnessController?: WetnessController;
  readonly quality?: LookQualityTier;
}

interface AshfoxAerialUniforms {
  readonly uAerialZenith: { value: THREE.Color };
  readonly uAerialHorizon: { value: THREE.Color };
  readonly uAerialSunDir: { value: THREE.Vector3 };
  readonly uAerialSunColor: { value: THREE.Color };
  readonly uAerialFogDensity: { value: number };
  readonly uAerialHeightFalloff: { value: number };
  readonly uAerialMieHalo: { value: number };
  readonly uAerialAlpenglow: { value: number };
  readonly uAerialRefY: { value: number };
  readonly uAerialMistAltitude: { value: number };
  readonly uAerialMistDensity: { value: number };
  readonly uCameraSubterraneanFactor: { value: number };
}

interface CsmThrottleState {
  frame: number;
  hasPos: boolean;
  poseCached: boolean;
  readonly lastCam: THREE.Vector3;
  readonly lastMatrix: THREE.Matrix4;
  readonly lastProjection: THREE.Matrix4;
  readonly savedPos: THREE.Vector3;
  readonly savedTarget: THREE.Vector3;
  readonly basisDirection: THREE.Vector3;
  readonly lightMatrix: THREE.Matrix4;
  readonly lightInverse: THREE.Matrix4;
}

interface ResolvedAerialProfile {
  readonly aerialNearMeters: number;
  readonly aerialMidMeters: number;
  readonly fogDensityScale: number;
}

/**
 * Resolves aerial scatter ranges for a time stage and atmosphere profile.
 * Urban worlds pull aerial near/mid scatter closer so distant coarse LOD1/LOD2 towers
 * soften cleanly into daytime sky-haze and nighttime deep-indigo city-glow.
 */
export function resolveAerialPerspectiveProfile(
  tuning: AtmoTuningSpec,
  stage: string,
  profile?: 'modern_urban',
): ResolvedAerialProfile {
  if (profile !== 'modern_urban') {
    return {
      aerialNearMeters: tuning.aerialNearMeters,
      aerialMidMeters: tuning.aerialMidMeters,
      fogDensityScale: 1,
    };
  }
  if (stage === 'night') {
    return {
      aerialNearMeters: Math.min(tuning.aerialNearMeters, 20),
      aerialMidMeters: Math.min(tuning.aerialMidMeters, 115),
      fogDensityScale: 1.18,
    };
  }
  return {
    aerialNearMeters: Math.min(tuning.aerialNearMeters, 26),
    aerialMidMeters: Math.min(tuning.aerialMidMeters, 145),
    fogDensityScale: 1.08,
  };
}

function createAerialUniforms(t: AtmoTuningSpec): AshfoxAerialUniforms {
  return {
    uAerialZenith: { value: new THREE.Color(t.fallbackSkyColor) },
    uAerialHorizon: { value: new THREE.Color(t.fallbackHorizonColor) },
    uAerialSunDir: { value: new THREE.Vector3(0.45, 0.78, -0.42).normalize() },
    uAerialSunColor: { value: new THREE.Color(1, 0.96, 0.88) },
    uAerialFogDensity: { value: t.fallbackFogDensity },
    uAerialHeightFalloff: { value: DEFAULT_FOG_HEIGHT_FALLOFF },
    uAerialMieHalo: { value: DEFAULT_MIE_HALO },
    uAerialAlpenglow: { value: DEFAULT_ALPENGLOW },
    uAerialRefY: { value: 0 },
    uAerialMistAltitude: { value: 0 },
    uAerialMistDensity: { value: 0 },
    uCameraSubterraneanFactor: { value: 0 },
  };
}

function createEmptyShoreTexture(): THREE.DataTexture {
  const tex = new THREE.DataTexture(
    new Uint8Array([0, 0, 0, 255]),
    1,
    1,
    THREE.RGBAFormat,
    THREE.UnsignedByteType,
  );
  tex.minFilter = THREE.NearestFilter;
  tex.magFilter = THREE.NearestFilter;
  tex.wrapS = THREE.ClampToEdgeWrapping;
  tex.wrapT = THREE.ClampToEdgeWrapping;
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

function packShoreGridTexture(grid: AshfoxWaterElevationGrid | null): {
  readonly texture: THREE.DataTexture;
  readonly minH: number;
  readonly spanH: number;
  readonly minX: number;
  readonly minZ: number;
  readonly invSpanX: number;
  readonly invSpanZ: number;
} | null {
  if (!grid || grid.cols <= 0 || grid.rows <= 0) return null;
  let minH = Infinity;
  let maxH = -Infinity;
  const total = grid.cols * grid.rows;
  for (let i = 0; i < total; i += 1) {
    if (grid.wetMask[i] !== 1) continue;
    const wy = grid.maxWaterY[i]!;
    if (!Number.isFinite(wy)) continue;
    if (wy < minH) minH = wy;
    if (wy > maxH) maxH = wy;
  }
  if (!Number.isFinite(minH)) return null;
  minH -= 1;
  maxH += 1;
  const spanH = Math.max(1, maxH - minH);
  const data = new Uint8Array(total * 4);
  for (let gz = 0; gz < grid.rows; gz += 1) {
    for (let gx = 0; gx < grid.cols; gx += 1) {
      const idx = gz * grid.cols + gx;
      let wy = -Infinity;
      let prox = 0;
      if (grid.wetMask[idx] === 1 && Number.isFinite(grid.maxWaterY[idx])) {
        wy = grid.maxWaterY[idx]!;
        prox = 1;
      } else {
        for (const [dx, dz, w] of SHORE_NEIGHBORS) {
          const nx = gx + dx;
          const nz = gz + dz;
          if (nx < 0 || nx >= grid.cols || nz < 0 || nz >= grid.rows) continue;
          const nIdx = nz * grid.cols + nx;
          if (grid.wetMask[nIdx] !== 1) continue;
          const nw = grid.maxWaterY[nIdx]!;
          if (!Number.isFinite(nw)) continue;
          if (w > prox || (w === prox && nw > wy)) {
            prox = w;
            wy = nw;
          }
        }
      }
      const o = idx * 4;
      if (prox > 0 && Number.isFinite(wy)) {
        const t = Math.min(1, Math.max(0, (wy - minH) / spanH));
        const q = Math.round(t * 65535);
        data[o] = (q >> 8) & 0xff;
        data[o + 1] = q & 0xff;
        data[o + 2] = Math.round(prox * 255);
      }
      data[o + 3] = 255;
    }
  }
  const texture = new THREE.DataTexture(
    data,
    grid.cols,
    grid.rows,
    THREE.RGBAFormat,
    THREE.UnsignedByteType,
  );
  texture.minFilter = THREE.NearestFilter;
  texture.magFilter = THREE.NearestFilter;
  texture.wrapS = THREE.ClampToEdgeWrapping;
  texture.wrapT = THREE.ClampToEdgeWrapping;
  texture.generateMipmaps = false;
  texture.needsUpdate = true;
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
    uAshfoxRainIntensity: { value: 0 },
    uAshfoxSurfaceWetness: { value: 0 },
    uAshfoxPuddleCoverage: { value: 0 },
    uAshfoxRippleTime: { value: 0 },
    uAshfoxReflectionTier: {
      value: reflectionTierIndex(DEFAULT_WETNESS_STATE.reflectionTier),
    },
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
  wu.uAshfoxRainIntensity.value = st.rainIntensity;
  wu.uAshfoxSurfaceWetness.value = st.surfaceWetness;
  wu.uAshfoxPuddleCoverage.value = st.puddleCoverage;
  wu.uAshfoxRippleTime.value = ctrl.getRippleTime();
  wu.uAshfoxReflectionTier.value = reflectionTierIndex(st.reflectionTier);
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
  if (mesh.geometry?.getAttribute('_sky_exposure')) return 'attr';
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
  wetMode: WetExposureMode,
): void {
  if (hasSky) defines.ASHFOX_HAS_SKY_ACCESS = 1;
  else delete defines.ASHFOX_HAS_SKY_ACCESS;
  delete defines.ASHFOX_HAS_SKY_EXPOSURE;
  delete defines.ASHFOX_SCATTER_SKY_EXPOSURE;
  delete defines.ASHFOX_HAS_INST_WET_EXPOSURE;
  delete defines.ASHFOX_DYNAMIC_WET_EXPOSURE;
  if (wetMode === 'attr') defines.ASHFOX_HAS_SKY_EXPOSURE = 1;
  else if (wetMode === 'scatter') defines.ASHFOX_SCATTER_SKY_EXPOSURE = 1;
  else if (wetMode === 'inst') defines.ASHFOX_HAS_INST_WET_EXPOSURE = 1;
  else if (wetMode === 'dyn') defines.ASHFOX_DYNAMIC_WET_EXPOSURE = 1;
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
    sourceListeners: new Map(),
  };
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

function bindAerialWorldMaterial(
  mat: THREE.Material,
  csm: ThreeCsm | null,
  au: AshfoxAerialUniforms,
  wu: AshfoxWetnessUniforms,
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
  if (ud.__ashfoxAerialBound && ud.__ashfoxCsm === csm) return;
  const baseCompile = ud.__ashfoxBaseCompile;
  const baseKey = ud.__ashfoxBaseKey;
  const entityRef = ud.__ashfoxEntityWetExposureRef;
  if (csm) {
    csm.setupMaterial(std);
    std.addEventListener('dispose', releaseAerialCsm);
  }
  const hooks = threeAdapter().materialHooks;
  const csmCompile = csm ? hooks.read(std).compile : undefined;
  hooks.install(std, {
    cacheKey: () =>
      `${baseKey ? baseKey.call(std) : ''}|wet:${materialWetMode(std)}|${csm ? 'csm' : ''}|${std.defines?.ASHFOX_HAS_SKY_ACCESS ? 'sky' : 'nosky'}|aerial`,
    compile: (shader, r) => {
      if (baseCompile && baseCompile !== csmCompile) baseCompile.call(std, shader, r);
      if (csmCompile) csmCompile.call(std, shader, r);
      injectAerialShader(shader, au, wu, entityRef);
    },
  });
  ud.__ashfoxAerialBound = true;
  ud.__ashfoxCsm = csm;
  std.needsUpdate = true;
}

function cloneSkyAccessMaterial(
  source: THREE.MeshStandardMaterial,
  hasSky: boolean,
  wetMode: WetExposureMode,
  entityRef?: AshfoxEntityWetExposureRef,
) {
  const clone = source.clone();
  const { state, baseData } = splitAerialMaterialState(source.userData);
  // Three's clone omits shader callbacks and serializes userData. Keep the terrain
  // array binding live, then let the atmosphere install fresh callbacks on the variant.
  clone.userData = entityRef ? { ...baseData, __ashfoxEntityWetExposureRef: entityRef } : baseData;
  const hooks = threeAdapter().materialHooks;
  const authored = hooks.read(source);
  hooks.install(clone, {
    compile: state.__ashfoxBaseCompile ?? authored.compile,
    cacheKey: state.__ashfoxBaseKey ?? authored.cacheKey,
  });
  clone.defines = { ...source.defines };
  applySkyDefines(clone.defines, hasSky, wetMode);
  return clone;
}

function resolveSkyAccessMaterials(
  mesh: THREE.Mesh,
  ownerRoot: THREE.Object3D,
  store: WetVariantStore,
): THREE.Material[] {
  const hasSky = Boolean(mesh.geometry?.getAttribute('_sky_access'));
  const entityRef = readMeshEntityExposureRef(mesh);
  const raw = Array.isArray(mesh.material) ? mesh.material : [mesh.material];
  let replaced = false;
  const out = raw.map((m) => {
    const std = m as THREE.MeshStandardMaterial;
    if (!m || !std.isMeshStandardMaterial) return m;
    const wetMode = meshWetMode(mesh, std);
    const sig = `${hasSky ? 1 : 0}|${wetMode}`;
    if (wetMode === 'dyn' && entityRef) {
      const matUd = std.userData as AerialMaterialState;
      if (store.ownedVariants.has(m) && matUd.__ashfoxEntityWetExposureRef === entityRef) {
        trackVariantOwner(store, ownerRoot, m);
        return m;
      }
      const clone = cloneSkyAccessMaterial(std, hasSky, 'dyn', entityRef);
      store.ownedVariants.add(clone);
      store.assignedSig.set(clone, sig);
      trackVariantOwner(store, ownerRoot, clone);
      replaced = true;
      return clone;
    }
    const existingSig = store.assignedSig.get(m);
    if (existingSig === sig) {
      if (store.ownedVariants.has(m)) trackVariantOwner(store, ownerRoot, m);
      return m;
    }
    if (!existingSig && !(std.userData as AerialMaterialState).__ashfoxAerialBound) {
      std.defines = { ...std.defines };
      applySkyDefines(std.defines, hasSky, wetMode);
      store.assignedSig.set(m, sig);
      watchSourceDispose(store, m);
      return m;
    }
    watchSourceDispose(store, m);
    let bySig = store.variantClones.get(m);
    if (!bySig) {
      bySig = new Map<string, THREE.Material>();
      store.variantClones.set(m, bySig);
    }
    let clone = bySig.get(sig);
    if (!clone) {
      clone = cloneSkyAccessMaterial(std, hasSky, wetMode);
      bySig.set(sig, clone);
      store.variantSource.set(clone, { source: m, sig });
      store.ownedVariants.add(clone);
      store.assignedSig.set(clone, sig);
    }
    trackVariantOwner(store, ownerRoot, clone);
    replaced = true;
    return clone;
  });
  if (replaced) mesh.material = Array.isArray(mesh.material) ? out : out[0]!;
  return out;
}

function resolveMeshCastShadow(
  mesh: THREE.Mesh,
  mats: readonly THREE.Material[],
  names: string,
): boolean {
  const ud = mesh.userData as {
    __ashfoxNoCastShadow?: boolean;
    ashfoxCastShadow?: unknown;
    ashfoxRole?: unknown;
  };
  if (
    ud.__ashfoxNoCastShadow ||
    mats.some((m) => m?.blending === THREE.AdditiveBlending || (m?.transparent && m.opacity < 0.95))
  )
    return false;
  const pUd = mesh.parent?.userData as
    { ashfoxCastShadow?: unknown; ashfoxRole?: unknown } | undefined;
  const castFlag = ud.ashfoxCastShadow ?? pUd?.ashfoxCastShadow;
  if (typeof castFlag === 'boolean') return castFlag;
  const role = ud.ashfoxRole ?? pUd?.ashfoxRole;
  if (typeof role === 'string')
    return SHADOW_CAST_ROLES.has(role) || (role === 'terrain' && !/_lod2/i.test(names));
  return !SHADOW_EXCLUDE.test(names);
}

function snapCsmLightOrigins(csm: ThreeCsm, state: CsmThrottleState): void {
  // The light basis depends on the stage's sun direction, not the moving camera.
  if (!state.basisDirection.equals(csm.lightDirection)) {
    state.basisDirection.copy(csm.lightDirection);
    state.lightMatrix.lookAt(CSM_ORIGIN, csm.lightDirection, CSM_UP);
    state.lightInverse.copy(state.lightMatrix).invert();
  }
  for (let i = 0; i < csm.lights.length; i += 1) {
    const light = csm.lights[i]!;
    const sc = light.shadow.camera;
    const texW =
      (sc.right - sc.left) / Math.max(1, light.shadow.mapSize.width || csm.shadowMapSize);
    const texH =
      (sc.top - sc.bottom) / Math.max(1, light.shadow.mapSize.height || csm.shadowMapSize);
    if (!(texW > 0 && texH > 0)) continue;
    CSM_SNAP_POS.copy(light.position).applyMatrix4(state.lightInverse);
    CSM_SNAP_POS.set(
      Math.round(CSM_SNAP_POS.x / texW) * texW,
      Math.round(CSM_SNAP_POS.y / texH) * texH,
      Math.round(CSM_SNAP_POS.z / texW) * texW,
    );
    CSM_SNAP_POS.applyMatrix4(state.lightMatrix);
    light.position.copy(CSM_SNAP_POS);
    light.target.position.copy(CSM_SNAP_POS).add(csm.lightDirection);
    light.updateMatrixWorld();
    light.target.updateMatrixWorld();
  }
}

function updateCsmCascades(csm: ThreeCsm, camera: THREE.Camera, state: CsmThrottleState): void {
  refreshWorldTransform(camera);
  if (csm.camera !== camera || !state.lastProjection.equals(camera.projectionMatrix)) {
    csm.camera = camera;
    csm.updateFrustums();
    state.lastProjection.copy(camera.projectionMatrix);
    state.hasPos = false;
  }
  const l1 = csm.lights.length > 1 ? csm.lights[1] : undefined;
  const odd = (state.frame & 1) === 1;
  state.frame += 1;
  // An unchanged camera and light direction have identical snapped origins.
  // Keep shadow refresh cadence even when we can reuse those transforms.
  if (state.hasPos && state.poseCached && state.lastMatrix.equals(camera.matrixWorld)) {
    if (l1) l1.shadow.needsUpdate = odd;
    return;
  }
  if (l1 && state.hasPos) {
    state.savedPos.copy(l1.position);
    state.savedTarget.copy(l1.target.position);
  }
  csm.update();
  snapCsmLightOrigins(csm, state);
  CSM_CAM_POS.setFromMatrixPosition(camera.matrixWorld);
  const dx = CSM_CAM_POS.x - state.lastCam.x;
  const dy = CSM_CAM_POS.y - state.lastCam.y;
  const dz = CSM_CAM_POS.z - state.lastCam.z;
  const moved = !state.hasPos || dx * dx + dy * dy + dz * dz > CSM_FAR_MOVE_THRESHOLD_SQ;
  if (!l1 || odd || moved) {
    if (l1) l1.shadow.needsUpdate = true;
    state.lastCam.copy(CSM_CAM_POS);
    state.lastMatrix.copy(camera.matrixWorld);
    state.poseCached = true;
    state.hasPos = true;
    return;
  }
  state.poseCached = false;
  l1.shadow.needsUpdate = false;
  l1.position.copy(state.savedPos);
  l1.target.position.copy(state.savedTarget);
  l1.updateMatrixWorld();
  l1.target.updateMatrixWorld();
}

function createSkyMaterial(
  t: AtmoTuningSpec,
  frag: string,
  cloudLayers: number,
): THREE.ShaderMaterial {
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
      uCloudCover: { value: DEFAULT_CLOUD_COVERAGE },
      uCloudAltitude: { value: DEFAULT_CLOUD_ALTITUDE },
      uCloudLayers: { value: cloudLayers },
      uMieHalo: { value: DEFAULT_MIE_HALO },
      uAlpenglow: { value: DEFAULT_ALPENGLOW },
    },
    vertexShader: threeAdapter().shaders.worldSkyVert,
    fragmentShader: frag,
  });
}

interface WorldAtmoMeta {
  readonly size?: number;
  readonly seaLevel?: number;
  readonly atmosphere?: WorldAtmosphereWire;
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
  const skyFrag = `${threeAdapter().shaders.skyHeader(tuning)}${threeAdapter().shaders.worldSkyFrag}`;
  const skyMat = createSkyMaterial(tuning, skyFrag, cloudLayers);
  // Sky radiance and procedural cloud layers are evaluated on this dense angular
  // mesh, not per pixel; only the sharp solar disc remains fragment-evaluated.
  const sky = new THREE.Mesh(new THREE.SphereGeometry(tuning.skyRadius, 256, 128), skyMat);
  sky.name = 'ashfoxWorldSky';
  sky.frustumCulled = false;
  sky.renderOrder = 900;
  const hemi = new THREE.HemisphereLight(
    '#bcd6f5',
    tuning.hemiGroundCoolHex,
    tuning.hemiDayIntensity,
  );
  hemi.name = 'ashfoxWorldSkyFill';
  const group = new THREE.Group();
  group.name = 'ashfoxWorldAtmosphere';
  group.add(sky, hemi);
  group.visible = false;
  scene.add(group);

  const aerial = createAerialUniforms(tuning);
  const wetnessTuning = options?.wetnessTuning ?? WETNESS_TUNING;
  const wetness =
    options?.wetnessController ?? new WetnessController(DEFAULT_WETNESS_STATE, WETNESS_DYNAMICS);
  const emptyShoreTex = createEmptyShoreTexture();
  let ownedShoreTex: THREE.DataTexture | null = null;
  const wetnessUniforms = createWetnessUniforms(wetnessTuning, emptyShoreTex);
  syncWetnessUniforms(wetnessUniforms, wetness);
  const variantStore = createWetVariantStore();
  const sunDir = new THREE.Vector3(0, 1, 0);
  const lightDir = new THREE.Vector3(0, 1, 0);
  const sunColor = new THREE.Color('#fff5e4');
  const skyIrradiance = new THREE.Color('#91b9e4');
  let stageDaylight = 1;
  const fillColor = new THREE.Color();
  const neutralFill = new THREE.Color(0xffffff);
  const nightSkyFill = new THREE.Color(tuning.nightSkyFillHex);
  const nightBounceFill = new THREE.Color(tuning.nightBounceFillHex);
  let csm: ThreeCsm | null = null;
  let sunLight: THREE.DirectionalLight | null = null;
  let attached = false;
  let enabled = false;
  let fog: THREE.FogExp2 | null = null;
  let envRT: THREE.WebGLRenderTarget | null = null;
  let lastBakedKey: string | null = null;
  let stateSaved = false;
  let savedEnv: THREE.Texture | null = null;
  let savedEnvIntensity = 1;
  let savedBg: THREE.Scene['background'] = null;
  let savedFog: THREE.Scene['fog'] = null;
  let sunShafts: ReturnType<typeof createWorldSunShafts> | undefined;
  let shaftWeather = 1;
  let worldRoot: THREE.Object3D | null = null;
  let worldSize = 0;
  const skyTime = skyMat.uniforms.uTime! as WorldFrameClock;
  let sunIntensity = tuning.sunDayIntensity;
  let environmentIntensity = tuning.sceneEnvIntensity;
  const csmState: CsmThrottleState = {
    frame: 0,
    hasPos: false,
    poseCached: false,
    lastCam: new THREE.Vector3(),
    lastMatrix: new THREE.Matrix4(),
    lastProjection: new THREE.Matrix4(),
    savedPos: new THREE.Vector3(),
    savedTarget: new THREE.Vector3(),
    basisDirection: new THREE.Vector3(),
    lightMatrix: new THREE.Matrix4(),
    lightInverse: new THREE.Matrix4(),
  };

  const bakeEnvironment = (force = false): void => {
    if (!renderer) return;
    // Capture the effective shader inputs, not the stage label or weather fog.
    // Cloud animation is frozen at a deterministic time in every environment bake.
    const key = JSON.stringify(
      Object.entries(skyMat.uniforms)
        .filter(([name]) => name !== 'uTime')
        .map(([name, { value }]) => [
          name,
          value instanceof THREE.Color || value instanceof THREE.Vector3 ? value.toArray() : value,
        ]),
    );
    if (!force && lastBakedKey === key && envRT) return;
    envRT?.dispose();
    envRT = null;
    const envScene = new THREE.Scene();
    const envSky = new THREE.Mesh(sky.geometry, skyMat);
    envSky.scale.setScalar(10 / tuning.skyRadius);
    envScene.add(envSky);
    const time = skyMat.uniforms.uTime!;
    const savedTime = time.value;
    try {
      time.value = 0;
      envRT = getCachedAtmoPmrem(renderer).fromScene(envScene, 0, 0.1, 100);
      lastBakedKey = key;
    } finally {
      time.value = savedTime;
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
    });
    syncWorldFloraSunDir(root, sunDir);
    const bound = new Set<THREE.Material>();
    root.traverse((obj) => {
      const mesh = obj as THREE.Mesh;
      if (!mesh.isMesh) return;
      const mats = resolveSkyAccessMaterials(
        mesh,
        findEntityWetExposureOwner(mesh) ?? root,
        variantStore,
      );
      const names = `${mesh.parent?.name || ''} ${mesh.name} ${mats.map((m) => m?.name || '').join(' ')}`;
      mesh.castShadow = resolveMeshCastShadow(mesh, mats, names);
      mesh.receiveShadow = !mats.some((m) => m?.blending === THREE.AdditiveBlending);
      for (const m of mats) {
        if (!m) continue;
        const std = m as THREE.MeshStandardMaterial;
        if ('envMapIntensity' in std) {
          std.envMapIntensity = /terrain|road/i.test(std.name)
            ? tuning.envMapIntensityTerrain
            : tuning.envMapIntensityDefault;
        }
        if (m.blending !== THREE.AdditiveBlending && !bound.has(m)) {
          bound.add(m);
          bindAerialWorldMaterial(m, csm, aerial, wetnessUniforms);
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
      cascades: tuning.csmCascades,
      maxFar: tuning.csmMaxFar,
      mode: 'custom',
      customSplitsCallback: computeCsmSplits,
      shadowMapSize: tuning.csmShadowMapSize,
      shadowBias: tuning.csmShadowBias,
      lightDirection: lightDir.clone().negate(),
      lightIntensity: sunIntensity,
      lightFar: tuning.csmLightFar,
      lightMargin: tuning.csmLightMargin,
    });
    csm.fade = true;
    csm.lights.forEach((l, idx) => {
      l.shadow.normalBias = tuning.csmShadowNormalBias;
      l.shadow.radius = tuning.csmShadowRadius;
      l.color.copy(sunColor);
      l.intensity = sunIntensity;
      if (idx > 0) {
        l.shadow.autoUpdate = false;
        l.shadow.needsUpdate = true;
      }
    });
    csmState.frame = 0;
    csmState.hasPos = false;
    if (worldRoot && attached) prepareMeshes(worldRoot);
  };

  const applyStageFill = (resolved: ResolvedWorldAtmoStage, sun: ComputedWorldSunParams): void => {
    const nightness = 1 - sun.daylight;
    const isNight = resolved.stage === 'night';
    const twilightness = isNight ? 0 : nightness;
    const fillRatio = isNight ? tuning.nightFillRatio : 1;
    const hemiBoost = isNight ? tuning.nightHemiBoost : tuning.twilightHemiBoost;
    sunColor.set(sun.sunHex);
    sunIntensity = (sun.sunIntensity + tuning.twilightKeyBoost * twilightness) * fillRatio;
    if (nightness > tuning.nightKeyTintThreshold)
      sunColor.lerp(nightSkyFill, nightness * tuning.nightKeyTintMix);
    hemi.color
      .copy(skyMat.uniforms.uZenith!.value as THREE.Color)
      .lerp(neutralFill, tuning.hemiSkyMixWhite)
      .lerp(fillColor.setRGB(...resolved.ambientRgb), sun.daylight * tuning.hemiDayAmbientMix)
      .lerp(nightSkyFill, nightness * tuning.nightHemiSkyMix);
    hemi.groundColor
      .set(tuning.hemiGroundCoolHex)
      .lerp(
        fillColor
          .copy(skyMat.uniforms.uHaze!.value as THREE.Color)
          .multiplyScalar(SKY_GROUND_SCALE),
        tuning.hemiGroundFogMix,
      )
      .lerp(
        fillColor.set(tuning.hemiGroundWarmHex).lerp(neutralFill, tuning.hemiGroundWarmWhiteMix),
        sun.daylight,
      )
      .lerp(nightBounceFill, nightness * tuning.nightHemiBounceMix);
    hemi.intensity =
      sun.hemiIntensity *
      (1 + tuning.hemiDayBoost * sun.daylight + hemiBoost * nightness) *
      fillRatio;
    environmentIntensity =
      tuning.sceneEnvIntensity * (1 + tuning.twilightEnvBoost * twilightness) * fillRatio;
    if (attached && enabled && envRT) scene.environmentIntensity = environmentIntensity;
    if (csm) {
      csm.lightDirection.copy(lightDir).negate();
      csm.lights.forEach((l, idx) => {
        l.color.copy(sunColor);
        l.intensity = sunIntensity;
        if (idx > 0) l.shadow.needsUpdate = true;
      });
      csmState.hasPos = false;
    }
    if (sunLight) ensureUnshadowedSun();
  };

  const applyStage = (plain: AshfoxWorldTimeStage, weatherMult = 1): void => {
    const meta = readWorldAtmoMeta(worldRoot);
    const resolved = resolveWorldAtmoStage(
      { timeStages: [plain], defaultStage: plain.stage },
      plain.stage,
      tuning,
      meta?.atmosphere,
    );
    const sun = computeWorldSunParams(resolved, tuning);
    sunDir.set(sun.sunDir[0], sun.sunDir[1], sun.sunDir[2]).normalize();
    lightDir.set(sun.lightDir[0], sun.lightDir[1], sun.lightDir[2]).normalize();
    const u = skyMat.uniforms;
    (u.uZenith!.value as THREE.Color).set(resolved.skyColor).multiplyScalar(SKY_ZENITH_SCALE);
    (u.uHorizon!.value as THREE.Color).set(resolved.horizonColor);
    (u.uHaze!.value as THREE.Color).set(resolved.fogColor);
    (u.uGround!.value as THREE.Color)
      .copy(u.uHaze!.value as THREE.Color)
      .multiplyScalar(SKY_GROUND_SCALE);
    (u.uCloudCover as { value: number }).value = resolved.cloudCoverage;
    (u.uCloudAltitude as { value: number }).value = resolved.cloudAltitude;
    (u.uMieHalo as { value: number }).value = resolved.mieHalo;
    (u.uAlpenglow as { value: number }).value = resolved.alpenglow;
    aerial.uAerialZenith.value.copy(u.uZenith!.value as THREE.Color);
    aerial.uAerialHorizon.value.copy(u.uHorizon!.value as THREE.Color);
    aerial.uAerialSunDir.value.copy(sunDir);
    stageDaylight = sun.daylight;
    applyStageFill(resolved, sun);
    skyIrradiance.copy(u.uHorizon!.value as THREE.Color).lerp(u.uZenith!.value as THREE.Color, 0.5);
    (u.uSunDir!.value as THREE.Vector3).copy(sunDir);
    (u.uSunColor!.value as THREE.Color)
      .copy(sunColor)
      .multiplyScalar(SKY_NIGHT_SUN_SCALE + (1 - SKY_NIGHT_SUN_SCALE) * sun.daylight);
    aerial.uAerialSunColor.value.copy(u.uSunColor!.value as THREE.Color);
    const metaProfile = meta?.worldState?.atmosphereProfile;
    const aerialProf = resolveAerialPerspectiveProfile(tuning, resolved.stage, metaProfile);
    const density =
      computeWorldFogDensity(worldSize, resolved.fogDensity, weatherMult) *
      aerialProf.fogDensityScale;
    aerial.uAerialFogDensity.value = density;
    aerial.uAerialHeightFalloff.value = resolved.fogHeightFalloff;
    aerial.uAerialMieHalo.value = resolved.mieHalo;
    aerial.uAerialAlpenglow.value = resolved.alpenglow;
    aerial.uAerialRefY.value = typeof meta?.seaLevel === 'number' ? meta.seaLevel : 0;
    aerial.uAerialMistAltitude.value = resolved.valleyMistAltitude;
    aerial.uAerialMistDensity.value = resolved.valleyMistDensity;
    const sceneUd = scene.userData as {
      __ashfoxStage?: string;
      __ashfoxAtmosphereProfile?: 'modern_urban';
    };
    sceneUd.__ashfoxStage = resolved.stage;
    sceneUd.__ashfoxAtmosphereProfile = metaProfile;
    if (fog) {
      fog.color.copy(u.uHaze!.value as THREE.Color);
      fog.density = density;
    } else fog = new THREE.FogExp2((u.uHaze!.value as THREE.Color).clone(), density);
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
        stateSaved = true;
      }
      if (envRT) {
        scene.environment = envRT.texture;
        scene.environmentIntensity = environmentIntensity;
      }
      scene.background = null;
      scene.fog = fog;
      if (renderer && fog) renderer.setClearColor(fog.color, 1);
    } else if (stateSaved) {
      scene.environment = savedEnv;
      scene.environmentIntensity = savedEnvIntensity;
      scene.background = savedBg;
      scene.fog = savedFog;
      stateSaved = false;
      savedEnv = null;
      savedBg = null;
      savedFog = null;
    }
  };

  return {
    attach(root, camera) {
      worldRoot = root;
      const meta = readWorldAtmoMeta(root);
      sunShafts?.dispose();
      sunShafts = meta?.worldState?.sunShafts?.length
        ? createWorldSunShafts(root, meta.worldState.sunShafts)
        : undefined;
      worldSize = typeof meta?.size === 'number' && meta.size > 0 ? meta.size : 0;
      fog = null;
      lastBakedKey = null;
      applyStage(resolveWorldAtmoStage(meta?.worldState, undefined, tuning, meta?.atmosphere));
      if (camera) ensureCsm(camera);
      bakeEnvironment(true);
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
      sunShafts?.dispose();
      sunShafts = undefined;
      worldRoot = null;
      fog = null;
      envRT?.dispose();
      envRT = null;
      lastBakedKey = null;
      csm?.remove();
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
      skyTime.advance(delta);
      if (delta > 0) {
        wetness.update(delta);
        syncWetnessUniforms(wetnessUniforms, wetness);
      }
      if (worldRoot) getWorldLighting(worldRoot)?.update(camera, delta);
      sunShafts?.update(camera, sunDir, sunColor, shaftWeather);
      if (!camera) return;
      if (!sky.position.equals(camera.position)) sky.position.copy(camera.position);
      ensureCsm(camera);
      if (csm) updateCsmCascades(csm, camera, csmState);
    },
    setStage(plain, opts) {
      if (!attached || !plain) return;
      const weather = opts?.weatherMultiplier ?? 1;
      shaftWeather = 1 / (weather * weather);
      applyStage(plain, weather);
      if (worldRoot && plain.stage) getWorldLighting(worldRoot)?.setStage(plain.stage);
      if (opts?.bake) {
        bakeEnvironment();
        if (enabled) applyEnabled();
      }
    },
    resetStage() {
      if (!attached) return false;
      const meta = readWorldAtmoMeta(worldRoot);
      shaftWeather = 1;
      const stage = resolveWorldAtmoStage(meta?.worldState, undefined, tuning, meta?.atmosphere);
      applyStage(stage, 1);
      if (worldRoot) getWorldLighting(worldRoot)?.setStage(stage.stage);
      bakeEnvironment();
      if (enabled) applyEnabled();
      return true;
    },
    rebake: () => {
      if (attached) {
        bakeEnvironment(true);
        if (enabled) applyEnabled();
      }
    },
    isAttached: () => attached,
    isActive: () => attached && enabled,
    setSkyExposure: (exposure) => {
      if (renderer) renderer.toneMappingExposure = exposure;
    },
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
      ownedShoreTex?.dispose();
      ownedShoreTex = null;
      const packed = packShoreGridTexture(grid);
      if (!packed) {
        wetnessUniforms.uAshfoxShoreMap.value = emptyShoreTex;
        wetnessUniforms.uAshfoxShoreBounds.value.set(0, 0, 0, 0);
        wetnessUniforms.uAshfoxShoreRange.value.set(0, 1, 0, 0);
        return;
      }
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
        skyColor: skyMat.uniforms.uZenith!.value as THREE.Color,
        horizonColor: skyMat.uniforms.uHorizon!.value as THREE.Color,
        fogColor: fog?.color ?? (skyMat.uniforms.uHorizon!.value as THREE.Color),
        fogDensity: attached && enabled && fog ? fog.density : 0,
        skyIrradiance,
        daylight: stageDaylight,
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
