/** Canonical engine-agnostic atmosphere tuning contract (Layer 1 spec SSOT). */
export interface AtmoTuningSpec {
  readonly skyRadius: number;
  readonly rayleighZenithPower: number;
  readonly horizonHazeFalloff: number;
  readonly horizonHazeStrength: number;
  readonly mieAnisotropy: number;
  readonly mieGlowStrength: number;
  readonly sunHaloWidePower: number;
  readonly sunHaloWideGain: number;
  readonly sunHaloCorePower: number;
  readonly sunHaloCoreGain: number;
  readonly sunDiscInnerCos: number;
  readonly sunDiscOuterCos: number;
  readonly sunDiscIntensity: number;
  readonly cloudCoverage: number;
  readonly cloudLayer1Scale: number;
  readonly cloudLayer2Scale: number;
  readonly cloudSpeedX: number;
  readonly cloudSpeedZ: number;
  readonly cloudWarmTopMix: number;
  readonly cloudShadeMix: number;
  readonly cloudHorizonFadeMin: number;
  readonly cloudHorizonFadeMax: number;
  readonly cloudDensityOpacity: number;
  readonly csmCascades: number;
  readonly csmMaxFar: number;
  readonly csmLightFar: number;
  readonly csmLightMargin: number;
  readonly csmShadowMapSize: number;
  readonly csmShadowBias: number;
  readonly csmShadowNormalBias: number;
  readonly csmShadowRadius: number;
  readonly sunDayIntensity: number;
  readonly sunNightIntensity: number;
  readonly hemiDayIntensity: number;
  readonly hemiNightIntensity: number;
  readonly nightFillRatio: number;
  readonly twilightKeyBoost: number;
  readonly hemiDayBoost: number;
  readonly twilightHemiBoost: number;
  readonly nightHemiBoost: number;
  readonly twilightEnvBoost: number;
  readonly outdoorLightGain: number;
  readonly outdoorNightLevel: number;
  readonly outdoorUrbanNightLevel: number;
  readonly outdoorGoldenHourLevel: number;
  readonly outdoorDawnLevel: number;
  readonly nightSkyFillHex: string;
  readonly nightBounceFillHex: string;
  readonly nightKeyTintMix: number;
  readonly nightKeyTintThreshold: number;
  readonly nightHemiSkyMix: number;
  readonly nightHemiBounceMix: number;
  readonly hemiDayAmbientMix: number;
  readonly hemiGroundFogMix: number;
  readonly hemiGroundWarmWhiteMix: number;
  readonly skyZenithScale: number;
  readonly skyGroundScale: number;
  readonly skyNightSunScale: number;
  readonly hemiSkyMixWhite: number;
  readonly hemiGroundCoolHex: string;
  readonly hemiGroundWarmHex: string;
  readonly sceneEnvIntensity: number;
  readonly envMapIntensityTerrain: number;
  readonly envMapIntensityDefault: number;
  readonly aerialNearMeters: number;
  readonly aerialMidMeters: number;
  readonly aerialFarMeters: number;
  readonly aerialRayleighGain: number;
  readonly aerialMieGain: number;
  readonly bloomStrength: number;
  readonly bloomRadius: number;
  readonly bloomThreshold: number;
  readonly gradeVibrance: number;
  readonly gradeContrast: number;
  readonly gradeShadowTint: string;
  readonly gradeHighlightTint: string;
  readonly gradeVignette: number;
  readonly acesExposure: number;
  readonly fallbackSkyColor: string;
  readonly fallbackHorizonColor: string;
  readonly fallbackFogColor: string;
  readonly fallbackFogDensity: number;
  readonly fallbackAmbientRgb: readonly [number, number, number];
  readonly fallbackSunAzimuthDeg: number;
  readonly fallbackSunElevationDeg: number;
}

/**
 * Single cross-engine tuning authority for sky dome, multi-layered cumulus clouds,
 * Rayleigh/Mie aerial perspective, CSM sunlight + cool GI bounce, bloom,
 * and ACES filmic grading across Three.js, Unity, and Godot runtime SDKs.
 */
