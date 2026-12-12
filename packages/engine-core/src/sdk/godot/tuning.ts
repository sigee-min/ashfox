import {
  DEFAULT_ASHFOX_SETTINGS,
  WORLD_ATMO_TUNING,
  WORLD_WATER_TUNING,
  formatShaderFloat,
} from '../../settings';
import { VFX_BURST_MATERIAL_PREFIX, VFX_ELEMENT_MATERIAL_PREFIX } from '../../vfx/blendRuntime';
import { VFX_RUNTIME_BLEND } from '../../../../../library/sdk/spec/vfx';
import { SCATTER_WET_PROBE_Y, WETNESS_TUNING } from '../../../../../library/sdk/spec/wetness';
import {
  ENCOUNTER_SEED_MIX,
  ENCOUNTER_XORSHIFT,
  EQUIP_ALIGNMENT_ANCHORS,
  OFFHAND_IK_CHAINS,
  OFFHAND_IK_GRIP_ANCHOR,
} from '../../../../../library/sdk/spec/runtime';

// #1178 owns migration of this renderer to SSR.
const STAGED_GODOT_PLANAR_DETAIL_LAYER = 1;
const STAGED_GODOT_PLANAR_VALID_MIN_M = 0.15;
const STAGED_GODOT_PLANAR_VALID_MAX_M = 0.55;
const STAGED_GODOT_PLANAR_DISTORT = 0.042;
const STAGED_GODOT_PLANAR_MAX_FAR_M = 220;
const STAGED_GODOT_PLANAR_MAX_RES_PX = 512;
const STAGED_GODOT_PLANAR_MICRO_PROP_RADIUS_M = 1.25;

const T = WORLD_WATER_TUNING;
const A = WORLD_ATMO_TUNING;
const W = WETNESS_TUNING;
const f = formatShaderFloat;

// #697: preserve emitted post settings until this SDK adopts the resolved look.
const STAGED_GODOT_POST_BLOOM_STRENGTH = 0.14;
const STAGED_GODOT_POST_BLOOM_THRESHOLD = 1.25;
const STAGED_GODOT_POST_EXPOSURE = 0.98;
const STAGED_GODOT_POST_CONTRAST = 1.08;
const STAGED_GODOT_POST_SATURATION = 1.052;

const gdDefineBlock = (pairs: readonly (readonly [string, string])[]): string =>
  pairs.map(([k, v]) => `#define ${k} ${v}`).join('\n');

export const buildGodotSkyDefines = (): string =>
  gdDefineBlock([['ASHFOX_SKY_CLOUD_COVERAGE', '0.32']]);

type DefinePair = readonly [string, string];

/** #361 spec water optics (Beer-Lambert, scatter, Fresnel, alpha floor, GGX roughness). */
const godotWaterOpticsDefines = (): readonly DefinePair[] => [
  ['ASHFOX_WATER_FRESNEL_MAX', f(T.fresnelMax)],
  ['ASHFOX_WATER_MIN_ALPHA', f(T.minSurfaceAlpha)],
  ['ASHFOX_WATER_ROUGHNESS', f(T.roughness)],
  ['ASHFOX_WATER_EXTINCTION', T.extinctionPerMeter.map(f).join(', ')],
  ['ASHFOX_WATER_MARINE_EXTINCTION', T.marineExtinctionPerMeter.map(f).join(', ')],
  ['ASHFOX_WATER_SHALLOW_SCATTER', T.shallowScatter.map(f).join(', ')],
  ['ASHFOX_WATER_DEEP_SCATTER', T.deepScatter.map(f).join(', ')],
  ['ASHFOX_WATER_SSS_TINT', T.sssTint.map(f).join(', ')],
];

