import { ART_DIRECTION_BOUNDS } from './artDirection.ts';
import type { ResolvedLook } from './look.ts';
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
