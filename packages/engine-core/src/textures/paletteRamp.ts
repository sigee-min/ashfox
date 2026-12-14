import { type RampPreset, rampFromProfile, PRESET_PROFILES, mixOklabHex } from './oklch';

/**
 * Generate a hue-shifted 3-stop [shadow, base, light] ramp in OKLCH space. The authored
 * base is the ramp anchor and is returned unchanged; shadow and light are derived from
 * its own lightness, never from a clamped or contrast-lifted copy.
 */
export const generateHueShiftedRamp = (
  baseHex: string,
  preset: RampPreset,
): readonly [string, string, string] => rampFromProfile(baseHex, PRESET_PROFILES[preset]);

/** The one 5-tone expansion: OKLab midpoints between [shadow, base, light]. */
export const expandRampFive = (
  stops: readonly [string, string, string],
): readonly [string, string, string, string, string] =>
  Object.freeze([
    stops[0],
    mixOklabHex(stops[0], stops[1], 0.5),
    stops[1],
    mixOklabHex(stops[1], stops[2], 0.5),
    stops[2],
  ]);
