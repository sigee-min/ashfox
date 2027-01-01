import type { TypedDesign } from '../project/program/syntax/schemas';
import { clamp01, srgbChannelToLinear } from '@ashfox/internal-contracts';
import { linearToOklch, oklchToLinear, type OklchColor } from '../../../library/sdk/spec/channels';
import { parseHexRgb } from './color';
import { linearRgbToHex } from './colorSpace';

// Below this OKLab chroma a blend has no hue.
const ACHROMATIC_CHROMA = 1e-6;

/** Parse a #rrggbb hex string to normalized [0..1] RGB triple. */
const hexToRgb01 = (hex: string): readonly [number, number, number] =>
  parseHexRgb(hex) ?? [0, 0, 0];

export type { OklchColor };

export const hexToOklch = (hex: string): OklchColor => {
  const [r, g, b] = hexToRgb01(hex);
  return linearToOklch([srgbChannelToLinear(r), srgbChannelToLinear(g), srgbChannelToLinear(b)]);
};

export const oklchToHex = (color: OklchColor): string => linearRgbToHex(oklchToLinear(color));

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
