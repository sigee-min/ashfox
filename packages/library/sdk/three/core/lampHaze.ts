import * as THREE from 'three';

export interface LampHazeUniforms {
  readonly uAshfoxRoomLight: { value: THREE.Vector2 };
  readonly uAshfoxRoomSky: { value: THREE.Color };
  readonly uAshfoxRoomAlbedo: { value: THREE.Color };
  readonly uAshfoxRooms: { value: THREE.DataTexture | null };
  readonly uAshfoxRoomCell: { value: number };
  readonly uAshfoxLampFrame: { value: THREE.Matrix4 };
  readonly uAshfoxIdlePoolSize: { value: number };
  readonly uAshfoxLampRooms: { value: Float32Array };
  readonly uAshfoxLampHazeParams: { value: THREE.Vector4 };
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
});

/** Allocates reusable lamp haze uniforms once per atmosphere instance (zero per-frame allocations). */
export function createLampHazeUniforms(): LampHazeUniforms {
  return {
    uAshfoxRoomLight: { value: new THREE.Vector2(1, 0) },
    uAshfoxRoomSky: { value: new THREE.Color(0) },
    uAshfoxRoomAlbedo: { value: new THREE.Color(0) },
    uAshfoxRooms: { value: null },
    uAshfoxRoomCell: { value: 0 },
    uAshfoxLampFrame: { value: new THREE.Matrix4() },
    uAshfoxIdlePoolSize: { value: 0 },
    // An open box for scenes with point lights but no world pool. Three reads the first component.
    uAshfoxLampRooms: { value: new Float32Array(6) },
    uAshfoxLampHazeParams: {
      value: new THREE.Vector4(
        LAMP_HAZE_CONFIG.minSigma,
        LAMP_HAZE_CONFIG.baseLocalExtinction,
        LAMP_HAZE_CONFIG.maxRangeScale,
        LAMP_HAZE_CONFIG.hdrRolloffCap,
      ),
    },
  };
}

/** Syncs extinction-bounded lamp haze parameters in linear HDR. */
export function syncLampHazeUniforms(
  uniforms: LampHazeUniforms,
  fogDensity: number,
  mistDensity: number,
  rainIntensity: number,
  horizonDaylight: number,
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
}
