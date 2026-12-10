type LinearRgb = readonly [number, number, number];

/** Canonical engine-agnostic water tuning contract (Layer 1 spec SSOT). */
export interface WaterTuningSpec {
  readonly defaultFlowSpeed: number;
  readonly defaultClarity: number;
  readonly defaultWaveHeight: number;
  readonly defaultRefraction: number;
  readonly defaultFoamStrength: number;
  readonly defaultCausticsStrength: number;
  readonly defaultGodRayStrength: number;
  readonly defaultUnderwaterClarity: number;
  readonly ior: number;
  readonly uvMetres: number;
  readonly ripplePx: number;
  readonly normalScale: number;
  readonly roughness: number;
  readonly baseColor: readonly [number, number, number];
  readonly baseAlphaFallback: number;
  readonly shoreFoamMaxDepth: number;
  readonly shoreMacroFreq: number;
  readonly shoreDetailFreq: number;
  readonly shoreThresholdMin: number;
  readonly shoreThresholdMax: number;
  readonly shorePulseAmp: number;
  readonly shoreEdgeBias: number;
  readonly rapidsSlopeMin: number;
  readonly rapidsSlopeMax: number;
  readonly rapidsFlowMin: number;
  readonly rapidsFlowMax: number;
  readonly rapidsMacroFreq: number;
  readonly rapidsDetailFreq: number;
  readonly rapidsThresholdMin: number;
  readonly rapidsThresholdMax: number;
  readonly fallVertMin: number;
  readonly fallVertMax: number;
  readonly fallBaseWeight: number;
  readonly fallStreakWeight: number;
  readonly foamColor: readonly [number, number, number];
  readonly peakFoamOpacity: number;
  readonly foamAlphaBoostMax: number;
  readonly streakHighlightGain: number;
  readonly flowStrideMeters: number;
  readonly flowPhaseRate: number;
  readonly flowAlongFreq: number;
  readonly flowAcrossFreq: number;
  readonly streakAlongFreq: number;
  readonly streakAcrossFreq: number;
  readonly fresnelF0: number;
  readonly fresnelMax: number;
  readonly minSurfaceAlpha: number;
  readonly extinctionPerMeter: LinearRgb;
  readonly marineExtinctionPerMeter: LinearRgb;
  readonly shallowScatter: LinearRgb;
  readonly deepScatter: LinearRgb;
  readonly sssTint: LinearRgb;
  readonly planarReflDistort: number;
  readonly planarValidMinM: number;
  readonly planarValidMaxM: number;
  readonly planarPlaneToleranceM: number;
  readonly contactFoamDepthM: number;
  readonly cascadeThicknessM: number;
  readonly boilApronMeters: number;
  readonly cascadeCoreAlphaMin: number;
  readonly cascadeCoreAlphaMax: number;
  readonly bloomSafeMaxLum: number;
  readonly planarClipBiasM: number;
  readonly snellCritCos: number;
  readonly underwaterExtinction: readonly [number, number, number];
  readonly underwaterTint: readonly [number, number, number];
  readonly toksvigDistMeters: number;
  readonly toksvigRoughnessGain: number;
  readonly pomFadeStartM: number;
  readonly pomFadeEndM: number;
  readonly pomMidTierMaxM: number;
  readonly pomHeightScale: number;
  readonly reflMaxFarM: number;
  readonly reflMaxResolutionPx: number;
  readonly reflMicroPropRadiusM: number;
}

/** Schlick normal-incidence reflectance of an air/water interface (IOR 1.33). */
const WATER_FRESNEL_F0 = 0.02;

/** Grazing Schlick reflectance ceiling shared by every engine (no artificial 0.72 cap). */
const WATER_FRESNEL_MAX = 0.96;

/** Surface alpha floor that keeps clear shallows transparent over the refracted bed. */
const WATER_MIN_SURFACE_ALPHA = 0.06;

const WATER_TOKSVIG_DIST_M = 38.0;
const WATER_TOKSVIG_ROUGHNESS_GAIN = 0.28;

/** Physically calibrated water body archetypes shared by every engine SDK. */
export type WaterOpticalPresetId =
  'alpine_stream' | 'temperate_river' | 'deep_ocean' | 'coastal_shallow';

/**
 * Engine-agnostic optical description of a water body.
 *
 * `extinctionPerMeter` is the linear-space Beer-Lambert attenuation coefficient
 * (transmittance = exp(-extinction * depth)); `scatterAlbedo` is the natural
 * in-scatter tint that never collapses to a saturated cyan.
 */
export interface WaterOpticalPreset {
  readonly id: WaterOpticalPresetId;
  readonly extinctionPerMeter: LinearRgb;
  readonly scatterAlbedo: LinearRgb;
  readonly fresnelF0: number;
  readonly fresnelMax: number;
  readonly minSurfaceAlpha: number;
  readonly ggxRoughness: number;
  readonly toksvigDistMeters: number;
  readonly toksvigRoughnessGain: number;
  readonly causticStrength: number;
}

