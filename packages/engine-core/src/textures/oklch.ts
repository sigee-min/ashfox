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
  const r = srgbChannelToLinear(sr),
    g = srgbChannelToLinear(sg),
    b = srgbChannelToLinear(sb);
  const l = Math.cbrt(0.4122214708 * r + 0.5363325363 * g + 0.0514459929 * b);
  const m = Math.cbrt(0.2119034982 * r + 0.6806995451 * g + 0.1073969566 * b);
  const s = Math.cbrt(0.0883024619 * r + 0.2817188376 * g + 0.6299787005 * b);
  const L = 0.2104542553 * l + 0.793617785 * m - 0.0040720468 * s;
  const a = 1.9779984951 * l - 2.428592205 * m + 0.4505937099 * s;
  const bv = 0.0259040371 * l + 0.7827717662 * m - 0.808675766 * s;
  const c = Math.hypot(a, bv);
  const h = c < ACHROMATIC_CHROMA ? 0 : ((Math.atan2(bv, a) * 180) / Math.PI + 360) % 360;
  return { l: L, c, h };
};

const oklchToLinearRgb = (color: OklchColor): readonly [number, number, number] => {
  const rad = (color.h * Math.PI) / 180;
  const a = color.c * Math.cos(rad);
  const bv = color.c * Math.sin(rad);
  const l_ = color.l + 0.3963377774 * a + 0.2158037573 * bv;
  const m_ = color.l - 0.1055613458 * a - 0.0638541728 * bv;
  const s_ = color.l - 0.0894841775 * a - 1.291485548 * bv;
  const l = l_ * l_ * l_,
    m = m_ * m_ * m_,
    s = s_ * s_ * s_;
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

const shortestHueDelta = (from: number, to: number): number => ((to - from + 540) % 360) - 180;

/**
 * Rotate `hue` toward `target` along the shortest arc. The rotation is
 * `amount * sin(delta)` degrees-scaled, so it fades to zero at the antipode
 * (target + 180) instead of flipping direction there: a 1-degree hue sweep
 * always yields a continuous result.
 */
export const shiftHueToward = (hue: number, target: number, amount: number): number => {
  const delta = (shortestHueDelta(hue, target) * Math.PI) / 180;
  return (hue + (amount * Math.sin(delta) * 180) / Math.PI + 360) % 360;
};

const toOklab = (hex: string): readonly [number, number, number] => {
  const { l, c, h } = hexToOklch(hex);
  const rad = (h * Math.PI) / 180;
  return [l, c * Math.cos(rad), c * Math.sin(rad)];
};

/**
 * The one colour-blend authority: linear interpolation in OKLab (L, a, b), then the
 * shared chroma-reducing gamut map. Unlike polar LCh it cannot invent hues that
 * appear in neither endpoint, and a near-neutral endpoint carries no stray hue.
 */
export const mixOklabHex = (leftHex: string, rightHex: string, t: number): string => {
  const a = toOklab(leftHex);
  const b = toOklab(rightHex);
  const w = clamp01(t);
  const l = a[0] + (b[0] - a[0]) * w;
  const ca = a[1] + (b[1] - a[1]) * w;
  const cb = a[2] + (b[2] - a[2]) * w;
  const c = Math.hypot(ca, cb);
  const h = c < ACHROMATIC_CHROMA ? 0 : ((Math.atan2(cb, ca) * 180) / Math.PI + 360) % 360;
  return oklchToHex({ l, c, h });
};

const neutralResponse = { hueThreshold: 0.02, tintGain: 0, tintLimit: 0 };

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

export const PRESET_PROFILES: Readonly<Record<RampPreset, PresetProfile>> = {
  warm: {
    ...neutralResponse,
    shadowHueTarget: 355,
    shadowHuePull: 0.28,
    lightHueTarget: 78,
    lightHuePull: 0.24,
    shadowDrop: 0.2,
    lightLift: 0.2,
    shadowChromaScale: 0.84,
    lightChromaScale: 0.88,
  },
  cool: {
    ...neutralResponse,
    shadowHueTarget: 260,
    shadowHuePull: 0.28,
    lightHueTarget: 195,
    lightHuePull: 0.22,
    shadowDrop: 0.19,
    lightLift: 0.2,
    shadowChromaScale: 0.86,
    lightChromaScale: 0.85,
  },
  metal: {
    ...neutralResponse,
    shadowHueTarget: 252,
    shadowHuePull: 0.28,
    lightHueTarget: 205,
    lightHuePull: 0.18,
    shadowDrop: 0.22,
    lightLift: 0.26,
    shadowChromaScale: 0.9,
    lightChromaScale: 0.55,
  },
  gem: {
    ...neutralResponse,
    shadowHueTarget: 270,
    shadowHuePull: 0.24,
    lightHueTarget: 190,
    lightHuePull: 0.22,
    shadowDrop: 0.21,
    lightLift: 0.24,
    shadowChromaScale: 0.92,
    lightChromaScale: 0.72,
  },
  wood: {
    ...neutralResponse,
    shadowHueTarget: 38,
    shadowHuePull: 0.24,
    lightHueTarget: 82,
    lightHuePull: 0.22,
    shadowDrop: 0.2,
    lightLift: 0.19,
    shadowChromaScale: 0.8,
    lightChromaScale: 0.88,
  },
  stone: {
    hueThreshold: ACHROMATIC_CHROMA,
    tintGain: 2,
    tintLimit: 0.03,
    shadowHueTarget: 250,
    shadowHuePull: 0.2,
    lightHueTarget: 215,
    lightHuePull: 0.14,
    shadowDrop: 0.19,
    lightLift: 0.18,
    shadowChromaScale: 0.78,
    lightChromaScale: 0.78,
  },
  organic: {
    ...neutralResponse,
    shadowHueTarget: 210,
    shadowHuePull: 0.22,
    lightHueTarget: 98,
    lightHuePull: 0.24,
    shadowDrop: 0.2,
    lightLift: 0.2,
    shadowChromaScale: 0.84,
    lightChromaScale: 0.92,
  },
  cloth: {
    ...neutralResponse,
    shadowHueTarget: 275,
    shadowHuePull: 0.22,
    lightHueTarget: 82,
    lightHuePull: 0.18,
    shadowDrop: 0.18,
    lightLift: 0.19,
    shadowChromaScale: 0.82,
    lightChromaScale: 0.86,
  },
  emissive: {
    ...neutralResponse,
    shadowHueTarget: 285,
    shadowHuePull: 0.14,
    lightHueTarget: 88,
    lightHuePull: 0.24,
    shadowDrop: 0.19,
    lightLift: 0.22,
    shadowChromaScale: 0.88,
    lightChromaScale: 0.78,
  },
  vivid: {
    ...neutralResponse,
    shadowHueTarget: 275,
    shadowHuePull: 0.24,
    lightHueTarget: 75,
    lightHuePull: 0.28,
    shadowDrop: 0.2,
    lightLift: 0.22,
    shadowChromaScale: 0.92,
    lightChromaScale: 0.92,
  },
};

/** Minimum target luminance for rendered shadows. */
export const SAFE_SHADOW_LUMA = 0.145;

/**
 * Lift a derived shadow toward the safe-dark floor, but never to or past the base
 * lightness: a base that is itself near the floor yields a compressed ramp the audit
 * reports, never a rewritten base.
 */
const liftDerivedShadow = (color: OklchColor, baseL: number): string => {
  let hex = oklchToHex(color);
  const ceiling = baseL - 0.04;
  for (let l = color.l; relativeLuminance(hex) < SAFE_SHADOW_LUMA && l < ceiling;) {
    l = Math.min(ceiling, l + 0.01);
    hex = oklchToHex({ l, c: color.c, h: color.h });
  }
  return hex;
};

/**
 * Generate a hue-shifted 3-stop [shadow, base, light] ramp in OKLCH space. The authored
 * base is the ramp anchor and is returned unchanged; shadow and light are derived from
 * its own lightness, never from a clamped or contrast-lifted copy.
 */
export const generateHueShiftedRamp = (
  baseHex: string,
  preset: RampPreset,
): readonly [string, string, string] => rampFromProfile(baseHex, PRESET_PROFILES[preset]);

export const rampFromProfile = (
  baseHex: string,
  p: PresetProfile,
): readonly [string, string, string] => {
  const raw = hexToOklch(baseHex);
  const neutral = raw.c < p.hueThreshold;
  const tint = neutral ? 0 : Math.min(p.tintLimit, raw.c * p.tintGain);
  const shadow = liftDerivedShadow(
    {
      l: Math.max(0, raw.l - p.shadowDrop),
      c: Math.min(0.32, Math.max(tint, raw.c * p.shadowChromaScale)),
      h: neutral ? raw.h : shiftHueToward(raw.h, p.shadowHueTarget, p.shadowHuePull),
    },
    raw.l,
  );
  const light = oklchToHex({
    l: Math.min(1, raw.l + p.lightLift),
    c: Math.min(0.32, raw.c * p.lightChromaScale),
    h: neutral ? raw.h : shiftHueToward(raw.h, p.lightHueTarget, p.lightHuePull),
  });
  return Object.freeze([shadow, baseHex.toLowerCase(), light]);
};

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
