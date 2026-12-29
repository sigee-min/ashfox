import { clampByte } from '@ashfox/internal-contracts';

export interface RgbColor {
  r: number;
  g: number;
  b: number;
}

const HEX_DIGITS = '0123456789abcdef';

const byteToHex = (value: number): string => {
  const byte = clampByte(value);
  return HEX_DIGITS[byte >>> 4]! + HEX_DIGITS[byte & 15]!;
};

const hexNibble = (code: number): number => {
  if (code >= 48 && code <= 57) return code - 48;
  if (code >= 97 && code <= 102) return code - 87;
  if (code >= 65 && code <= 70) return code - 55;
  return -1;
};

/** Parse the explicit six-digit colors accepted by authored texture source. */
export const parseSurfaceColor = (value: string): RgbColor => {
  const bytes = typeof value === 'string' && value.length === 7 ? parseHexRgbBytes(value) : null;
  if (!bytes) {
    throw new RangeError('Surface colors must use exactly six hexadecimal digits (#rrggbb).');
  }
  return { r: bytes[0], g: bytes[1], b: bytes[2] };
};

/** Parse `#RRGGBB` or `#RRGGBBAA` into `[0..255]` RGB channels, or `null` when invalid. */
export const parseHexRgbBytes = (
  hex: string | undefined,
  allowBare = false,
): readonly [number, number, number] | null => {
  if (!hex) return null;
  const hasHash = hex.charCodeAt(0) === 35;
  if (!hasHash && !allowBare) return null;
  const start = hasHash ? 1 : 0;
  const len = hex.length - start;
  if (len !== 6 && len !== 8) return null;
  const r0 = hexNibble(hex.charCodeAt(start));
  const r1 = hexNibble(hex.charCodeAt(start + 1));
  const g0 = hexNibble(hex.charCodeAt(start + 2));
  const g1 = hexNibble(hex.charCodeAt(start + 3));
  const b0 = hexNibble(hex.charCodeAt(start + 4));
  const b1 = hexNibble(hex.charCodeAt(start + 5));
  if ((r0 | r1 | g0 | g1 | b0 | b1) < 0) return null;
  return [(r0 << 4) | r1, (g0 << 4) | g1, (b0 << 4) | b1];
};

/** Parse `#RRGGBB` or `#RRGGBBAA` into normalized `[0..1]` RGB channels, or `null` when invalid. */
export const parseHexRgb = (hex: string | undefined): readonly [number, number, number] | null => {
  const bytes = parseHexRgbBytes(hex);
  return bytes ? [bytes[0] / 255, bytes[1] / 255, bytes[2] / 255] : null;
};

/** Format three 8-bit RGB channels `[0..255]` as lowercase `#rrggbb`. */
export const formatRgbHex = (r: number, g: number, b: number): string =>
  `#${byteToHex(r)}${byteToHex(g)}${byteToHex(b)}`;

/** Rec. 709 weighted luminance for three normalized RGB channels. */
export const weightedSrgbLuminance = (r: number, g: number, b: number): number =>
  0.2126 * r + 0.7152 * g + 0.0722 * b;

/** Rec. 709 weighted luminance of a `#rrggbb` hex color in `[0, 1]`. */
export const relativeLuminance = (hex: string): number => {
  const rgb = parseHexRgb(hex);
  return rgb ? weightedSrgbLuminance(rgb[0], rgb[1], rgb[2]) : 0;
};
