import { clamp01 } from '@ashfox/internal-contracts';
import { parseHexRgb, parseHexRgbBytes, parseSurfaceColor } from './color';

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
export type SrgbRgb = readonly [number, number, number] & { readonly [srgbBrand]: true };
/** Linear 0..1 RGB: an albedo or a dimensionless multiplier in linear light. */
export type LinearRgb = readonly [number, number, number] & { readonly [linearBrand]: true };

/** IEC 61966-2-1 sRGB decode of one 0..1 channel. */
export const srgbChannelToLinear = (c: number): number =>
  c <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4;

/** IEC 61966-2-1 sRGB encode of one channel, clamped to 0..1. For hex and debug output only. */
export const linearChannelToSrgb = (c: number): number => {
  const v = clamp01(c);
  return v <= 0.0031308 ? v * 12.92 : 1.055 * v ** (1 / 2.4) - 0.055;
};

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
export const linearFactor = (r: number, g: number, b: number): LinearRgb => {
  const rgb: Rgb = [r, g, b];
  return rgb as LinearRgb;
};

export const toLinear = (c: SrgbRgb): LinearRgb =>
  linearFactor(srgbChannelToLinear(c[0]), srgbChannelToLinear(c[1]), srgbChannelToLinear(c[2]));

export const SRGB_BYTE_TO_LINEAR = Float64Array.from({ length: 256 }, (_, i) =>
  srgbChannelToLinear(i / 255),
);

/** Parses `#RRGGBB`, `#RRGGBBAA`, or bare `RRGGBB` hex into `[0..255]` RGB bytes. */
export const parseHexBytes = (
  hex: string | undefined,
  allowBare = true,
): readonly [number, number, number] | null => parseHexRgbBytes(hex, allowBare);

/** Converts `#rrggbb` (or bare `rrggbb`) sRGB hex into a linear `[0, 1]` RGB triple. */
export const hexToLinear = (hex: string): LinearRgb => {
  const bytes = parseHexBytes(hex);
  if (!bytes) return linearFactor(0, 0, 0);
  return linearFactor(
    SRGB_BYTE_TO_LINEAR[bytes[0]]!,
    SRGB_BYTE_TO_LINEAR[bytes[1]]!,
    SRGB_BYTE_TO_LINEAR[bytes[2]]!,
  );
};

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
