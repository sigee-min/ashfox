import { mixOklabHex } from './oklch';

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
