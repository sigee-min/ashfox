/**
 * Named model colour channels: the delivered layout and the tone law. The compiler and the
 * Three.js SDK run this file; the Bevy SDK implements the same law. Change both together.
 */

/** Tone steps per channel. Entry 0 is a fixed texel; entry 1 + 5 * channel + tone is painted. */
export const CHANNEL_TONES = 5;
/** Far-tier vertex attribute: the entry id in x. */
export const CHANNEL_ENTRY_ATTRIBUTE = '_ASHFOX_ENTRY';

export interface ColorChannel {
  readonly name: string;
  /** The authored shadow to light steps; the middle one is the default colour. */
  readonly tones: readonly string[];
}

export interface ChannelLayout {
  readonly revision: string;
  readonly channels: readonly ColorChannel[];
}

export interface OklchColor {
  readonly l: number;
  readonly c: number;
  readonly h: number;
}

export type LinearTriple = readonly [number, number, number];

export const linearToOklch = ([r, g, b]: LinearTriple): OklchColor => {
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
    h: c < 1e-6 ? 0 : ((Math.atan2(bv, a) * 180) / Math.PI + 360) % 360,
  };
};

const unclampedLinear = (l: number, c: number, h: number): LinearTriple => {
  const rad = (h * Math.PI) / 180;
  const a = c * Math.cos(rad);
  const bv = c * Math.sin(rad);
  const l_ = l + 0.3963377774 * a + 0.2158037573 * bv;
  const m_ = l - 0.1055613458 * a - 0.0638541728 * bv;
  const s_ = l - 0.0894841775 * a - 1.291485548 * bv;
  const long = l_ * l_ * l_;
  const medium = m_ * m_ * m_;
  const short = s_ * s_ * s_;
  return [
    +4.0767416621 * long - 3.3077115913 * medium + 0.2309699292 * short,
    -1.2684380046 * long + 2.6097574011 * medium - 0.3413193965 * short,
    -0.0041960863 * long - 0.7034186147 * medium + 1.707614701 * short,
  ];
};

const inGamut = (rgb: LinearTriple): boolean => rgb.every((v) => v >= -1e-4 && v <= 1.0001);

/** Chroma is reduced until the colour fits sRGB; lightness and hue stay. */
export const oklchToLinear = ({ l, c, h }: OklchColor): LinearTriple => {
  const light = Math.max(0, Math.min(1, l));
  let low = 0;
  let high = Math.max(0, c);
  if (inGamut(unclampedLinear(light, high, h))) low = high;
  else
    for (let i = 0; i < 14; i += 1) {
      const mid = (low + high) * 0.5;
      if (inGamut(unclampedLinear(light, mid, h))) low = mid;
      else high = mid;
    }
  return unclampedLinear(light, low, h);
};

// Below this OKLCH chroma a hue carries no meaning.
const NEUTRAL_CHROMA = 0.02;

/** One authored tone of a channel whose default `base` is replaced by `to`. */
export const recolorTone = (tone: OklchColor, base: OklchColor, to: OklchColor): OklchColor => {
  const l =
    tone.l < base.l
      ? to.l * (tone.l / base.l)
      : to.l + ((1 - to.l) * (tone.l - base.l)) / (1 - base.l || 1);
  // A neutral default carries its tints as added chroma; a neutral colour stays neutral.
  const c =
    to.c < NEUTRAL_CHROMA
      ? to.c
      : base.c < NEUTRAL_CHROMA
        ? Math.max(0, to.c + tone.c - base.c)
        : (to.c * tone.c) / base.c;
  const turn = tone.c < NEUTRAL_CHROMA || base.c < NEUTRAL_CHROMA ? 0 : tone.h - base.h;
  return { l, c, h: (to.h + turn + 360) % 360 };
};

const channelLinear = (hex: string): LinearTriple => {
  const value = Number.parseInt(hex.slice(1), 16);
  const decode = (byte: number) => {
    const c = byte / 255;
    return c <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4;
  };
  return [decode(value >> 16), decode((value >> 8) & 255), decode(value & 255)];
};

const channelHex = (rgb: LinearTriple): string =>
  '#' +
  rgb
    .map((linear) => {
      const v = Math.max(0, Math.min(1, linear));
      const s = v <= 0.0031308 ? v * 12.92 : 1.055 * v ** (1 / 2.4) - 0.055;
      return Math.round(s * 255)
        .toString(16)
        .padStart(2, '0');
    })
    .join('');

/** The five steps of a channel for another `#rrggbb` colour. The default keeps its authored steps. */
export const channelTones = (authored: readonly string[], color: string): readonly string[] => {
  const next = color.toLowerCase();
  if (next === authored[2]) return authored;
  const base = linearToOklch(channelLinear(authored[2]!));
  const to = linearToOklch(channelLinear(next));
  return authored.map((hex, step) =>
    step === 2
      ? next
      : channelHex(oklchToLinear(recolorTone(linearToOklch(channelLinear(hex)), base, to))),
  );
};
