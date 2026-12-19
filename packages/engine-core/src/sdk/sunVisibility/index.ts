/**
 * Deterministic compiler IR projection for #3048 sun visibility (Track B).
 *
 * Converts validated look/atmosphere/weather declarations into immutable,
 * unit-bearing runtime parameters consumed identically by Three.js, Godot 4,
 * and Unity 6. Missing optional fields on older artifacts resolve through
 * documented neutral defaults; malformed explicit values fail closed.
 */
import { WORLD_ATMO_TUNING } from '../../../../library/sdk/spec/atmo.ts';
import type { LookQualityTier } from '../../../../library/sdk/spec/look.ts';
import {
  SUN_VISIBILITY_DEFAULT_ANGULAR_RADIUS_RAD,
  SUN_VISIBILITY_DEPTH_REJECT_SIGMA_M,
  SUN_VISIBILITY_MAX_PENUMBRA_M,
  SUN_VISIBILITY_SHAFT_ANISOTROPY_G,
  SUN_VISIBILITY_SHAFT_EXTINCTION,
  SUN_VISIBILITY_SHAFT_MAX_DIST_M,
  SUN_VISIBILITY_TIERS,
  SUN_VISIBILITY_WIND_BASE_DIR_X,
  SUN_VISIBILITY_WIND_BASE_DIR_Z,
  validateSunVisibilityConfig,
  type SunVisibilityConfig,
  type SunVisibilityTierSpec,
} from '../../../../library/sdk/spec/sunVisibility/index.ts';
import type { WorldAtmosphereWire } from '../../../../library/sdk/spec/worldManifest.ts';

interface SunVisibilityWeatherInput {
  readonly windSpeedMps?: number;
  readonly windDirX?: number;
  readonly windDirZ?: number;
  readonly rainIntensity?: number;
  readonly clockS?: number;
}

interface SunVisibilityCompileOptions {
  readonly solarAngularRadiusRad?: number;
  readonly maxPenumbraM?: number;
  readonly shaftExtinction?: number;
  readonly shaftAnisotropyG?: number;
  readonly shaftMaxDistM?: number;
  readonly depthRejectSigmaM?: number;
  readonly storm?: number;
}

interface SunVisibilityIr {
  readonly config: SunVisibilityConfig;
  readonly tierSpec: SunVisibilityTierSpec;
  readonly sunElevationDeg: number;
  readonly sunAzimuthDeg: number;
  readonly sunDir: readonly [number, number, number];
  readonly sunKeyRgb: readonly [number, number, number];
}

/** Producer frame contract exposed by Track B (#3048) for Track D (#3050). */
export const SUN_VISIBILITY_FRAME_CONTRACT = Object.freeze({
  owner: 'track-b-sun-visibility',
  units: Object.freeze({
    depth: 'metres',
    angle: 'radians',
    time: 'seconds',
    radiance: 'linear-hdr-rgb',
  }),
  outputs: Object.freeze(['sunVisibility', 'shaftInScattering'] as const),
  frameOrder: 'after-water-and-ssr-before-exposure-temporal-hdr',
});

function requireFinite(name: string, value: number): number {
  if (typeof value !== 'number' || !Number.isFinite(value)) {
    throw new RangeError(`sunVisibility IR: '${name}' must be finite, got ${String(value)}`);
  }
  return value;
}

function sunDirectionFromAngles(azDeg: number, elDeg: number): readonly [number, number, number] {
  const az = (requireFinite('sunAzimuthDeg', azDeg) * Math.PI) / 180;
  const el = (requireFinite('sunElevationDeg', elDeg) * Math.PI) / 180;
  const cosEl = Math.cos(el);
  const x = Math.sin(az) * cosEl;
  const y = Math.sin(el);
  const z = Math.cos(az) * cosEl;
  const len = Math.hypot(x, y, z) || 1;
  return Object.freeze([x / len, y / len, z / len] as const);
}

