export interface AshfoxAtmoTuningSpec {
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
 * Caller-facing atmosphere tuning shape. `cloudShadeMix` joined the spec in #356,
 * so tuning objects authored before it stay valid; `normalizeAshfoxAtmoTuning`
 * fills the canonical default once at the input boundary.
 */
export type AshfoxAtmoTuningInput = Omit<AshfoxAtmoTuningSpec, 'cloudShadeMix'> & {
  readonly cloudShadeMix?: number;
};

export interface AshfoxWaterTuningSpec {
  readonly defaultFlowSpeed: number;
  readonly defaultClarity: number;
  readonly defaultWaveHeight: number;
  readonly defaultRefraction: number;
  readonly defaultFoamStrength: number;
  readonly defaultCausticsStrength: number;
  readonly defaultGodRayStrength: number;
  readonly defaultUnderwaterClarity: number;
  readonly uvMetres: number;
  readonly foamColor: readonly [number, number, number];
  readonly rapidsSlopeMin: number;
  readonly rapidsSlopeMax: number;
  readonly rapidsFlowMin: number;
  readonly rapidsFlowMax: number;
  readonly rapidsMacroFreq: number;
  readonly rapidsThresholdMin: number;
  readonly rapidsThresholdMax: number;
  readonly fallVertMin: number;
  readonly fallVertMax: number;
  readonly flowPhaseRate: number;
  readonly roughness: number;
  readonly fresnelF0: number;
  readonly fresnelMax: number;
  readonly minSurfaceAlpha: number;
  readonly extinctionPerMeter: readonly [number, number, number];
  readonly marineExtinctionPerMeter: readonly [number, number, number];
  readonly shallowScatter: readonly [number, number, number];
  readonly deepScatter: readonly [number, number, number];
  readonly sssTint: readonly [number, number, number];
  readonly planarReflDistort: number;
  readonly planarValidMinM: number;
  readonly planarValidMaxM: number;
  readonly contactFoamDepthM: number;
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

export const ASHFOX_REFL_DETAIL_LAYER = 1;
export const ASHFOX_WATER_COMPOSITE_LAYER = 2;
export const DEFAULT_LOD_DISTANCES: readonly [number, number, number] = [0, 18, 45];
export const ANIM_CULL_DISTANCE = 80;
export const ENCOUNTER_SEED_MIX = 0x9e3779b9;
export const ENCOUNTER_XORSHIFT: readonly [number, number, number] = [13, 17, 5];

export const ASHFOX_VFX_BLEND_MODES: Readonly<
  Record<string, 'AdditiveBlending' | 'NormalBlending'>
> = {
  additive: 'AdditiveBlending',
  blend: 'NormalBlending',
  premul: 'NormalBlending',
};

export const SDK_DEFAULT_ATMO_TUNING: AshfoxAtmoTuningSpec = {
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
  fallbackAmbientRgb: [0.88, 0.91, 0.96],
  fallbackSunAzimuthDeg: 210,
  fallbackSunElevationDeg: 52,
};

export const SDK_DEFAULT_WATER_TUNING: AshfoxWaterTuningSpec = {
  defaultFlowSpeed: 1.0,
  defaultClarity: 0.7,
  defaultWaveHeight: 1.0,
  defaultRefraction: 0.5,
  defaultFoamStrength: 0.65,
  defaultCausticsStrength: 0.45,
  defaultGodRayStrength: 0.35,
  defaultUnderwaterClarity: 0.75,
  uvMetres: 8,
  foamColor: [0.88, 0.94, 0.98],
  rapidsSlopeMin: 0.22,
  rapidsSlopeMax: 0.65,
  rapidsFlowMin: 1.52,
  rapidsFlowMax: 2.45,
  rapidsMacroFreq: 6.5,
  rapidsThresholdMin: 0.6,
  rapidsThresholdMax: 0.86,
  fallVertMin: 0.5,
  fallVertMax: 0.85,
  flowPhaseRate: 0.16,
  roughness: 0.06,
  fresnelF0: 0.02,
  fresnelMax: 0.96,
  minSurfaceAlpha: 0.06,
  extinctionPerMeter: [0.62, 0.28, 0.24],
  marineExtinctionPerMeter: [0.48, 0.072, 0.032],
  shallowScatter: [0.06, 0.052, 0.03],
  deepScatter: [0.004, 0.012, 0.03],
  sssTint: [0.05, 0.085, 0.075],
  planarReflDistort: 0.042,
  planarValidMinM: 0.15,
  planarValidMaxM: 0.55,
  contactFoamDepthM: 0.38,
  cascadeCoreAlphaMin: 0.54,
  cascadeCoreAlphaMax: 0.66,
  bloomSafeMaxLum: 1.18,
  planarClipBiasM: 0.03,
  snellCritCos: 0.6614,
  underwaterExtinction: [0.22, 0.065, 0.038],
  underwaterTint: [0.025, 0.19, 0.27],
  toksvigDistMeters: 38.0,
  toksvigRoughnessGain: 0.28,
  pomFadeStartM: 5.0,
  pomFadeEndM: 10.0,
  pomMidTierMaxM: 120.0,
  pomHeightScale: 0.035,
  reflMaxFarM: 220,
  reflMaxResolutionPx: 512,
  reflMicroPropRadiusM: 1.25,
};

export const SDK_DEFAULT_WATER_SETTINGS = {
  flowSpeed: SDK_DEFAULT_WATER_TUNING.defaultFlowSpeed,
  clarity: SDK_DEFAULT_WATER_TUNING.defaultClarity,
  waveHeight: SDK_DEFAULT_WATER_TUNING.defaultWaveHeight,
  refraction: SDK_DEFAULT_WATER_TUNING.defaultRefraction,
  foamStrength: SDK_DEFAULT_WATER_TUNING.defaultFoamStrength,
  causticsStrength: SDK_DEFAULT_WATER_TUNING.defaultCausticsStrength,
  godRayStrength: SDK_DEFAULT_WATER_TUNING.defaultGodRayStrength,
  underwaterClarity: SDK_DEFAULT_WATER_TUNING.defaultUnderwaterClarity,
};

export const SDK_DEFAULT_GRADE_SPEC = {
  name: 'AshfoxWorldGradeShader',
  vibrance: SDK_DEFAULT_ATMO_TUNING.gradeVibrance,
  contrast: SDK_DEFAULT_ATMO_TUNING.gradeContrast,
  shadowTint: SDK_DEFAULT_ATMO_TUNING.gradeShadowTint,
  highlightTint: SDK_DEFAULT_ATMO_TUNING.gradeHighlightTint,
  vignette: SDK_DEFAULT_ATMO_TUNING.gradeVignette,
  bloomStrength: SDK_DEFAULT_ATMO_TUNING.bloomStrength,
  bloomRadius: SDK_DEFAULT_ATMO_TUNING.bloomRadius,
  bloomThreshold: SDK_DEFAULT_ATMO_TUNING.bloomThreshold,
  acesExposure: SDK_DEFAULT_ATMO_TUNING.acesExposure,
};
