import { WETNESS_TUNING } from '../../../library/sdk/spec/wetness';
import {
  DEFAULT_ASHFOX_SETTINGS,
  WORLD_ATMO_TUNING,
  WORLD_WATER_TUNING,
  formatShaderFloat as f,
} from '../settings';

const T = WORLD_WATER_TUNING;
export const NATIVE_AERIAL_FAR_M = 860;
const A = WORLD_ATMO_TUNING;
const W = WETNESS_TUNING;

type Target = 'unity' | 'godot';
type Binding = readonly [name: string, value: string, godotName?: string];
export const shaderDefines = (target: Target, bindings: readonly Binding[]) => {
  const indent = target === 'unity' ? '            ' : '';
  return bindings
    .map(([key, value, gd = key]) => {
      const name = target === 'unity' ? key : gd;
      return `${indent}#define ASHFOX_${name} ${value}`;
    })
    .join('\n');
};

const rgb = (channels: readonly number[]) => channels.map(f).join(', ');
const subterraneanLimits = [
  ['SUB_MAX_OPENINGS', '32'],
  ['SUB_MAX_ZONES', '16'],
] as const;
const aerialRange = [
  ['AERIAL_MID_M', f(A.aerialMidMeters)],
  ['AERIAL_FAR_M', f(NATIVE_AERIAL_FAR_M)],
] as const;
const ripple = [
  ['WET_RIPPLE_FREQ', f(W.rippleFrequency)],
  ['WET_RIPPLE_SPEED', f(W.rippleSpeed)],
] as const;
const cutoff: Binding = ['WET_DRY_CUTOFF', f(W.skyExposureDryCutoff)];
const toksvig: Binding = ['TOKSVIG_DIST_M', f(T.toksvigDistMeters), 'WATER_TOKSVIG_DIST_M'];
const roughness: Binding = ['WATER_ROUGHNESS', f(T.roughness)];
export const wetnessBindings: readonly Binding[] = [
  ['WET_POROSITY_DARKEN', f(W.porosityDarkening)],
  ['WET_ROUGHNESS_DROP', f(W.roughnessDrop)],
  ['WET_MIN_ROUGHNESS', f(W.minWetRoughness)],
  ['WET_NORMAL_FLATTEN', f(W.normalFlatten)],
  ...ripple,
  ['WET_VERTICAL_SHEEN', f(W.verticalSheenGain)],
  cutoff,
];

