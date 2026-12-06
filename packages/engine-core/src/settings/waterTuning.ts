import { deepFreeze } from '../immutable';

interface WorldWaterTuning {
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

/** Three.js / Unity / Godot layer index excluded from planar reflection passes (`1 << 1`). */
export const ASHFOX_REFL_DETAIL_LAYER = 1;

/** Three.js layer index dedicated to water composite rendering (`1 << 2`). */
export const ASHFOX_WATER_COMPOSITE_LAYER = 2;

/**
 * Single cross-engine tuning authority for water look, flow, and restrained foam
 * across Three.js GLSL, Unity HLSL, Godot GDShader, glTF water look, and landing viewer.
 */
export const WORLD_WATER_TUNING: WorldWaterTuning = deepFreeze({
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
  baseColor: [0.033, 0.171, 0.262],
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
  foamColor: [0.88, 0.94, 0.98],
  peakFoamOpacity: 0.28,
  foamAlphaBoostMax: 0.42,
  streakHighlightGain: 0.1,
  flowStrideMeters: 7.0,
  flowPhaseRate: 0.16,
  flowAlongFreq: 0.32,
  flowAcrossFreq: 1.85,
  streakAlongFreq: 0.22,
  streakAcrossFreq: 2.4,
  fresnelF0: 0.02,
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
  underwaterExtinction: [0.22, 0.065, 0.038],
  underwaterTint: [0.025, 0.19, 0.27],
  toksvigDistMeters: 38.0,
  toksvigRoughnessGain: 0.28,
  pomFadeStartM: 8.0,
  pomFadeEndM: 16.0,
  pomMidTierMaxM: 120.0,
  pomHeightScale: 0.035,
  reflMaxFarM: 220,
  reflMaxResolutionPx: 1024,
  reflMicroPropRadiusM: 1.25,
});

/** Formats a numeric constant with a decimal point for GLSL/HLSL/GDShader float literals. */
export const formatShaderFloat = (value: number): string =>
  Number.isInteger(value) ? `${value}.0` : String(value);
