import type { ResolvedLook } from './look.ts';
import type { WorldAtmosphereWire } from './worldManifest.ts';

/** Projects the resolved look onto the closed manifest `atmosphere` record. */
export const atmosphereFromLook = (look: ResolvedLook): WorldAtmosphereWire => ({
  preset: look.preset,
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