export const WORLD_ATMO_TUNING: AtmoTuningSpec = Object.freeze({
  skyRadius: 2200,
  rayleighZenithPower: 7.5,
  horizonHazeFalloff: 28.0,
  horizonHazeStrength: 0.48,
  mieAnisotropy: 0.72,
  mieGlowStrength: 0.16,
  sunHaloWidePower: 12.0,
  sunHaloWideGain: 0.1,
  sunHaloCorePower: 64.0,
  sunHaloCoreGain: 0.28,
  sunDiscInnerCos: 0.99955,
  sunDiscOuterCos: 0.99978,
  sunDiscIntensity: 5.5,
  cloudCoverage: 0.5,
  cloudLayer1Scale: 0.92,
  cloudLayer2Scale: 2.05,
  cloudSpeedX: 0.011,
  cloudSpeedZ: 0.004,
  cloudWarmTopMix: 0.22,
  cloudShadeMix: 0.46,
  cloudHorizonFadeMin: 0.012,
  cloudHorizonFadeMax: 0.1,
  cloudDensityOpacity: 0.96,
  csmCascades: 2,
  csmMaxFar: 145,
  csmLightFar: 900,
  csmLightMargin: 120,
  csmShadowMapSize: 1024,
  csmShadowBias: -0.00035,
  csmShadowNormalBias: 0.045,
  csmShadowRadius: 2.0,
  sunDayIntensity: 2.85,
  sunNightIntensity: 0.48,
  hemiDayIntensity: 0.92,
  hemiNightIntensity: 0.42,
  // Night uses a reduced key, hemisphere and environment fill. Twilight keeps its lift.
  nightFillRatio: 0.72,
  twilightKeyBoost: 0.62,
  hemiDayBoost: 0.2,
  twilightHemiBoost: 2.35,
  nightHemiBoost: 0.65,
  twilightEnvBoost: 0.4,
  // Local point lights provide night street readability. Dense village pools need less gain
  // than the wider urban streets; keep the latter's existing intensity.
  outdoorLightGain: 1.15,
  outdoorNightLevel: 0.45,
  outdoorUrbanNightLevel: 1,
  outdoorGoldenHourLevel: 0.62,
  outdoorDawnLevel: 0.18,
  nightSkyFillHex: '#7492cc',
  nightBounceFillHex: '#9c7448',
  nightKeyTintMix: 0.25,
  nightKeyTintThreshold: 0.01,
  nightHemiSkyMix: 0.72,
  nightHemiBounceMix: 0.78,
  hemiDayAmbientMix: 0.65,
  hemiGroundFogMix: 0.45,
  hemiGroundWarmWhiteMix: 0.35,
  skyZenithScale: 0.94,
  skyGroundScale: 0.55,
  skyNightSunScale: 0.2,
  hemiSkyMixWhite: 0.36,
  hemiGroundCoolHex: '#48566a',
  hemiGroundWarmHex: '#564b3c',
  sceneEnvIntensity: 0.68,
  envMapIntensityTerrain: 0.55,
  envMapIntensityDefault: 0.78,
  aerialNearMeters: 36,
  aerialMidMeters: 210,
  aerialFarMeters: 860,
  aerialRayleighGain: 0.88,
  aerialMieGain: 0.28,
  bloomStrength: 0.14,
  bloomRadius: 0.38,
  bloomThreshold: 1.25,
  gradeVibrance: 0.08,
  gradeContrast: 1.08,
  gradeShadowTint: '#d6e4ff',
  gradeHighlightTint: '#fff2de',
  gradeVignette: 0.18,
  acesExposure: 0.98,
  fallbackSkyColor: '#4880ca',
  fallbackHorizonColor: '#cfe4f7',
  fallbackFogColor: '#cfe4f7',
  fallbackFogDensity: 0.0012,
  fallbackAmbientRgb: Object.freeze([0.88, 0.91, 0.96] as const),
  fallbackSunAzimuthDeg: 210,
  fallbackSunElevationDeg: 52,
});

/** Cinematic grade/bloom pass parameters every engine derives from {@link WORLD_ATMO_TUNING}. */
export interface WorldGradeShaderSpec {
  readonly name: string;
  readonly vibrance: number;
  readonly contrast: number;
  readonly shadowTint: string;
  readonly highlightTint: string;
  readonly vignette: number;
  readonly bloomStrength: number;
  readonly bloomRadius: number;
  readonly bloomThreshold: number;
  readonly acesExposure: number;
}

export const WORLD_GRADE_SHADER_SPEC: WorldGradeShaderSpec = Object.freeze({
  name: 'AshfoxWorldGradeShader',
  vibrance: WORLD_ATMO_TUNING.gradeVibrance,
  contrast: WORLD_ATMO_TUNING.gradeContrast,
  shadowTint: WORLD_ATMO_TUNING.gradeShadowTint,
  highlightTint: WORLD_ATMO_TUNING.gradeHighlightTint,
  vignette: WORLD_ATMO_TUNING.gradeVignette,
  bloomStrength: WORLD_ATMO_TUNING.bloomStrength,
  bloomRadius: WORLD_ATMO_TUNING.bloomRadius,
  bloomThreshold: WORLD_ATMO_TUNING.bloomThreshold,
  acesExposure: WORLD_ATMO_TUNING.acesExposure,
});
