import { clamp01 } from '@ashfox/internal-contracts';
import { parseHexRgb } from './color';
import { linearChannelToSrgb, srgbChannelToLinear } from './colorSpace';

export type RampPreset =
  'warm' | 'cool' | 'metal' | 'gem' | 'wood' | 'stone' | 'organic' | 'cloth' | 'emissive' | 'vivid';

export const RAMP_PRESETS: readonly RampPreset[] = Object.freeze([
  'warm',
  'cool',
  'metal',
  'gem',
  'wood',
  'stone',
  'organic',
  'cloth',
  'emissive',
  'vivid',
]);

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

export const oklchToHex = (color: OklchColor): string => {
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
export const shiftHueToward = (hue: number, target: number, amount: number): number => {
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

interface PresetProfile {
  readonly hueThreshold: number;
  readonly tintGain: number;
  readonly tintLimit: number;
  readonly shadowHueTarget: number;
  readonly shadowHuePull: number;
  readonly lightHueTarget: number;
  readonly lightHuePull: number;
  readonly shadowDrop: number;
  readonly lightLift: number;
  readonly shadowChromaScale: number;
  readonly lightChromaScale: number;
}

const makeProfile = (
  shadowHueTarget: number,
  shadowHuePull: number,
  lightHueTarget: number,
  lightHuePull: number,
  shadowDrop: number,
  lightLift: number,
  shadowChromaScale: number,
  lightChromaScale: number,
  hueThreshold = 0.02,
  tintGain = 0,
  tintLimit = 0,
): PresetProfile => ({
  hueThreshold,
  tintGain,
  tintLimit,
  shadowHueTarget,
  shadowHuePull,
  lightHueTarget,
  lightHuePull,
  shadowDrop,
  lightLift,
  shadowChromaScale,
  lightChromaScale,
});

export const PRESET_PROFILES: Readonly<Record<RampPreset, PresetProfile>> = {
  warm: makeProfile(355, 0.28, 78, 0.24, 0.32, 0.38, 0.72, 0.72),
  cool: makeProfile(260, 0.28, 195, 0.22, 0.31, 0.38, 0.74, 0.7),
  metal: makeProfile(252, 0.28, 205, 0.18, 0.36, 0.42, 0.76, 0.44),
  gem: makeProfile(270, 0.24, 190, 0.22, 0.34, 0.4, 0.78, 0.58),
  wood: makeProfile(38, 0.24, 82, 0.22, 0.32, 0.35, 0.68, 0.72),
  stone: makeProfile(250, 0.2, 215, 0.18, 0.31, 0.34, 0.66, 0.72, ACHROMATIC_CHROMA, 2, 0.03),
  organic: makeProfile(210, 0.22, 98, 0.24, 0.23, 0.33, 0.72, 0.76),
  cloth: makeProfile(275, 0.22, 82, 0.18, 0.3, 0.35, 0.7, 0.7),
  emissive: makeProfile(285, 0.14, 88, 0.24, 0.31, 0.4, 0.74, 0.62),
  vivid: makeProfile(275, 0.24, 75, 0.28, 0.32, 0.38, 0.78, 0.74),
};

export const rampFromProfile = (
  baseHex: string,
  p: PresetProfile,
): readonly [string, string, string] => {
  const raw = hexToOklch(baseHex);
  const neutral = raw.c < p.hueThreshold;
  const tint = neutral ? 0 : Math.min(p.tintLimit, raw.c * p.tintGain);
  const shadow = oklchToHex({
    l: raw.l * (1 - p.shadowDrop),
    c: Math.min(0.32, Math.max(tint, raw.c * p.shadowChromaScale)),
    h: neutral ? raw.h : shiftHueToward(raw.h, p.shadowHueTarget, p.shadowHuePull),
  });
  const light = oklchToHex({
    l: raw.l + p.lightLift * (1 - raw.l),
    c: Math.min(0.32, raw.c * p.lightChromaScale),
    h: neutral ? raw.h : shiftHueToward(raw.h, p.lightHueTarget, p.lightHuePull),
  });
  return Object.freeze([shadow, baseHex.toLowerCase(), light]);
};
