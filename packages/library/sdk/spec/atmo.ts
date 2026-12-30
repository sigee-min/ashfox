import { wireRecordError, wireRequired, isWireRecord } from './wire.ts';

export interface PlanetProfile {
  readonly radiusKm: number;
  readonly atmosphereRadiusKm: number;
  readonly rayleighPerKm: readonly [number, number, number];
  readonly rayleighHeightKm: number;
  readonly mieScatteringPerKm: number;
  readonly mieExtinctionPerKm: number;
  readonly mieHeightKm: number;
  readonly ozoneAbsorptionPerKm: readonly [number, number, number];
  readonly ozonePeakKm: number;
  readonly ozoneHalfWidthKm: number;
  readonly sunRgb: readonly [number, number, number];
  readonly skyRgb: readonly [number, number, number];
  readonly moonRgb: readonly [number, number, number];
  readonly nightZenith: readonly [number, number, number];
  readonly nightHorizon: readonly [number, number, number];
  readonly moonElevationDeg: number;
  readonly twilightDeg: number;
  readonly stormAttenuation: number;
  readonly sunRadiusRad: number;
  readonly refractionRad: number;
}

// Standalone inspection has no world provider. Authored looks always carry their own planet.
export const INSPECTION_PLANET: PlanetProfile = Object.freeze({
  sunRgb: Object.freeze([1, 1, 1] as const),
  skyRgb: Object.freeze([1, 1, 1] as const),
  moonRgb: Object.freeze([1, 1, 1] as const),
  nightZenith: Object.freeze([1, 1, 1] as const),
  nightHorizon: Object.freeze([1, 1, 1] as const),
  moonElevationDeg: 22,
  twilightDeg: 5,
  stormAttenuation: 0.8,
  radiusKm: 1000,
  atmosphereRadiusKm: 1050,
  rayleighPerKm: Object.freeze([0.01, 0.01, 0.01] as const),
  rayleighHeightKm: 10,
  mieScatteringPerKm: 0,
  mieExtinctionPerKm: 0,
  mieHeightKm: 1,
  ozoneAbsorptionPerKm: Object.freeze([0, 0, 0] as const),
  ozonePeakKm: 20,
  ozoneHalfWidthKm: 10,
  sunRadiusRad: 0.005,
  refractionRad: 0,
});

const planetWire = {
  radiusKm: wireRequired('positive'),
  atmosphereRadiusKm: wireRequired('positive'),
  rayleighPerKm: wireRequired('vec3'),
  rayleighHeightKm: wireRequired('positive'),
  mieScatteringPerKm: wireRequired('nonneg'),
  mieExtinctionPerKm: wireRequired('nonneg'),
  mieHeightKm: wireRequired('positive'),
  ozoneAbsorptionPerKm: wireRequired('vec3'),
  ozonePeakKm: wireRequired('positive'),
  ozoneHalfWidthKm: wireRequired('positive'),
  sunRgb: wireRequired('vec3'),
  skyRgb: wireRequired('vec3'),
  moonRgb: wireRequired('vec3'),
  nightZenith: wireRequired('vec3'),
  nightHorizon: wireRequired('vec3'),
  moonElevationDeg: wireRequired('nonneg'),
  twilightDeg: wireRequired('positive'),
  stormAttenuation: wireRequired('nonneg'),
  sunRadiusRad: wireRequired('positive'),
  refractionRad: wireRequired('nonneg'),
};

export function checkPlanet(value: unknown): asserts value is PlanetProfile {
  const error = wireRecordError(value, planetWire, 'planet', true);
  if (error || !isWireRecord(value)) throw new Error(error ?? 'invalid planet');
  const p = value as Readonly<Record<string, unknown>> & PlanetProfile;
  for (const field of ['sunRadiusRad', 'refractionRad'] as const) {
    if (Math.fround(p[field]) >= Math.fround(Math.PI / 2))
      throw new Error(`planet.${field} must be below π/2 radians at f32 precision`);
  }
  const thickness = Math.fround(Math.fround(p.atmosphereRadiusKm) - Math.fround(p.radiusKm));
  // Leave room for the integration origin 200 m above the surface and keep squared distances finite.
  if (
    Object.values(value)
      .flat()
      .some((n) => typeof n !== 'number' || n < 0 || n > 1e12 || (n > 0 && Math.fround(n) === 0)) ||
    p.stormAttenuation > 1 ||
    p.twilightDeg > 90 ||
    p.moonElevationDeg > 90 ||
    thickness <= Math.fround(0.2) ||
    Math.fround(p.ozonePeakKm) > thickness ||
    p.mieExtinctionPerKm < p.mieScatteringPerKm ||
    p.sunRadiusRad < 0.0001
  )
    throw new Error('Invalid planet geometry or optical coefficients');
}
/**
 * Single cross-engine tuning authority for sky dome, multi-layered cumulus clouds,
 * Rayleigh/Mie aerial perspective, and CSM sunlight + cool GI bounce for Ashfox runtime SDKs.
 */
const ATMO_TUNING_DATA = {
  skyRadius: 2200,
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