const opticalPreset = (
  id: WaterOpticalPresetId,
  extinctionPerMeter: LinearRgb,
  scatterAlbedo: LinearRgb,
  ggxRoughness: number,
  causticStrength: number,
): WaterOpticalPreset =>
  Object.freeze({
    id,
    extinctionPerMeter: Object.freeze([...extinctionPerMeter] as const),
    scatterAlbedo: Object.freeze([...scatterAlbedo] as const),
    fresnelF0: WATER_FRESNEL_F0,
    fresnelMax: WATER_FRESNEL_MAX,
    minSurfaceAlpha: WATER_MIN_SURFACE_ALPHA,
    ggxRoughness,
    toksvigDistMeters: WATER_TOKSVIG_DIST_M,
    toksvigRoughnessGain: WATER_TOKSVIG_ROUGHNESS_GAIN,
    causticStrength,
  });

/** Canonical water optical presets (linear Beer-Lambert spectral extinction per metre). */
export const WATER_OPTICAL_PRESETS: Readonly<Record<WaterOpticalPresetId, WaterOpticalPreset>> =
  Object.freeze({
    alpine_stream: opticalPreset(
      'alpine_stream',
      [0.46, 0.085, 0.045],
      [0.02, 0.032, 0.03],
      0.04,
      0.55,
    ),
    temperate_river: opticalPreset(
      'temperate_river',
      [0.62, 0.28, 0.24],
      [0.06, 0.052, 0.03],
      0.06,
      0.35,
    ),
    deep_ocean: opticalPreset('deep_ocean', [0.48, 0.072, 0.032], [0.004, 0.012, 0.03], 0.08, 0.15),
    coastal_shallow: opticalPreset(
      'coastal_shallow',
      [0.7, 0.3, 0.34],
      [0.03, 0.05, 0.038],
      0.05,
      0.6,
    ),
  });

/** Three.js / Unity / Godot layer index excluded from planar reflection passes (`1 << 1`). */
export const ASHFOX_REFL_DETAIL_LAYER = 1;

/** Three.js layer index dedicated to water composite rendering (`1 << 2`). */
export const ASHFOX_WATER_COMPOSITE_LAYER = 2;

/**
 * Single cross-engine tuning authority for water look, flow, and restrained foam
 * across Three.js GLSL, Unity HLSL, Godot GDShader, glTF water look, and landing viewer.
 */
export const WORLD_WATER_TUNING: WaterTuningSpec = Object.freeze({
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
  baseColor: Object.freeze([0.033, 0.171, 0.262] as const),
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
  foamColor: Object.freeze([0.88, 0.94, 0.98] as const),
  peakFoamOpacity: 0.28,
  foamAlphaBoostMax: 0.42,
  streakHighlightGain: 0.1,
  flowStrideMeters: 7.0,
  flowPhaseRate: 0.16,
  flowAlongFreq: 0.32,
  flowAcrossFreq: 1.85,
  streakAlongFreq: 0.22,
  streakAcrossFreq: 2.4,
  fresnelF0: WATER_FRESNEL_F0,
  fresnelMax: WATER_FRESNEL_MAX,
  minSurfaceAlpha: WATER_MIN_SURFACE_ALPHA,
  extinctionPerMeter: WATER_OPTICAL_PRESETS.temperate_river.extinctionPerMeter,
  marineExtinctionPerMeter: WATER_OPTICAL_PRESETS.deep_ocean.extinctionPerMeter,
  shallowScatter: WATER_OPTICAL_PRESETS.temperate_river.scatterAlbedo,
  deepScatter: WATER_OPTICAL_PRESETS.deep_ocean.scatterAlbedo,
  sssTint: Object.freeze([0.05, 0.085, 0.075] as const),
  planarReflDistort: 0.042,
  planarValidMinM: 0.15,
  planarValidMaxM: 0.55,
  planarPlaneToleranceM: 0.55,
  contactFoamDepthM: 0.38,
  cascadeThicknessM: 0.18,
  boilApronMeters: 0.9,
  cascadeCoreAlphaMin: 0.54,
  cascadeCoreAlphaMax: 0.66,
  bloomSafeMaxLum: 1.18,
  planarClipBiasM: 0.03,
  snellCritCos: 0.6614,
  underwaterExtinction: Object.freeze([0.22, 0.065, 0.038] as const),
  underwaterTint: Object.freeze([0.025, 0.19, 0.27] as const),
  toksvigDistMeters: WATER_TOKSVIG_DIST_M,
  toksvigRoughnessGain: WATER_TOKSVIG_ROUGHNESS_GAIN,
  pomFadeStartM: 5.0,
  pomFadeEndM: 10.0,
  pomMidTierMaxM: 120.0,
  pomHeightScale: 0.035,
  reflMaxFarM: 220,
  reflMaxResolutionPx: 512,
  reflMicroPropRadiusM: 1.25,
});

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
