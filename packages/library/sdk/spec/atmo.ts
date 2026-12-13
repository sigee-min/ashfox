/** Canonical engine-agnostic atmosphere tuning contract (Layer 1 spec SSOT). */
export interface AtmoTuningSpec {
  readonly skyRadius: number;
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
  readonly hemiSkyMixWhite: number;
  readonly hemiGroundCoolHex: string;
  readonly hemiGroundWarmHex: string;
  readonly aerialNearMeters: number;
  readonly aerialMidMeters: number;
  readonly aerialFarMeters: number;
  readonly aerialRayleighGain: number;
  readonly aerialMieGain: number;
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
 * Rayleigh/Mie aerial perspective, and CSM sunlight + cool GI bounce across Three.js, Unity, and Godot runtime SDKs.
 */
export const WORLD_ATMO_TUNING: AtmoTuningSpec = Object.freeze({
  skyRadius: 2200,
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
  hemiSkyMixWhite: 0.36,
  hemiGroundCoolHex: '#48566a',
  hemiGroundWarmHex: '#564b3c',
  aerialNearMeters: 36,
  aerialMidMeters: 210,
  aerialFarMeters: 860,
  aerialRayleighGain: 0.88,
  aerialMieGain: 0.28,
  fallbackSkyColor: '#4880ca',
  fallbackHorizonColor: '#cfe4f7',
  fallbackFogColor: '#cfe4f7',
  fallbackFogDensity: 0.0012,
  fallbackAmbientRgb: Object.freeze([0.88, 0.91, 0.96] as const),
  fallbackSunAzimuthDeg: 210,
  fallbackSunElevationDeg: 52,
});
