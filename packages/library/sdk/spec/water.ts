import type { WorldLightBakeSpec } from './worldManifest.ts';

type LinearRgb = readonly [number, number, number];
const rgb = (r: number, g: number, b: number): LinearRgb => Object.freeze([r, g, b]);

export type WaterPresetId = string;

/** Closed water-body kind taxonomy used by derivation rules and `ResolvedWater`. */
export const WATER_BODY_KINDS = [
  'river',
  'stream',
  'lake',
  'pond',
  'ocean',
  'waterfall',
  'fountain',
  'canal',
] as const;
export type WaterBodyKind = (typeof WATER_BODY_KINDS)[number];

/** Closed foam surface styles carried on `ResolvedWater`. */
export const WATER_FOAM_STYLES = ['none', 'contact', 'surf', 'rapids'] as const;
export type WaterFoamStyle = (typeof WATER_FOAM_STYLES)[number];

/** Three.js layer index dedicated to water composite rendering (`1 << 2`). */
export const ASHFOX_WATER_COMPOSITE_LAYER = 2;

/**
 * Single cross-engine tuning authority for water look, flow, and restrained foam
 * across Three.js GLSL, Unity HLSL, Godot GDShader, glTF water look, and landing viewer.
 */
const WATER_TUNING_DATA = {
  defaultFlowSpeed: 1.0,
  defaultClarity: 0.7,
  defaultWaveHeight: 1.0,
  defaultRefraction: 0.5,
  defaultFoamStrength: 0.65,
  defaultCausticsStrength: 0.45,
  defaultGodRayStrength: 0.35,
  defaultUnderwaterClarity: 0.75,
  ior: 1.33,
  uvMetres: 8,
  ripplePx: 128,
  normalScale: 0.45,
  roughness: 0.06,
  baseColor: rgb(0.033, 0.171, 0.262),
  baseAlphaFallback: 0.78,
  shoreFoamMaxDepth: 0.06,
  shoreMacroFreq: 6.5,
  shoreDetailFreq: 15.5,
  shoreThresholdMin: 0.56,
  shoreThresholdMax: 0.84,
  shorePulseAmp: 0.06,
  shoreEdgeBias: 0.14,
  rapidsSlopeMin: 0.22,
  rapidsSlopeMax: 0.65,
  rapidsFlowMin: 1.52,
  rapidsFlowMax: 2.45,
  rapidsMacroFreq: 6.5,
  rapidsDetailFreq: 13.5,
  rapidsThresholdMin: 0.6,
  rapidsThresholdMax: 0.86,
  fallVertMin: 0.5,
  fallVertMax: 0.85,
  fallBaseWeight: 0.2,
  fallStreakWeight: 0.45,
  foamColor: rgb(0.88, 0.94, 0.98),
  peakFoamOpacity: 0.28,
  foamAlphaBoostMax: 0.42,
  streakHighlightGain: 0.1,
  flowStrideMeters: 7.0,
  flowPhaseRate: 0.16,
  flowAlongFreq: 0.32,
  flowAcrossFreq: 1.85,
  streakAlongFreq: 0.22,
  streakAcrossFreq: 2.4,
  fresnelF0: 0.02, // Schlick normal-incidence reflectance of air/water (IOR 1.33)
  fresnelMax: 0.96, // Grazing Schlick reflectance ceiling (no artificial 0.72 cap)
  minSurfaceAlpha: 0.06, // Alpha floor keeping clear shallows transparent over the bed
  extinctionPerMeter: rgb(0.62, 0.28, 0.24),
  marineExtinctionPerMeter: rgb(0.48, 0.072, 0.032),
  shallowScatter: rgb(0.06, 0.052, 0.03),
  deepScatter: rgb(0.004, 0.012, 0.03),
  sssTint: rgb(0.05, 0.085, 0.075),
  contactFoamDepthM: 0.38,
  cascadeThicknessM: 0.18,
  boilApronMeters: 0.9,
  cascadeCoreAlphaMin: 0.54,
  cascadeCoreAlphaMax: 0.66,
  bloomSafeMaxLum: 1.18,
  snellCritCos: 0.6614,
  underwaterExtinction: rgb(0.22, 0.065, 0.038),
  underwaterTint: rgb(0.025, 0.19, 0.27),
  toksvigDistMeters: 38.0,
  toksvigRoughnessGain: 0.28,
  pomFadeStartM: 5.0,
  pomFadeEndM: 10.0,
  pomMidTierMaxM: 120.0,
  pomHeightScale: 0.035,
};

export const WORLD_WATER_TUNING: Readonly<typeof WATER_TUNING_DATA> =
  Object.freeze(WATER_TUNING_DATA);

/** Canonical engine-agnostic water tuning contract (Layer 1 spec SSOT). */
export type WaterTuningSpec = typeof WORLD_WATER_TUNING;

