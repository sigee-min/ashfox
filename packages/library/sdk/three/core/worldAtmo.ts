import type { ResolvedCamera } from '../../spec/camera';
import { bindReceiverMask } from './worldSsr';
import * as THREE from 'three';
import { WORLD_ATMO_TUNING, type AtmoTuningSpec } from '../../spec/atmo';
import { LOOK_QUALITY_TIERS, type LookQualitySpec, type LookQualityTier } from '../../spec/look';
import { type WaterTuningSpec } from '../../spec/water';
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
import { threeAdapter, type ThreeCsm } from './adapter';
import { getWorldLighting } from './worldLights';
import type { WorldVolumeLighting } from './worldVolume';
import { refreshWorldTransform, WorldFrameClock } from './worldFrame';
import {
  DEFAULT_ALPENGLOW,
  DEFAULT_CLOUD_ALTITUDE,
  DEFAULT_CLOUD_COVERAGE,
  DEFAULT_FOG_HEIGHT_FALLOFF,
  DEFAULT_MIE_HALO,
  HEMI_DAY_BASE,
  computeCsmSplits,
  computeStageEmissiveGain,
  computeWorldFogDensity,
  computeWorldSunParams,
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
const SKY_NIGHT_SUN_SCALE = 0.2;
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

const SHADOW_EXCLUDE = /water|canopy|vfx|sky|flora|world_leaf_block|horizon|_lod2/i;
const SHADOW_CAST_ROLES = new Set([
  'structure_shell',
  'scatter_solid',
  'terrain_lod0',
  'terrain_lod1',
]);
const CSM_FAR_MOVE_THRESHOLD_M = 0.75;
const CSM_FAR_MOVE_THRESHOLD_SQ = CSM_FAR_MOVE_THRESHOLD_M * CSM_FAR_MOVE_THRESHOLD_M;
interface ActivePostLook {
  readonly receiverPass: { value: boolean };
  readonly atmosphere: WorldAtmosphereWire | undefined;
  readonly camera: ResolvedCamera | undefined;
  readonly volume: WorldVolumeLighting;
  readonly focusSubject: THREE.Vector3 | undefined;
}

const activePostLooks = new WeakMap<THREE.Scene, ActivePostLook>();

/** Post processing shares the active atmosphere's resolved look and exposure. */
export function getActiveWorldPostLook(scene: THREE.Scene): ActivePostLook | undefined {
  return activePostLooks.get(scene);
}
const CSM_ORIGIN = new THREE.Vector3();
const CSM_UP = new THREE.Vector3(0, 1, 0);
const CSM_SNAP_POS = new THREE.Vector3();
const CSM_CAM_POS = new THREE.Vector3();

export interface AshfoxAtmoOptions {
  readonly tuning?: AtmoTuningSpec;
  readonly waterTuning?: WaterTuningSpec;
  readonly wetnessTuning?: WetnessTuningSpec;
  readonly wetnessController?: WetnessController;
  readonly quality?: LookQualityTier;
}

interface AshfoxAerialUniforms {
  readonly uAshfoxReceiverPass: { value: boolean };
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

interface AshfoxLightBakeUniforms {
  readonly uAshfoxBlockLightColor: { value: THREE.Color };
  readonly uAshfoxBlockLightGain: { value: number };
  readonly uAshfoxStageLightScale: { value: number };
}

interface CsmThrottleState {
  frame: number;
  hasPos: boolean;
  poseCached: boolean;
  readonly lastCam: THREE.Vector3;
  readonly lastMatrix: THREE.Matrix4;
  readonly lastProjection: THREE.Matrix4;
  readonly basisDirection: THREE.Vector3;
  readonly lightMatrix: THREE.Matrix4;
  readonly lightInverse: THREE.Matrix4;
  readonly savedPositions: THREE.Vector3[];
  readonly savedTargets: THREE.Vector3[];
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
    uAshfoxReceiverPass: { value: false },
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

function ensureSavedSlots(state: CsmThrottleState, farCount: number): void {
  while (state.savedPositions.length < farCount) {
    state.savedPositions.push(new THREE.Vector3());
    state.savedTargets.push(new THREE.Vector3());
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
  const farCount = Math.max(0, csm.lights.length - 1);
  const odd = (state.frame & 1) === 1;
  state.frame += 1;
  // Reuse snapped transforms when the camera and light direction are unchanged.
  if (state.hasPos && state.poseCached && state.lastMatrix.equals(camera.matrixWorld)) {
    for (let i = 1; i < csm.lights.length; i += 1) csm.lights[i]!.shadow.needsUpdate = odd;
    return;
  }
  ensureSavedSlots(state, farCount);
  if (state.hasPos) {
    for (let i = 0; i < farCount; i += 1) {
      const light = csm.lights[i + 1]!;
      state.savedPositions[i]!.copy(light.position);
      state.savedTargets[i]!.copy(light.target.position);
    }
  }
  csm.update();
  snapCsmLightOrigins(csm, state);
  CSM_CAM_POS.setFromMatrixPosition(camera.matrixWorld);
  const moved =
    !state.hasPos || CSM_CAM_POS.distanceToSquared(state.lastCam) > CSM_FAR_MOVE_THRESHOLD_SQ;
  if (farCount === 0 || odd || moved) {
    for (let i = 1; i < csm.lights.length; i += 1) csm.lights[i]!.shadow.needsUpdate = true;
    state.lastCam.copy(CSM_CAM_POS);
    state.lastMatrix.copy(camera.matrixWorld);
    state.poseCached = true;
    state.hasPos = true;
    return;
  }
  state.poseCached = false;
  for (let i = 0; i < farCount; i += 1) {
    const light = csm.lights[i + 1]!;
    light.shadow.needsUpdate = false;
    light.position.copy(state.savedPositions[i]!);
    light.target.position.copy(state.savedTargets[i]!);
    light.updateMatrixWorld();
    light.target.updateMatrixWorld();
  }
}

/** Independent stills use the same shadow bounds as a newly constructed CSM. */
function setStillCamera(csm: ThreeCsm, camera: THREE.Camera): void {
  const projectionChanged = !csm.camera.projectionMatrix.equals(camera.projectionMatrix);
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
  const skyFrag = `${threeAdapter().shaders.skyHeader(tuning)}${threeAdapter().shaders.worldSkyFrag}`;
  const skyMat = createSkyMaterial(tuning, skyFrag, cloudLayers);
  // Sky radiance and procedural cloud layers are evaluated on this dense angular
  // mesh, not per pixel; only the sharp solar disc remains fragment-evaluated.
  const sky = new THREE.Mesh(new THREE.SphereGeometry(tuning.skyRadius, 256, 128), skyMat);
  sky.name = 'ashfoxWorldSky';
  sky.frustumCulled = false;
  sky.renderOrder = 900;
  const hemi = new THREE.HemisphereLight('#bcd6f5', tuning.hemiGroundCoolHex, HEMI_DAY_BASE);
  hemi.name = 'ashfoxWorldSkyFill';
  const group = new THREE.Group();
  group.name = 'ashfoxWorldAtmosphere';
  group.add(sky, hemi);
  group.visible = false;
  scene.add(group);

  const aerial = createAerialUniforms(tuning);
  skyMat.uniforms.uAshfoxReceiverPass = aerial.uAshfoxReceiverPass;
  const wetnessTuning = options?.wetnessTuning ?? WETNESS_TUNING;
  const wetness =
    options?.wetnessController ?? new WetnessController(DEFAULT_WETNESS_STATE, WETNESS_DYNAMICS);
  const emptyShoreTex = createEmptyShoreTexture();
  let ownedShoreTex: THREE.DataTexture | null = null;
  const wetnessUniforms = createWetnessUniforms(wetnessTuning, emptyShoreTex);
  syncWetnessUniforms(wetnessUniforms, wetness);
  const variantStore = createWetVariantStore();
  const lightBake = createLightBakeUniforms();
  const sunDir = new THREE.Vector3(0, 1, 0);
  const lightDir = new THREE.Vector3(0, 1, 0);
  const sunColor = new THREE.Color('#fff5e4');
  const skyIrradiance = new THREE.Color('#91b9e4');
  const skyBounceColor = new THREE.Color('#70a0ff');
  const groundBounceColor = new THREE.Color('#7a8a52');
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
  let savedExposure: number | null = null;
  const focusSubject = new THREE.Vector3();
  const postLook: ActivePostLook = {
    receiverPass: aerial.uAshfoxReceiverPass,
    get atmosphere() {
      return readWorldAtmoMeta(worldRoot)?.atmosphere;
    },
    get camera() {
      return readWorldAtmoMeta(worldRoot)?.cameraSpawn?.camera;
    },
    get focusSubject() {
      const target = readWorldAtmoMeta(worldRoot)?.cameraSpawn?.target;
      return target && worldRoot
        ? worldRoot.localToWorld(focusSubject.fromArray(target))
        : undefined;
    },
    volume: {
      sunColor,
      lightDir,
      get sunPower() {
        return sunIntensity * stageDaylight;
      },
      get csm() {
        return csm;
      },
      get fogDensity() {
        return aerial.uAerialFogDensity.value;
      },
      get heightFalloff() {
        return aerial.uAerialHeightFalloff.value;
      },
      get referenceHeight() {
        return aerial.uAerialRefY.value;
      },
      forEachPointLight(visitor) {
        if (worldRoot) getWorldLighting(worldRoot)?.forEachPointLight(visitor);
      },
      forEachLight(visitor) {
        if (worldRoot) getWorldLighting(worldRoot)?.forEachHaloLight(visitor);
      },
    },
  };
  let worldRoot: THREE.Object3D | null = null;
  let worldSize = 0;
  const skyTime = skyMat.uniforms.uTime! as WorldFrameClock;
  let sunIntensity = SUN_DAY_BASE;
  let environmentIntensity = SCENE_ENV_BASE;
  const csmState: CsmThrottleState = {
    frame: 0,
    hasPos: false,
    poseCached: false,
    lastCam: new THREE.Vector3(),
    lastMatrix: new THREE.Matrix4(),
    lastProjection: new THREE.Matrix4(),
    basisDirection: new THREE.Vector3(),
    lightMatrix: new THREE.Matrix4(),
    lightInverse: new THREE.Matrix4(),
    savedPositions: [],
    savedTargets: [],
  };

  const bakeEnvironment = (force = false): void => {
    if (!renderer) return;
    // Capture the effective shader inputs and look bounce tints, not the stage label or weather fog.
    // Cloud animation is frozen at a deterministic time in every environment bake.
    const key = JSON.stringify([
      ...Object.entries(skyMat.uniforms)
        .filter(([name]) => name !== 'uTime')
        .map(([name, { value }]) => [
          name,
          value instanceof THREE.Color || value instanceof THREE.Vector3 ? value.toArray() : value,
        ]),
      ['skyBounce', skyBounceColor.toArray()],
      ['groundBounce', groundBounceColor.toArray()],
    ]);
    if (!force && lastBakedKey === key && envRT) return;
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
      envRT = threeAdapter().materialHooks.bakeSkyEnvironment(renderer, envScene);
      lastBakedKey = key;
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
      const names = `${mesh.parent?.name || ''} ${mesh.name} ${mats.map((m) => m?.name || '').join(' ')}`;
      mesh.castShadow = resolveMeshCastShadow(mesh, mats, names);
      mesh.receiveShadow = !mats.some((m) => m?.blending === THREE.AdditiveBlending);
      for (const m of mats) {
        if (!m) continue;
        const std = m as THREE.MeshStandardMaterial;
        if (!std.isMeshStandardMaterial || m.transparent || m.blending === THREE.AdditiveBlending)
          bindReceiverMask(m);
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
    csmState.frame = 0;
    csmState.hasPos = false;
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
      .lerp(skyBounceColor, 0.45)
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
        sun.daylight * 0.25,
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
      csmState.hasPos = false;
    }
    if (sunLight) ensureUnshadowedSun();
  };

  const applyStage = (plain: AshfoxWorldTimeStage, weatherMult = 1): void => {
    const meta = readWorldAtmoMeta(worldRoot);
    const resolved = resolveWorldAtmoStage(
      { timeStages: [plain], defaultStage: meta?.worldState?.defaultStage ?? plain.stage },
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
    (u.uGround!.value as THREE.Color)
      .copy(u.uHaze!.value as THREE.Color)
      .multiplyScalar(SKY_GROUND_SCALE)
      .lerp(groundBounceColor, 0.35 * (0.25 + 0.75 * sun.daylight));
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
      activePostLooks.set(scene, postLook);
      if (!stateSaved) {
        savedEnv = scene.environment;
        savedEnvIntensity = scene.environmentIntensity;
        savedBg = scene.background;
        savedFog = scene.fog;
        savedExposure = renderer ? renderer.toneMappingExposure : null;
        stateSaved = true;
      }
      if (envRT) {
        scene.environment = envRT.texture;
        scene.environmentIntensity = environmentIntensity;
      }
      scene.background = null;
      scene.fog = fog;
      if (renderer && postLook.camera)
        renderer.toneMappingExposure = 2 ** postLook.camera.exposure.targetEv;
      if (renderer && fog) renderer.setClearColor(fog.color, 1);
    } else if (stateSaved) {
      if (activePostLooks.get(scene) === postLook) activePostLooks.delete(scene);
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
      worldRoot = null;
      fog = null;
      envRT?.dispose();
      envRT = null;
      lastBakedKey = null;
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
      skyTime.advance(delta);
      if (delta > 0) {
        wetness.update(delta);
        syncWetnessUniforms(wetnessUniforms, wetness);
      }
      if (worldRoot) getWorldLighting(worldRoot)?.update(camera, delta);
      if (!camera) return;
      if (!sky.position.equals(camera.position)) sky.position.copy(camera.position);
      ensureCsm(camera);
      if (csm) updateCsmCascades(csm, camera, csmState);
    },
    updateStill(camera) {
      if (!attached || !enabled) return;
      if (worldRoot) getWorldLighting(worldRoot)?.reset();
      if (csm) {
        setStillCamera(csm, camera);
        csmState.lastProjection.copy(camera.projectionMatrix);
      }
      csmState.hasPos = false;
      this.update(camera, 0);
    },
    setStage(plain, opts) {
      if (!attached || !plain) return;
      const weather = opts?.weatherMultiplier ?? 1;
      applyStage(plain, weather);
      if (worldRoot && plain.stage) getWorldLighting(worldRoot)?.setStage(plain.stage);
      syncVariantEmissive(variantStore);
      if (opts?.bake) {
        bakeEnvironment();
        if (enabled) applyEnabled();
      }
    },
    resetStage() {
      if (!attached) return false;
      const meta = readWorldAtmoMeta(worldRoot);
      const stage = resolveWorldAtmoStage(meta?.worldState, undefined, tuning, meta?.atmosphere);
      applyStage(stage, 1);
      if (worldRoot) getWorldLighting(worldRoot)?.setStage(stage.stage);
      syncVariantEmissive(variantStore);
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