export const buildGodotWaterDefines = (): string => {
  const w = DEFAULT_ASHFOX_SETTINGS.water;
  return gdDefineBlock([
    ['ASHFOX_WATER_FLOW_SPEED', w.flowSpeed.toFixed(2)],
    ['ASHFOX_WATER_CLARITY', w.clarity.toFixed(2)],
    ['ASHFOX_WATER_WAVE_HEIGHT', w.waveHeight.toFixed(2)],
    ['ASHFOX_WATER_REFRACTION', w.refraction.toFixed(2)],
    ['ASHFOX_WATER_FOAM_STRENGTH', w.foamStrength.toFixed(2)],
    ['ASHFOX_WATER_CAUSTICS_STRENGTH', w.causticsStrength.toFixed(2)],
    ['ASHFOX_WATER_GOD_RAY_STRENGTH', w.godRayStrength.toFixed(2)],
    ['ASHFOX_WATER_UNDERWATER_CLARITY', w.underwaterClarity.toFixed(2)],
    ['ASHFOX_WATER_FLOW_PHASE_RATE', f(T.flowPhaseRate)],
    ['ASHFOX_WATER_FLOW_ALONG_FREQ', f(T.flowAlongFreq)],
    ['ASHFOX_WATER_FLOW_ACROSS_FREQ', f(T.flowAcrossFreq)],
    ['ASHFOX_WATER_FLOW_STRIDE_M', f(T.flowStrideMeters)],
    ['ASHFOX_WATER_TOKSVIG_DIST_M', f(T.toksvigDistMeters)],
    ['ASHFOX_WATER_FALL_VERT_MIN', f(T.fallVertMin)],
    ['ASHFOX_WATER_FALL_VERT_MAX', f(T.fallVertMax)],
    ['ASHFOX_WATER_DEFAULT_CAUSTICS', f(T.defaultCausticsStrength)],
    ['ASHFOX_WATER_DEFAULT_GOD_RAYS', f(T.defaultGodRayStrength)],
    ['ASHFOX_WATER_FRESNEL_F0', f(T.fresnelF0)],
    ...godotWaterOpticsDefines(),
    ['ASHFOX_WATER_PLANAR_VALID_MIN_M', f(STAGED_GODOT_PLANAR_VALID_MIN_M)],
    ['ASHFOX_WATER_PLANAR_VALID_MAX_M', f(STAGED_GODOT_PLANAR_VALID_MAX_M)],
    ['ASHFOX_WATER_PLANAR_REFL_DISTORT', f(STAGED_GODOT_PLANAR_DISTORT)],
    ['ASHFOX_WATER_DEFAULT_CLARITY', f(T.defaultClarity)],
    ['ASHFOX_WATER_TOKSVIG_ROUGHNESS_GAIN', f(T.toksvigRoughnessGain)],
    ['ASHFOX_WATER_STREAK_ALONG_FREQ', f(T.streakAlongFreq)],
    ['ASHFOX_WATER_STREAK_ACROSS_FREQ', f(T.streakAcrossFreq)],
    ['ASHFOX_WATER_STREAK_HIGHLIGHT_GAIN', f(T.streakHighlightGain)],
    ['ASHFOX_WATER_RAPIDS_SLOPE_MIN', f(T.rapidsSlopeMin)],
    ['ASHFOX_WATER_RAPIDS_SLOPE_MAX', f(T.rapidsSlopeMax)],
    ['ASHFOX_WATER_RAPIDS_FLOW_MIN', f(T.rapidsFlowMin)],
    ['ASHFOX_WATER_RAPIDS_FLOW_MAX', f(T.rapidsFlowMax)],
    ['ASHFOX_WATER_RAPIDS_MACRO_FREQ', f(T.rapidsMacroFreq)],
    ['ASHFOX_WATER_RAPIDS_DETAIL_FREQ', f(T.rapidsDetailFreq)],
    ['ASHFOX_WATER_RAPIDS_THRESHOLD_MIN', f(T.rapidsThresholdMin)],
    ['ASHFOX_WATER_RAPIDS_THRESHOLD_MAX', f(T.rapidsThresholdMax)],
    ['ASHFOX_WATER_CONTACT_FOAM_DEPTH_M', f(T.contactFoamDepthM)],
    ['ASHFOX_WATER_DEFAULT_FOAM', f(T.defaultFoamStrength)],
    ['ASHFOX_WATER_FOAM_COLOR', T.foamColor.map(f).join(', ')],
    ['ASHFOX_WATER_CASCADE_ALPHA_MIN', f(T.cascadeCoreAlphaMin)],
    ['ASHFOX_WATER_CASCADE_ALPHA_MAX', f(T.cascadeCoreAlphaMax)],
    ['ASHFOX_WATER_SNELL_CRIT_LO', f(T.snellCritCos - 0.05)],
    ['ASHFOX_WATER_SNELL_CRIT_HI', f(T.snellCritCos + 0.05)],
    ['ASHFOX_WATER_SNELL_CRIT_COS', f(T.snellCritCos)],
    ['ASHFOX_WATER_UW_TINT', T.underwaterTint.map(f).join(', ')],
    ['ASHFOX_WATER_UW_EXT', T.underwaterExtinction.map(f).join(', ')],
    ['ASHFOX_AERIAL_NEAR_M', f(A.aerialNearMeters)],
    ['ASHFOX_AERIAL_MID_M', f(A.aerialMidMeters)],
    ['ASHFOX_AERIAL_FAR_M', f(A.aerialFarMeters)],
    ['ASHFOX_AERIAL_RAYLEIGH_GAIN', f(A.aerialRayleighGain)],
    ['ASHFOX_AERIAL_MIE_GAIN', f(A.aerialMieGain)],
    ['ASHFOX_WATER_BLOOM_SAFE_MAX_LUM', f(T.bloomSafeMaxLum)],
    ['ASHFOX_WET_DRY_CUTOFF', f(W.skyExposureDryCutoff)],
    ['ASHFOX_WET_RIPPLE_FREQ', f(W.rippleFrequency)],
    ['ASHFOX_WET_RIPPLE_SPEED', f(W.rippleSpeed)],
  ]);
};

