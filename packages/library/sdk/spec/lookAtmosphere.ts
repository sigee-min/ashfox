import { ART_DIRECTION_BOUNDS } from './artDirection.ts';
import type { ResolvedLook } from './look.ts';
import { WORLD_TIME_STAGES, type WorldTimeStage as TimeStage } from './timeStages.ts';
import type { WorldAtmosphereWire } from './lookWire.ts';

/** Canonical clear near-air start distance (m), matching `aerial.core.glsl`. */
export const AERIAL_CLEAR_AIR_M = ART_DIRECTION_BOUNDS.clearAirMinM;

const clamp01 = (v: number): number => Math.min(1, Math.max(0, v));

/** Closed-form height-fog optical depth along ray `(camY -> worldY)` over `dist`, matching `aerial.core.glsl`. */
export const heightFogOpticalDepth = (
  dist: number,
  camY: number,
  worldY: number,
  refY: number,
  density: number,
  heightFalloff: number,
): number => {
  const d = Math.max(dist, 0);
  const rho = Math.max(density, 0);
  if (d <= 0 || rho <= 0) return 0;
  const lo = Math.min(camY, worldY) - refY;
  const hi = Math.max(camY, worldY) - refY;
  if (hi <= 0) return rho * d;
  const k = Math.max(heightFalloff, 0);
  const below = lo < 0 ? -lo / (hi - lo) : 0;
  const h0 = Math.max(lo, 0);
  const x = k * (hi - h0);
  const hTerm = x > 0.001 ? (1 - Math.exp(-x)) / x : 1 - 0.5 * x + x * x * 0.1666667;
  return rho * d * (below + (1 - below) * Math.exp(-k * h0) * hTerm);
};

/** Numerical reference for `ashfoxEvalAerialFog` with exact clear near air up to `AERIAL_CLEAR_AIR_M`. */
export const evalAerialFog = (
  dist: number,
  camY: number,
  worldY: number,
  refY: number,
  density: number,
  heightFalloff: number,
  mistAltitude: number,
  mistDensity: number,
  skyScatter: readonly [number, number, number],
  skyAccess: number,
  cameraSubterranean: number,
): {
  readonly opticalDepth: number;
  readonly transmittance: number;
  readonly alpha: number;
  readonly inScatter: readonly [number, number, number];
} => {
  if (dist <= AERIAL_CLEAR_AIR_M) {
    return { opticalDepth: 0, transmittance: 1, alpha: 0, inScatter: [0, 0, 0] };
  }
  const y0 = camY + (worldY - camY) * (AERIAL_CLEAR_AIR_M / dist);
  const segDist = dist - AERIAL_CLEAR_AIR_M;
  const od =
    heightFogOpticalDepth(segDist, y0, worldY, refY, density, heightFalloff) +
    heightFogOpticalDepth(
      segDist,
      y0,
      worldY,
      mistAltitude,
      mistDensity,
      Math.max(heightFalloff * 3, 0.04),
    );
  if (od <= 0) {
    return { opticalDepth: 0, transmittance: 1, alpha: 0, inScatter: [0, 0, 0] };
  }
  const alpha = Math.min(clamp01(1 - Math.exp(-od)), 0.96);
  const subMix = clamp01(Math.max(1 - skyAccess, cameraSubterranean * 0.85));
  const sub: readonly [number, number, number] = [0.0024, 0.0034, 0.0056];
  return {
    opticalDepth: od,
    transmittance: 1 - alpha,
    alpha,
    inScatter: [
      skyScatter[0] + (sub[0] - skyScatter[0]) * subMix,
      skyScatter[1] + (sub[1] - skyScatter[1]) * subMix,
      skyScatter[2] + (sub[2] - skyScatter[2]) * subMix,
    ],
  };
};

/** Projects the resolved look onto the closed manifest `atmosphere` record. */
export const atmosphereFromLook = (look: ResolvedLook): WorldAtmosphereWire => ({
  preset: look.preset,
  photometry: look.photometry,
  sunElevationDeg: look.sun.elevationDeg,
  sunAzimuthDeg: look.sun.azimuthDeg,
  sunKeyRgb: look.sun.keyRgb,
  skyBounceRgb: look.bounce.skyRgb,
  groundBounceRgb: look.bounce.groundRgb,
  fogColor: look.fog.color,
  fogDensity: look.fog.density,
  fogHeightFalloff: look.fog.heightFalloff,
  clouds: look.clouds,
  ...(look.valleyMist ? { valleyMist: look.valleyMist } : {}),
  ...(look.weather ? { weather: look.weather } : {}),
  alpenglow: look.sky.alpenglow,
  mieHalo: look.sky.mieHalo,
  exposureEv: look.exposureEv,
  grade: look.grade,
  blockLightRgb: look.blockLightRgb,
  nightEmissiveGain: look.nightEmissiveGain,
});

type Rgb = readonly [number, number, number];
interface WorldTimeStageSpec {
  readonly stage: TimeStage;
  readonly sunElevationDeg: number;
  readonly sunAzimuthDeg: number;
  readonly skyColor: string;
  readonly horizonColor: string;
  readonly fogColor: string;
  readonly fogDensity: number;
  readonly ambientRgb: readonly [number, number, number];
}

const byteHex = (v: number): string =>
  Math.max(0, Math.min(255, Math.round(v)))
    .toString(16)
    .padStart(2, '0');
