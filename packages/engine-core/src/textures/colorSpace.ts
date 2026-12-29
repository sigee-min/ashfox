import { linearChannelToSrgb, srgbChannelToLinear } from '@ashfox/internal-contracts';
import { formatRgbHex, parseHexRgb, parseHexRgbBytes, parseSurfaceColor } from './color';

/**
 * Color-space owner for every value that ends up in a vertex color stream.
 *
 * glTF `COLOR_0` and three.js vertex and instance colors are linear. Authored colors
 * (hex palettes, eyeballed RGB constants, texture bytes) are sRGB-encoded. The two
 * brands below keep those apart: only `toLinear` turns an sRGB triple into the linear
 * triple a vertex color writer accepts, and dimensionless multipliers (tints, AO, sky
 * occlusion) enter through `linearFactor`.
 */
declare const srgbBrand: unique symbol;
declare const linearBrand: unique symbol;

/** sRGB-encoded 0..1 RGB, as authored by hand or read from a texture. */
type SrgbRgb = readonly [number, number, number] & { readonly [srgbBrand]: true };
/** Linear 0..1 RGB: an albedo or a dimensionless multiplier in linear light. */
export type LinearRgb = readonly [number, number, number] & { readonly [linearBrand]: true };

type Rgb = readonly [number, number, number];

/** Declares an authored (eyeballed) sRGB color constant. */
export const srgb = (r: number, g: number, b: number): SrgbRgb => {
  const rgb: Rgb = [r, g, b];
  return rgb as SrgbRgb;
};

/** Declares an sRGB color from `#rrggbb`. */
export const srgbFromHex = (hex: string): SrgbRgb => {
  const rgb = parseSurfaceColor(hex);
  return srgb(rgb.r / 255, rgb.g / 255, rgb.b / 255);
};

/** Decodes an optional `#rrggbb[aa]` authored tint to linear, or `null` when absent or invalid. */
export const linearTintFromHex = (hex: string | undefined): LinearRgb | null => {
  const rgb = parseHexRgb(hex);
  return rgb ? toLinear(srgb(rgb[0], rgb[1], rgb[2])) : null;
};

/** Declares a dimensionless linear multiplier (tint, occlusion, light factor). */
const linearFactor = (r: number, g: number, b: number): LinearRgb => {
  const rgb: Rgb = [r, g, b];
  return rgb as LinearRgb;
};

export const toLinear = (c: SrgbRgb): LinearRgb =>
  linearFactor(srgbChannelToLinear(c[0]), srgbChannelToLinear(c[1]), srgbChannelToLinear(c[2]));

export const SRGB_BYTE_TO_LINEAR = Float64Array.from({ length: 256 }, (_, i) =>
  srgbChannelToLinear(i / 255),
);

const SRGB_LUT_SIZE = 16384;
const LINEAR_TO_SRGB_LUT = (() => {
  const lut = new Int16Array(SRGB_LUT_SIZE);
  const exact = (c: number): number => Math.round(linearChannelToSrgb(c) * 255);
  for (let i = 0; i < SRGB_LUT_SIZE; i += 1) {
    const lo = exact(i / SRGB_LUT_SIZE);
    const hi = exact((i + 1) / SRGB_LUT_SIZE);
    lut[i] = lo === hi ? lo : -1;
  }
  return lut;
})();

/** Exact quantized sRGB byte (`0..255`) from a linear `[0, 1]` channel using a verified LUT. */
export const linearToSrgbByte = (c: number): number => {
  if (!(c > 0)) return 0;
  if (c >= 1) return 255;
  const cached = LINEAR_TO_SRGB_LUT[(c * SRGB_LUT_SIZE) | 0]!;
  return cached >= 0 ? cached : Math.round(linearChannelToSrgb(c) * 255);
};

/** Decode a 6-digit `#rrggbb` or `rrggbb` hex string to linear `[0, 1]` RGB, defaulting to white when malformed. */
export const hexToLinearRgb = (hex: string): readonly [number, number, number] => {
  const hasHash = hex.charCodeAt(0) === 35;
  const bytes = hex.length === (hasHash ? 7 : 6) ? parseHexRgbBytes(hex, true) : null;
  return bytes
    ? [
        SRGB_BYTE_TO_LINEAR[bytes[0]]!,
        SRGB_BYTE_TO_LINEAR[bytes[1]]!,
        SRGB_BYTE_TO_LINEAR[bytes[2]]!,
      ]
    : [1, 1, 1];
};

/** Encode a linear `[0, 1]` RGB triple as lowercase `#rrggbb` sRGB hex. */
export const linearRgbToHex = (rgb: readonly [number, number, number]): string =>
  formatRgbHex(linearToSrgbByte(rgb[0]), linearToSrgbByte(rgb[1]), linearToSrgbByte(rgb[2]));

/** Averages sRGB texel bytes in linear light (decode first, then average). */
interface SrgbTexelAverage {
  add(r: number, g: number, b: number): void;
  result(fallback: LinearRgb): LinearRgb;
}

export const createSrgbTexelAverage = (): SrgbTexelAverage => {
  let [sr, sg, sb, n] = [0, 0, 0, 0];
  return {
    add: (r, g, b) => {
      sr += SRGB_BYTE_TO_LINEAR[r]!;
      sg += SRGB_BYTE_TO_LINEAR[g]!;
      sb += SRGB_BYTE_TO_LINEAR[b]!;
      n += 1;
    },
    result: (fallback) => (n === 0 ? fallback : linearFactor(sr / n, sg / n, sb / n)),
  };
};
