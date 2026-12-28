import type { TypedDesign } from '../project/program/syntax/schemas';
import { clamp01 } from '@ashfox/internal-contracts';
import { parseHexRgb } from './color';
import { linearChannelToSrgb, srgbChannelToLinear } from './colorSpace';

export interface OklchColor {
  readonly l: number;
  readonly c: number;
  readonly h: number;
}

const ACHROMATIC_CHROMA = 1e-6;
const HEX_DIGITS = '0123456789abcdef';

/** Parse a #rrggbb hex string to normalized [0..1] RGB triple. */
export const hexToRgb01 = (hex: string): readonly [number, number, number] =>
  parseHexRgb(hex) ?? [0, 0, 0];

const formatHexChannel = (v: number): string => {
  const n = Math.max(0, Math.min(255, Math.round(clamp01(v) * 255)));
  return HEX_DIGITS[n >>> 4]! + HEX_DIGITS[n & 15]!;
};

/** Weighted luminance of gamma-encoded sRGB channels normalized to [0, 1]. */
export const weightedSrgbLuminance = (r: number, g: number, b: number): number =>
  0.2126 * r + 0.7152 * g + 0.0722 * b;

export const relativeLuminance = (hex: string): number => weightedSrgbLuminance(...hexToRgb01(hex));

export const hexToOklch = (hex: string): OklchColor => {
  const [sr, sg, sb] = hexToRgb01(hex);
  const r = srgbChannelToLinear(sr);
  const g = srgbChannelToLinear(sg);
  const b = srgbChannelToLinear(sb);
  const l = Math.cbrt(0.4122214708 * r + 0.5363325363 * g + 0.0514459929 * b);
  const m = Math.cbrt(0.2119034982 * r + 0.6806995451 * g + 0.1073969566 * b);
  const s = Math.cbrt(0.0883024619 * r + 0.2817188376 * g + 0.6299787005 * b);
  const L = 0.2104542553 * l + 0.793617785 * m - 0.0040720468 * s;
  const a = 1.9779984951 * l - 2.428592205 * m + 0.4505937099 * s;
  const bv = 0.0259040371 * l + 0.7827717662 * m - 0.808675766 * s;
  const c = Math.hypot(a, bv);
  return {
    l: L,
    c,
    h: c < ACHROMATIC_CHROMA ? 0 : ((Math.atan2(bv, a) * 180) / Math.PI + 360) % 360,
  };
};

const oklchToLinearRgb = (color: OklchColor): readonly [number, number, number] => {
  const rad = (color.h * Math.PI) / 180;
  const a = color.c * Math.cos(rad);
  const bv = color.c * Math.sin(rad);
  const l_ = color.l + 0.3963377774 * a + 0.2158037573 * bv;
  const m_ = color.l - 0.1055613458 * a - 0.0638541728 * bv;
  const s_ = color.l - 0.0894841775 * a - 1.291485548 * bv;
  const l = l_ * l_ * l_;
  const m = m_ * m_ * m_;
  const s = s_ * s_ * s_;
  return [
    +4.0767416621 * l - 3.3077115913 * m + 0.2309699292 * s,
    -1.2684380046 * l + 2.6097574011 * m - 0.3413193965 * s,
    -0.0041960863 * l - 0.7034186147 * m + 1.707614701 * s,
  ];
};

const inGamut = (rgb: readonly [number, number, number]): boolean =>
  rgb[0] >= -1e-4 &&
  rgb[0] <= 1.0001 &&
  rgb[1] >= -1e-4 &&
  rgb[1] <= 1.0001 &&
  rgb[2] >= -1e-4 &&
  rgb[2] <= 1.0001;

const oklchToHex = (color: OklchColor): string => {
  const l = clamp01(color.l);
  let low = 0;
  let high = Math.max(0, color.c);
  if (!inGamut(oklchToLinearRgb({ l, c: high, h: color.h }))) {
    for (let i = 0; i < 14; i += 1) {
      const mid = (low + high) * 0.5;
      if (inGamut(oklchToLinearRgb({ l, c: mid, h: color.h }))) low = mid;
      else high = mid;
    }
  } else {
    low = high;
  }
  const [r, g, b] = oklchToLinearRgb({ l, c: low, h: color.h });
  return (
    '#' +
    formatHexChannel(linearChannelToSrgb(r)) +
    formatHexChannel(linearChannelToSrgb(g)) +
    formatHexChannel(linearChannelToSrgb(b))
  );
};

/**
 * Rotate `hue` toward `target` along the shortest arc. The rotation is
 * `amount * sin(delta)` degrees-scaled, so it fades to zero at the antipode
 * (target + 180) instead of flipping direction there: a 1-degree hue sweep
 * always yields a continuous result.
 */
const shiftHueToward = (hue: number, target: number, amount: number): number => {
  const delta = ((((target - hue + 540) % 360) - 180) * Math.PI) / 180;
  return (hue + (amount * Math.sin(delta) * 180) / Math.PI + 360) % 360;
};

/**
 * The one colour-blend authority: linear interpolation in OKLab (L, a, b), then the
 * shared chroma-reducing gamut map. Unlike polar LCh it cannot invent hues that
 * appear in neither endpoint, and a near-neutral endpoint carries no stray hue.
 */
export const mixOklabHex = (leftHex: string, rightHex: string, t: number): string => {
  const left = hexToOklch(leftHex);
  const right = hexToOklch(rightHex);
  const lr = (left.h * Math.PI) / 180;
  const rr = (right.h * Math.PI) / 180;
  const w = clamp01(t);
  const l = left.l + (right.l - left.l) * w;
  const ca = left.c * Math.cos(lr) + (right.c * Math.cos(rr) - left.c * Math.cos(lr)) * w;
  const cb = left.c * Math.sin(lr) + (right.c * Math.sin(rr) - left.c * Math.sin(lr)) * w;
  const c = Math.hypot(ca, cb);
  return oklchToHex({
    l,
    c,
    h: c < ACHROMATIC_CHROMA ? 0 : ((Math.atan2(cb, ca) * 180) / Math.PI + 360) % 360,
  });
};

type RampProfile = Extract<TypedDesign, { schema: 'ramp_profile' }>['value'];

export const rampFromProfile = (
  baseHex: string,
  p: RampProfile,
): readonly [string, string, string] => {
  const raw = hexToOklch(baseHex);
  const neutral = raw.c < p.hue_threshold;
  const tint = neutral ? 0 : Math.min(p.tint_limit, raw.c * p.tint_gain);
  const shadow = oklchToHex({
    l: raw.l * (1 - p.shadow_drop),
    c: Math.min(0.32, Math.max(tint, raw.c * p.shadow_chroma_scale)),
    h: neutral ? raw.h : shiftHueToward(raw.h, p.shadow_hue_target, p.shadow_hue_pull),
  });
  const light = oklchToHex({
    l: raw.l + p.light_lift * (1 - raw.l),
    c: Math.min(0.32, raw.c * p.light_chroma_scale),
    h: neutral ? raw.h : shiftHueToward(raw.h, p.light_hue_target, p.light_hue_pull),
  });
  return Object.freeze([shadow, baseHex.toLowerCase(), light]);
};