/** Default per-world water look settings derived from {@link WORLD_WATER_TUNING}. */
export const WORLD_WATER_DEFAULT_SETTINGS = Object.freeze({
  flowSpeed: WORLD_WATER_TUNING.defaultFlowSpeed,
  clarity: WORLD_WATER_TUNING.defaultClarity,
  waveHeight: WORLD_WATER_TUNING.defaultWaveHeight,
  refraction: WORLD_WATER_TUNING.defaultRefraction,
  foamStrength: WORLD_WATER_TUNING.defaultFoamStrength,
  causticsStrength: WORLD_WATER_TUNING.defaultCausticsStrength,
  godRayStrength: WORLD_WATER_TUNING.defaultGodRayStrength,
  underwaterClarity: WORLD_WATER_TUNING.defaultUnderwaterClarity,
});

export type WaterShaderValue = number | LinearRgb;

/** Canonical cross-engine water shader constants derived once from {@link WaterTuningSpec}. */
export function waterShaderValues(t: WaterTuningSpec = WORLD_WATER_TUNING) {
  return {
    WATER_UV_METRES: t.uvMetres,
    FLOW_PHASE_RATE: t.flowPhaseRate,
    FLOW_ALONG_FREQ: t.flowAlongFreq,
    FLOW_ACROSS_FREQ: t.flowAcrossFreq,
    FLOW_STRIDE_M: t.flowStrideMeters,
    TOKSVIG_DIST_M: t.toksvigDistMeters,
    FALL_VERT_MIN: t.fallVertMin,
    FALL_VERT_MAX: t.fallVertMax,
    DEFAULT_CAUSTICS_STRENGTH: t.defaultCausticsStrength,
    DEFAULT_GOD_RAY_STRENGTH: t.defaultGodRayStrength,
    FRESNEL_F0: t.fresnelF0,
    FRESNEL_MAX: t.fresnelMax,
    WATER_MIN_ALPHA: t.minSurfaceAlpha,
    WATER_ROUGHNESS: t.roughness,
    WATER_EXTINCTION_RGB: t.extinctionPerMeter,
    WATER_MARINE_EXTINCTION_RGB: t.marineExtinctionPerMeter,
    WATER_SHALLOW_SCATTER_RGB: t.shallowScatter,
    WATER_DEEP_SCATTER_RGB: t.deepScatter,
    WATER_SSS_TINT_RGB: t.sssTint,
    DEFAULT_CLARITY: t.defaultClarity,
    TOKSVIG_ROUGHNESS_GAIN: t.toksvigRoughnessGain,
    STREAK_ALONG_FREQ: t.streakAlongFreq,
    STREAK_ACROSS_FREQ: t.streakAcrossFreq,
    STREAK_HIGHLIGHT_GAIN: t.streakHighlightGain,
    RAPIDS_SLOPE_MIN: t.rapidsSlopeMin,
    RAPIDS_SLOPE_MAX: t.rapidsSlopeMax,
    RAPIDS_FLOW_MIN: t.rapidsFlowMin,
    RAPIDS_FLOW_MAX: t.rapidsFlowMax,
    RAPIDS_MACRO_FREQ: t.rapidsMacroFreq,
    RAPIDS_DETAIL_FREQ: t.rapidsDetailFreq,
    RAPIDS_THRESHOLD_MIN: t.rapidsThresholdMin,
    RAPIDS_THRESHOLD_MAX: t.rapidsThresholdMax,
    CONTACT_FOAM_DEPTH_M: t.contactFoamDepthM,
    DEFAULT_FOAM_STRENGTH: t.defaultFoamStrength,
    FOAM_RGB: t.foamColor,
    CASCADE_CORE_ALPHA_MIN: t.cascadeCoreAlphaMin,
    CASCADE_CORE_ALPHA_MAX: t.cascadeCoreAlphaMax,
    SNELL_CRIT_MIN: t.snellCritCos - 0.05,
    SNELL_CRIT_MAX: t.snellCritCos + 0.05,
    SNELL_CRIT_COS: t.snellCritCos,
    UW_TINT_RGB: t.underwaterTint,
    UW_EXT_RGB: t.underwaterExtinction,
    BLOOM_SAFE_MAX_LUM: t.bloomSafeMaxLum,
  } as const;
}

export type WaterShaderKey = keyof ReturnType<typeof waterShaderValues>;

/** Shared tint and block-light range derivations for Three, Godot and Unity light-bake shaders. */
export function deriveLightBakeRanges(bake: WorldLightBakeSpec) {
  const tintTop = Math.max(0, bake.tintLevels - 1);
  const blockRange = Math.max(1, bake.blockLightLevels * bake.blockLightSubdivisions);
  return {
    tintTop,
    tintMax: 1 + tintTop * bake.tintStep,
    tintScale: 255 * bake.tintStep,
    blockRange,
    blockScale: 255 / blockRange,
  };
}