const w = DEFAULT_ASHFOX_SETTINGS.water;
const surfaceDefaults: readonly Binding[] = [
  ...subterraneanLimits,
  ['WATER_FLOW_SPEED', w.flowSpeed.toFixed(2)],
  ['WATER_WAVE_HEIGHT', w.waveHeight.toFixed(2)],
  ['WATER_CHOPPINESS', f(0.35)],
  toksvig,
  roughness,
];
export const godotSurfaceConstants = surfaceDefaults.map(
  ([key, value, godot = key]) => 'const ASHFOX_' + godot + ' := ' + value,
);
export const godotTerrainBindings = [...subterraneanLimits, ...aerialRange];
const defaults: readonly Binding[] = [
  ...surfaceDefaults,
  ['WATER_CLARITY', w.clarity.toFixed(2)],
  ['WATER_REFRACTION', w.refraction.toFixed(2)],
  ['WATER_FOAM_STRENGTH', w.foamStrength.toFixed(2)],
  ['WATER_CAUSTICS_STRENGTH', w.causticsStrength.toFixed(2)],
  ['WATER_GOD_RAY_STRENGTH', w.godRayStrength.toFixed(2)],
  ['WATER_UNDERWATER_CLARITY', w.underwaterClarity.toFixed(2)],
];
export const wetnessDefines = (target: Target) => shaderDefines(target, wetnessBindings);
export const waterDefines = (target: Target) =>
  shaderDefines(target, [
    ...(target === 'godot' ? defaults : []),
    ['WATER_UV_METRES', f(T.uvMetres)],
    ['FLOW_PHASE_RATE', f(T.flowPhaseRate), 'WATER_FLOW_PHASE_RATE'],
    ['FLOW_ALONG_FREQ', f(T.flowAlongFreq), 'WATER_FLOW_ALONG_FREQ'],
    ['FLOW_ACROSS_FREQ', f(T.flowAcrossFreq), 'WATER_FLOW_ACROSS_FREQ'],
    ['FLOW_STRIDE_M', f(T.flowStrideMeters), 'WATER_FLOW_STRIDE_M'],
    ...(target === 'unity' ? [toksvig] : []),
    ['FALL_VERT_MIN', f(T.fallVertMin), 'WATER_FALL_VERT_MIN'],
    ['FALL_VERT_MAX', f(T.fallVertMax), 'WATER_FALL_VERT_MAX'],
    ['DEFAULT_CAUSTICS_STRENGTH', f(T.defaultCausticsStrength), 'WATER_DEFAULT_CAUSTICS'],
    ['DEFAULT_GOD_RAY_STRENGTH', f(T.defaultGodRayStrength), 'WATER_DEFAULT_GOD_RAYS'],
    ['FRESNEL_F0', f(T.fresnelF0), 'WATER_FRESNEL_F0'],
    ['FRESNEL_MAX', f(T.fresnelMax), 'WATER_FRESNEL_MAX'],
    ['WATER_MIN_ALPHA', f(T.minSurfaceAlpha)],
    ...(target === 'unity' ? [roughness] : []),
    ['WATER_EXTINCTION_RGB', rgb(T.extinctionPerMeter), 'WATER_EXTINCTION'],
    ['WATER_MARINE_EXTINCTION_RGB', rgb(T.marineExtinctionPerMeter), 'WATER_MARINE_EXTINCTION'],
    ['WATER_SHALLOW_SCATTER_RGB', rgb(T.shallowScatter), 'WATER_SHALLOW_SCATTER'],
    ['WATER_DEEP_SCATTER_RGB', rgb(T.deepScatter), 'WATER_DEEP_SCATTER'],
    ['WATER_SSS_TINT_RGB', rgb(T.sssTint), 'WATER_SSS_TINT'],
    ['DEFAULT_CLARITY', f(T.defaultClarity), 'WATER_DEFAULT_CLARITY'],
    ['TOKSVIG_ROUGHNESS_GAIN', f(T.toksvigRoughnessGain), 'WATER_TOKSVIG_ROUGHNESS_GAIN'],
    ['STREAK_ALONG_FREQ', f(T.streakAlongFreq), 'WATER_STREAK_ALONG_FREQ'],
    ['STREAK_ACROSS_FREQ', f(T.streakAcrossFreq), 'WATER_STREAK_ACROSS_FREQ'],
    ['STREAK_HIGHLIGHT_GAIN', f(T.streakHighlightGain), 'WATER_STREAK_HIGHLIGHT_GAIN'],
    ['RAPIDS_SLOPE_MIN', f(T.rapidsSlopeMin), 'WATER_RAPIDS_SLOPE_MIN'],
    ['RAPIDS_SLOPE_MAX', f(T.rapidsSlopeMax), 'WATER_RAPIDS_SLOPE_MAX'],
    ['RAPIDS_FLOW_MIN', f(T.rapidsFlowMin), 'WATER_RAPIDS_FLOW_MIN'],
    ['RAPIDS_FLOW_MAX', f(T.rapidsFlowMax), 'WATER_RAPIDS_FLOW_MAX'],
    ['RAPIDS_MACRO_FREQ', f(T.rapidsMacroFreq), 'WATER_RAPIDS_MACRO_FREQ'],
    ['RAPIDS_DETAIL_FREQ', f(T.rapidsDetailFreq), 'WATER_RAPIDS_DETAIL_FREQ'],
    ['RAPIDS_THRESHOLD_MIN', f(T.rapidsThresholdMin), 'WATER_RAPIDS_THRESHOLD_MIN'],
    ['RAPIDS_THRESHOLD_MAX', f(T.rapidsThresholdMax), 'WATER_RAPIDS_THRESHOLD_MAX'],
    ['CONTACT_FOAM_DEPTH_M', f(T.contactFoamDepthM), 'WATER_CONTACT_FOAM_DEPTH_M'],
    ['DEFAULT_FOAM_STRENGTH', f(T.defaultFoamStrength), 'WATER_DEFAULT_FOAM'],
    ['FOAM_RGB', rgb(T.foamColor), 'WATER_FOAM_COLOR'],
    ['CASCADE_CORE_ALPHA_MIN', f(T.cascadeCoreAlphaMin), 'WATER_CASCADE_ALPHA_MIN'],
    ['CASCADE_CORE_ALPHA_MAX', f(T.cascadeCoreAlphaMax), 'WATER_CASCADE_ALPHA_MAX'],
    ['SNELL_CRIT_MIN', f(T.snellCritCos - 0.05), 'WATER_SNELL_CRIT_LO'],
    ['SNELL_CRIT_MAX', f(T.snellCritCos + 0.05), 'WATER_SNELL_CRIT_HI'],
    ['SNELL_CRIT_COS', f(T.snellCritCos), 'WATER_SNELL_CRIT_COS'],
    ['UW_TINT_RGB', rgb(T.underwaterTint), 'WATER_UW_TINT'],
    ['UW_EXT_RGB', rgb(T.underwaterExtinction), 'WATER_UW_EXT'],
    ['AERIAL_NEAR_M', f(A.aerialNearMeters)],
    ...aerialRange,
    ['AERIAL_RAYLEIGH_GAIN', f(0.88)],
    ['AERIAL_MIE_GAIN', f(0.28)],
    ['BLOOM_SAFE_MAX_LUM', f(T.bloomSafeMaxLum), 'WATER_BLOOM_SAFE_MAX_LUM'],
    cutoff,
    ...ripple,
  ]);