export const buildGodotWetnessDefines = (): string =>
  gdDefineBlock([
    ['ASHFOX_WET_POROSITY_DARKEN', f(W.porosityDarkening)],
    ['ASHFOX_WET_ROUGHNESS_DROP', f(W.roughnessDrop)],
    ['ASHFOX_WET_MIN_ROUGHNESS', f(W.minWetRoughness)],
    ['ASHFOX_WET_NORMAL_FLATTEN', f(W.normalFlatten)],
    ['ASHFOX_WET_RIPPLE_FREQ', f(W.rippleFrequency)],
    ['ASHFOX_WET_RIPPLE_SPEED', f(W.rippleSpeed)],
    ['ASHFOX_WET_VERTICAL_SHEEN', f(W.verticalSheenGain)],
    ['ASHFOX_WET_DRY_CUTOFF', f(W.skyExposureDryCutoff)],
  ]);

export const buildGodotTerrainArrDefines = (): string =>
  gdDefineBlock([
    ['ASHFOX_POM_HEIGHT_SCALE', f(T.pomHeightScale)],
    ['ASHFOX_POM_FADE_START_M', f(T.pomFadeStartM)],
    ['ASHFOX_POM_FADE_END_M', f(T.pomFadeEndM)],
    ['ASHFOX_POM_MID_TIER_MAX_M', f(T.pomMidTierMaxM)],
  ]) + `\n${buildGodotWetnessDefines()}`;

