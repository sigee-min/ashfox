import { deepFreeze } from '../immutable';

interface WorldAtmoTuning {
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
  readonly gtaoRadius: number;
  readonly gtaoDistanceExponent: number;
  readonly gtaoThickness: number;
  readonly gtaoScale: number;
  readonly gtaoSamples: number;
  readonly gtaoDistanceFalloff: number;
  readonly gtaoBlendIntensity: number;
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
 * Rayleigh/Mie aerial perspective, CSM sunlight + cool GI bounce, GTAO, bloom,
 * and ACES filmic grading across Three.js, Unity, and Godot runtime SDKs.
 */
export const WORLD_ATMO_TUNING: WorldAtmoTuning = deepFreeze({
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
  cloudShadeMix: 0.56,
  cloudHorizonFadeMin: 0.012,
  cloudHorizonFadeMax: 0.1,
  cloudDensityOpacity: 0.96,
  csmCascades: 3,
  csmMaxFar: 360,
  csmLightFar: 900,
  csmLightMargin: 120,
  csmShadowMapSize: 2048,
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
  gtaoRadius: 1.35,
  gtaoDistanceExponent: 1.6,
  gtaoThickness: 2.2,
  gtaoScale: 1.05,
  gtaoSamples: 12,
  gtaoDistanceFalloff: 0.9,
  gtaoBlendIntensity: 0.85,
  bloomStrength: 0.14,
  bloomRadius: 0.38,
  bloomThreshold: 1.25,
  gradeVibrance: 0.18,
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
});
