import * as THREE from 'three';

export interface LampHazeUniforms {
  readonly uAshfoxLampHazeParams: { value: THREE.Vector4 };
  readonly uAshfoxLampHazeCoolTint: { value: THREE.Color };
}

/** Bounded physical scattering parameters keeping warm lamp halos tight against cold night air. */
const LAMP_HAZE_CONFIG = Object.freeze({
  minSigma: 0.001,
  maxSigma: 0.022,
  fogSigmaScale: 1.8,
  mistSigmaScale: 0.9,
  rainSigmaBoost: 0.009,
  baseLocalExtinction: 0.095,
  rainExtinctionBoost: 0.085,
  maxRangeScale: 0.72,
  hdrRolloffCap: 0.24,
  nightCoolSeparation: 0.78,
});

/** Allocates reusable lamp haze uniforms once per atmosphere instance (zero per-frame allocations). */
export function createLampHazeUniforms(): LampHazeUniforms {
  return {
    uAshfoxLampHazeParams: {
      value: new THREE.Vector4(
        LAMP_HAZE_CONFIG.minSigma,
        LAMP_HAZE_CONFIG.baseLocalExtinction,
        LAMP_HAZE_CONFIG.maxRangeScale,
        LAMP_HAZE_CONFIG.hdrRolloffCap,
      ),
    },
    uAshfoxLampHazeCoolTint: { value: new THREE.Color(0.06, 0.09, 0.16) },
  };
}

/** Syncs extinction-bounded lamp haze and cool ambient skylight separation in linear HDR. */
export function syncLampHazeUniforms(
  uniforms: LampHazeUniforms,
  fogDensity: number,
  mistDensity: number,
  rainIntensity: number,
  horizonDaylight: number,
  skyHorizon: THREE.Color,
): void {
  const rain = Math.min(1, Math.max(0, rainIntensity));
  const day = Math.min(1, Math.max(0, horizonDaylight));
  const rawSigma =
    Math.max(0, fogDensity) * LAMP_HAZE_CONFIG.fogSigmaScale +
    Math.max(0, mistDensity) * LAMP_HAZE_CONFIG.mistSigmaScale +
    rain * LAMP_HAZE_CONFIG.rainSigmaBoost;
  const sigma = Math.min(LAMP_HAZE_CONFIG.maxSigma, Math.max(0, rawSigma));
  const localExt =
    LAMP_HAZE_CONFIG.baseLocalExtinction + rain * LAMP_HAZE_CONFIG.rainExtinctionBoost;
  const hdrCap = LAMP_HAZE_CONFIG.hdrRolloffCap * (1 - 0.55 * day);
  uniforms.uAshfoxLampHazeParams.value.set(sigma, localExt, LAMP_HAZE_CONFIG.maxRangeScale, hdrCap);
  const nightW = (1 - day) * LAMP_HAZE_CONFIG.nightCoolSeparation;
  uniforms.uAshfoxLampHazeCoolTint.value.setRGB(
    skyHorizon.r * (0.28 + 0.08 * nightW),
    skyHorizon.g * (0.36 + 0.14 * nightW),
    skyHorizon.b * (0.58 + 0.34 * nightW),
  );
}
