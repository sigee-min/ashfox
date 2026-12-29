/**
 * Single cross-engine tuning authority for sky dome, multi-layered cumulus clouds,
 * Rayleigh/Mie aerial perspective, and CSM sunlight + cool GI bounce for Ashfox runtime SDKs.
 */
const ATMO_TUNING_DATA = {
  skyRadius: 2200,
  nightZenith: Object.freeze([0.015, 0.024, 0.052] as const),
  nightHorizon: Object.freeze([0.032, 0.048, 0.088] as const),
  moonSpectrum: Object.freeze([0.76, 0.84, 1] as const),
  moonElevationDeg: 24,
  hemiGroundFogMix: 0.45,
  hemiGroundWarmWhiteMix: 0.35,
  hemiSkyMixWhite: 0.36,
  hemiGroundCoolHex: '#4e545c',
  hemiGroundWarmHex: '#52504c',
  hemiSkyBounceMix: 0.45,
  hemiGroundDayMix: 0.25,
  sunWarmHex: '#ffba73',
  sunWarmMix: 0.08,
  sunNightHex: '#bcc4d0',
  fogHorizonMix: 0.32,
  valleyMistExtinctionScale: 0.0005,
  defaultCloudCoverage: 0.32,
  defaultCloudAltitude: 220,
  defaultCloudDensity: 1,
  defaultCloudContrast: 1,
  defaultRainIntensity: 0,
  defaultWetness: 0,
  defaultPuddleLevel: 0,
  defaultRippleRateHz: 0,
  defaultAlpenglow: 0.04,
  defaultMieHalo: 0.36,
  defaultFogHeightFalloff: 0.01,
  defaultSunKeyRgb: Object.freeze([1, 1.01, 1.04] as const),
  defaultSkyBounceRgb: Object.freeze([0.36, 0.4, 0.46] as const),
  defaultGroundBounceRgb: Object.freeze([125, 128, 120] as const),
  defaultBlockLightRgb: Object.freeze([255, 194, 122] as const),
  defaultNightEmissiveGain: 1,
  fallbackSkyColor: '#3560a3',
  fallbackHorizonColor: '#d8e2ec',
  fallbackFogColor: '#d8e2ec',
  fallbackFogDensity: 0.00013,
  fallbackAmbientRgb: Object.freeze([0.88, 0.91, 0.96] as const),
  fallbackSunAzimuthDeg: 210,
  fallbackSunElevationDeg: 48,
};

export const WORLD_ATMO_TUNING: Readonly<typeof ATMO_TUNING_DATA> = Object.freeze(ATMO_TUNING_DATA);

/** Canonical engine-agnostic atmosphere tuning contract (Layer 1 spec SSOT). */
export type AtmoTuningSpec = typeof WORLD_ATMO_TUNING;