const rgbHex = (rgb: Rgb): string => `#${byteHex(rgb[0])}${byteHex(rgb[1])}${byteHex(rgb[2])}`;
const wrapDeg = (deg: number): number => Math.round((((deg % 360) + 360) % 360) * 100) / 100;
const roundDensity = (v: number): number => Math.round(v * 1e6) / 1e6;

/**
 * Canonical diurnal cycle: each stage's own sun, sky, fog and ambient. A world's look replaces
 * its anchor stage; the other stages are offset from these by the authored sun and fog.
 */
const CANONICAL_STAGES: Readonly<Record<TimeStage, Omit<WorldTimeStageSpec, 'stage'>>> = {
  dawn: {
    sunElevationDeg: 10,
    sunAzimuthDeg: 95,
    skyColor: '#6f87b2',
    horizonColor: '#f2b88a',
    fogColor: '#dfb89c',
    fogDensity: 0.0024,
    ambientRgb: [0.68, 0.62, 0.72],
  },
  noon: {
    sunElevationDeg: 48,
    sunAzimuthDeg: 210,
    skyColor: '#3560a3',
    horizonColor: '#d8e2ec',
    fogColor: '#d8e2ec',
    fogDensity: 0.0024,
    ambientRgb: [0.88, 0.91, 0.96],
  },
  golden_hour: {
    sunElevationDeg: 12,
    sunAzimuthDeg: 235,
    skyColor: '#485c8c',
    horizonColor: '#ffc280',
    fogColor: '#e8c49e',
    fogDensity: 0.0022,
    ambientRgb: [0.82, 0.72, 0.62],
  },
  night: {
    sunElevationDeg: -16,
    sunAzimuthDeg: 315,
    skyColor: '#0b0e14',
    horizonColor: '#181d26',
    fogColor: '#12161d',
    fogDensity: 0.0028,
    ambientRgb: [0.12, 0.13, 0.16],
  },
};

/** The anchor stage a look describes: its sun, sky, fog and ambient. */
const lookStage = (stage: TimeStage, look: ResolvedLook): WorldTimeStageSpec => ({
  stage,
  sunElevationDeg: look.sun.elevationDeg,
  sunAzimuthDeg: wrapDeg(look.sun.azimuthDeg),
  skyColor: rgbHex(look.sky.zenithRgb),
  horizonColor: rgbHex(look.sky.horizonRgb),
  fogColor: look.fog.color,
  fogDensity: look.fog.density,
  ambientRgb: look.bounce.ambientRgb,
});

/**
 * Urban non-anchor atmospheric perspective defaults: crisp daytime sky-haze and deep-indigo
 * city-glow night horizon so distant coarse LOD towers soften cleanly into aerial scatter.
 */
const URBAN_STAGE_OVERRIDES: Readonly<
  Partial<
    Record<
      TimeStage,
      Pick<
        WorldTimeStageSpec,
        'skyColor' | 'horizonColor' | 'fogColor' | 'fogDensity' | 'ambientRgb'
      >
    >
  >
> = {
  noon: {
    skyColor: '#3560a3',
    horizonColor: '#d2dce6',
    fogColor: '#ced8e2',
    fogDensity: 0.0028,
    ambientRgb: [0.88, 0.91, 0.96],
  },
  night: {
    skyColor: '#0b0e14',
    horizonColor: '#181d26',
    fogColor: '#12161d',
    fogDensity: 0.0034,
    ambientRgb: [0.12, 0.13, 0.16],
  },
};

/**
 * Derives the runtime time stages from the resolved look.
 * Precedence:
 * 1. Explicit `look` overrides (`sun_elevation`, `sun_azimuth`, `fog_*`) take precedence over the
 *    selected preset for `look.anchorStage`.
 * 2. Non-anchor stages keep their own canonical diurnal elevation, sky, horizon, fog color and
 *    ambient from `CANONICAL_STAGES` (rotated by the anchor azimuth delta and fog-scaled by the
 *    anchor fog ratio), so explicit stage requests never inherit the anchor stage's noon color or
 *    elevation.
 */
export const deriveTimeStages = (
  look: ResolvedLook,
  urban = false,
): readonly WorldTimeStageSpec[] => {
  const anchor = CANONICAL_STAGES[look.anchorStage];
  const azDelta = look.sun.azimuthDeg - anchor.sunAzimuthDeg;
  const fogScale = look.fog.density / anchor.fogDensity;
  return WORLD_TIME_STAGES.map((stage) => {
    if (stage === look.anchorStage) return lookStage(stage, look);
    const s = CANONICAL_STAGES[stage];
    const base = {
      stage,
      ...s,
      sunAzimuthDeg: wrapDeg(s.sunAzimuthDeg + azDelta),
      fogDensity: roundDensity(s.fogDensity * fogScale),
    };
    const urbanLook = urban ? URBAN_STAGE_OVERRIDES[stage] : undefined;
    if (!urbanLook) return base;
    return {
      ...base,
      skyColor: urbanLook.skyColor,
      horizonColor: urbanLook.horizonColor,
      fogColor: urbanLook.fogColor,
      fogDensity: Math.max(base.fogDensity, urbanLook.fogDensity),
      ambientRgb: urbanLook.ambientRgb,
    };
  });
};
