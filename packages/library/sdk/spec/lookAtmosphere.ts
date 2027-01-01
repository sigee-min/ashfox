import type { LookTimeKey, ResolvedLook } from './look.ts';
import type { WorldAtmosphereWire } from './lookWire.ts';

/** Projects the resolved look onto the closed manifest `atmosphere` record. */
export const atmosphereFromLook = (look: ResolvedLook): WorldAtmosphereWire => ({
  planet: look.planet,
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

type Rgb = readonly [number, number, number];
const byteHex = (v: number): string =>
  Math.max(0, Math.min(255, Math.round(v)))
    .toString(16)
    .padStart(2, '0');
const rgbHex = (rgb: Rgb): string => `#${byteHex(rgb[0])}${byteHex(rgb[1])}${byteHex(rgb[2])}`;
const wrapDeg = (deg: number): number => Math.round((((deg % 360) + 360) % 360) * 100) / 100;
const roundDensity = (v: number): number => Math.round(v * 1e6) / 1e6;

// Preserve relative azimuth and fog while applying world overrides at the anchor.
export const deriveTimeStages = (look: ResolvedLook): readonly LookTimeKey[] => {
  const anchor = look.timeline.find((k) => k.stage === look.anchorStage)!;
  const delta = look.sun.azimuthDeg - anchor.sunAzimuthDeg;
  const scale = anchor.fogDensity > 0 ? look.fog.density / anchor.fogDensity : 1;
  return look.timeline.map((k) => {
    if (k === anchor)
      return {
        ...k,
        sunElevationDeg: look.sun.elevationDeg,
        sunAzimuthDeg: wrapDeg(look.sun.azimuthDeg),
        skyColor: rgbHex(look.sky.zenithRgb),
        horizonColor: rgbHex(look.sky.horizonRgb),
        fogColor: look.fog.color,
        fogDensity: look.fog.density,
        ambientRgb: look.bounce.ambientRgb,
        sunKeyRgb: look.sun.keyRgb,
        skyBounceRgb: look.bounce.skyRgb,
        groundBounceRgb: look.bounce.groundRgb,
      };
    const fogDensity = roundDensity(k.fogDensity * scale);
    return {
      ...k,
      sunAzimuthDeg: wrapDeg(k.sunAzimuthDeg + delta),
      fogDensity,
    };
  });
};