export const buildGodotRuntimeTuningConsts = (): string => {
  const [xa, xb, xc] = ENCOUNTER_XORSHIFT;
  const blendEntries = Object.entries(VFX_RUNTIME_BLEND)
    .map(([mode, b]) => `"${mode}": BaseMaterial3D.${b.godot}`)
    .join(', ');
  const uwTint = T.underwaterTint.map(f).join(', ');
  return [
    `const VFX_BLEND_MODES := { ${blendEntries} }`,
    `const ASHFOX_VFX_ELEMENT_PREFIX := ${JSON.stringify(VFX_ELEMENT_MATERIAL_PREFIX)}`,
    `const ASHFOX_VFX_BURST_PREFIX := ${JSON.stringify(VFX_BURST_MATERIAL_PREFIX)}`,
    `const ASHFOX_WATER_DEFAULT_FLOW_UPDATE_SPEED := ${0.08 * DEFAULT_ASHFOX_SETTINGS.water.flowSpeed}`,
    `const ASHFOX_REFL_DETAIL_MASK: int = 1 << ${STAGED_GODOT_PLANAR_DETAIL_LAYER}`,
    `const ASHFOX_REFL_MAX_FAR_M: float = ${f(STAGED_GODOT_PLANAR_MAX_FAR_M)}`,
    `const ASHFOX_REFL_MAX_RES_PX: int = ${STAGED_GODOT_PLANAR_MAX_RES_PX}`,
    `const ASHFOX_REFL_MICRO_PROP_RADIUS_M: float = ${f(STAGED_GODOT_PLANAR_MICRO_PROP_RADIUS_M)}`,
    `const ASHFOX_POM_SCALE: float = ${f(T.pomHeightScale)}`,
    `const ASHFOX_POM_FADE_END_M: float = ${f(T.pomFadeEndM)}`,
    `const ASHFOX_ATMO_FALLBACK_SUN_EL_DEG: float = ${f(A.fallbackSunElevationDeg)}`,
    `const ASHFOX_ATMO_FALLBACK_SUN_AZ_DEG: float = ${f(A.fallbackSunAzimuthDeg)}`,
    `const ASHFOX_ATMO_FALLBACK_SKY_COLOR := ${JSON.stringify(A.fallbackSkyColor)}`,
    `const ASHFOX_ATMO_FALLBACK_HORIZON_COLOR := ${JSON.stringify(A.fallbackHorizonColor)}`,
    `const ASHFOX_ATMO_FALLBACK_FOG_COLOR := ${JSON.stringify(A.fallbackFogColor)}`,
    `const ASHFOX_ATMO_FALLBACK_FOG_DENSITY: float = ${f(A.fallbackFogDensity)}`,
    `const ASHFOX_ATMO_BLOOM_STRENGTH: float = ${f(STAGED_GODOT_POST_BLOOM_STRENGTH)}`,
    `const ASHFOX_ATMO_BLOOM_THRESHOLD: float = ${f(STAGED_GODOT_POST_BLOOM_THRESHOLD)}`,
    `const ASHFOX_ATMO_ACES_EXPOSURE: float = ${f(STAGED_GODOT_POST_EXPOSURE)}`,
    `const ASHFOX_ATMO_GRADE_CONTRAST: float = ${f(STAGED_GODOT_POST_CONTRAST)}`,
    `const ASHFOX_ATMO_GRADE_SATURATION: float = ${f(STAGED_GODOT_POST_SATURATION)}`,
    `const ASHFOX_ATMO_CSM_MAX_FAR: float = 145.0`,
    `const ASHFOX_ATMO_SUN_NIGHT_INTENSITY: float = 0.48`,
    `const ASHFOX_ATMO_SUN_DAY_INTENSITY: float = 2.85`,
    `const ASHFOX_ATMO_CLOUD_COVERAGE: float = 0.32`,
    `const ASHFOX_UW_TINT_COLOR := Color(${uwTint})`,
    `const ASHFOX_ENCOUNTER_SEED_MIX: int = 0x${ENCOUNTER_SEED_MIX.toString(16).toUpperCase()}`,
    `const ASHFOX_ENCOUNTER_XA: int = ${xa}`,
    `const ASHFOX_ENCOUNTER_XB: int = ${xb}`,
    `const ASHFOX_ENCOUNTER_XC: int = ${xc}`,
    `const ASHFOX_SCATTER_WET_PROBE_Y: float = ${f(SCATTER_WET_PROBE_Y)}`,
    `const ASHFOX_WET_SATURATION_RAIN: float = ${f(W.wetSaturationRain)}`,
    `const ASHFOX_WET_PUDDLE_THRESHOLD: float = ${f(W.puddleThreshold)}`,
    `const ASHFOX_WET_PUDDLE_MAX_COVERAGE: float = ${f(W.puddleMaxCoverage)}`,
    `const ASHFOX_WET_RAIN_RAMP_SEC: float = ${f(W.rainRampSec)}`,
    `const ASHFOX_WET_WETTING_SEC: float = ${f(W.wettingSec)}`,
    `const ASHFOX_WET_DRYING_SEC: float = ${f(W.dryingSec)}`,
    `const ASHFOX_WET_PUDDLE_FILL_SEC: float = ${f(W.puddleFillSec)}`,
    `const ASHFOX_WET_PUDDLE_DRAIN_SEC: float = ${f(W.puddleDrainSec)}`,
  ].join('\n');
};

/** `ashfox_actor.gd` offhand IK grip anchor and chain dictionaries projected from the spec. */
export const buildGodotOffhandIkConsts = (): string =>
  [
    `const OFFHAND_IK_GRIP := ${JSON.stringify(OFFHAND_IK_GRIP_ANCHOR)}`,
    `const OFFHAND_IK_CHAINS := ${JSON.stringify(OFFHAND_IK_CHAINS)}`,
    `const EQUIP_ALIGNMENT_ANCHORS := ${JSON.stringify(EQUIP_ALIGNMENT_ANCHORS)}`,
  ].join('\n');