/** Compiles validated atmosphere + weather declarations into deterministic `SunVisibilityIr`. */
export function compileSunVisibilityIr(
  atmosphere: WorldAtmosphereWire | undefined | null,
  weather: SunVisibilityWeatherInput | undefined | null,
  tier: LookQualityTier,
  options?: SunVisibilityCompileOptions,
): SunVisibilityIr {
  const sunElevationDeg = requireFinite(
    'sunElevationDeg',
    atmosphere?.sunElevationDeg ?? WORLD_ATMO_TUNING.fallbackSunElevationDeg,
  );
  const sunAzimuthDeg = requireFinite(
    'sunAzimuthDeg',
    atmosphere?.sunAzimuthDeg ?? WORLD_ATMO_TUNING.fallbackSunAzimuthDeg,
  );
  const rawKey = atmosphere?.sunKeyRgb ?? WORLD_ATMO_TUNING.defaultSunKeyRgb;
  const sunKeyRgb: readonly [number, number, number] = Object.freeze([
    requireFinite('sunKeyRgb[0]', rawKey[0]),
    requireFinite('sunKeyRgb[1]', rawKey[1]),
    requireFinite('sunKeyRgb[2]', rawKey[2]),
  ]);
  const windSpeed = requireFinite('windSpeedMps', weather?.windSpeedMps ?? 2.5);
  const windDirX = requireFinite('windDirX', weather?.windDirX ?? SUN_VISIBILITY_WIND_BASE_DIR_X);
  const windDirZ = requireFinite('windDirZ', weather?.windDirZ ?? SUN_VISIBILITY_WIND_BASE_DIR_Z);
  const refSpeed = 2.5;
  const windScaleX =
    windDirX !== 0 ? (windDirX / SUN_VISIBILITY_WIND_BASE_DIR_X) * (windSpeed / refSpeed) : 0;
  const windScaleZ =
    windDirZ !== 0 ? (windDirZ / SUN_VISIBILITY_WIND_BASE_DIR_Z) * (windSpeed / refSpeed) : 0;
  const rain = requireFinite('rainIntensity', weather?.rainIntensity ?? 0);
  const storm = options?.storm ?? Math.min(1, Math.max(0, rain));
  const fogDensity = requireFinite(
    'fogDensity',
    atmosphere?.fogDensity ?? WORLD_ATMO_TUNING.fallbackFogDensity,
  );
  const config = validateSunVisibilityConfig({
    tier,
    solarAngularRadiusRad:
      options?.solarAngularRadiusRad ?? SUN_VISIBILITY_DEFAULT_ANGULAR_RADIUS_RAD,
    maxPenumbraM: options?.maxPenumbraM ?? SUN_VISIBILITY_MAX_PENUMBRA_M,
    shaftExtinction:
      options?.shaftExtinction ??
      Math.min(1, Math.max(SUN_VISIBILITY_SHAFT_EXTINCTION, fogDensity * 2)),
    shaftAnisotropyG: options?.shaftAnisotropyG ?? SUN_VISIBILITY_SHAFT_ANISOTROPY_G,
    shaftMaxDistM: options?.shaftMaxDistM ?? SUN_VISIBILITY_SHAFT_MAX_DIST_M,
    depthRejectSigmaM: options?.depthRejectSigmaM ?? SUN_VISIBILITY_DEPTH_REJECT_SIGMA_M,
    cloudAltitudeM: atmosphere?.clouds.altitude ?? WORLD_ATMO_TUNING.defaultCloudAltitude,
    cloudCoverage: atmosphere?.clouds.coverage ?? WORLD_ATMO_TUNING.defaultCloudCoverage,
    cloudDensity: atmosphere?.clouds.density ?? WORLD_ATMO_TUNING.defaultCloudDensity,
    storm,
    windScaleX,
    windScaleZ,
    clockS: weather?.clockS ?? 0,
  });
  return Object.freeze({
    config,
    tierSpec: SUN_VISIBILITY_TIERS[config.tier],
    sunElevationDeg,
    sunAzimuthDeg,
    sunDir: sunDirectionFromAngles(sunAzimuthDeg, sunElevationDeg),
    sunKeyRgb,
  });
}
