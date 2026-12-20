import { clamp01, lerp } from '@ashfox/internal-contracts';
import { hash2d } from '../../../math/noise';
import type { LinearTriple } from '../../procedural/contract';
import { fract, mixRgb } from '../../procedural/noise';

/** Full correlated per-texel PBR sample emitted by structured material generators. */
export interface MaterialSample {
  readonly height: number;
  readonly rgb: LinearTriple;
  readonly roughness: number;
}

export interface MaterialContext {
  readonly colors: readonly LinearTriple[];
  readonly seed: number;
  readonly size: number;
  readonly quantizeSteps: number;
  readonly noiseScale: number;
}

/** Neutral micro-roughness reference shared across structured material generators. */
export const ROUGHNESS_REF = 0.9;

export const wrapIdx = (value: number, mod: number): number => {
  if (value >= 0) {
    if (value < mod) return value + 0;
    const r = value - mod;
    return r < mod ? r : value % mod;
  }
  if (value >= -mod) {
    const r = value + mod;
    return r === mod ? 0 : r;
  }
  return ((value % mod) + mod) % mod;
};

export const edgeDist = (x: number): number => Math.abs(fract(x + 0.5) - 0.5);

export const signedHash = (x: number, y: number, seed: number): number =>
  hash2d(x, y, seed) * 2 - 1;

export const clampRgb = (r: number, g: number, b: number): LinearTriple => [
  clamp01(r),
  clamp01(g),
  clamp01(b),
];

export const scaleRgb = (c: LinearTriple, s: number): LinearTriple =>
  clampRgb(c[0] * s, c[1] * s, c[2] * s);

export const shiftRgbWarmth = (c: LinearTriple, warm: number, value: number): LinearTriple =>
  clampRgb(
    c[0] * value * (1 + warm * 0.16),
    c[1] * value * (1 + warm * 0.03),
    c[2] * value * (1 - warm * 0.14),
  );

export const rgbLuma = (c: LinearTriple): number => 0.2126 * c[0] + 0.7152 * c[1] + 0.0722 * c[2];

/** Detects warm terracotta / fired clay ramps purely from linear chromaticity. */
export const isWarmClayRamp = (colors: readonly LinearTriple[]): boolean => {
  const mid = colors[Math.floor(colors.length / 2)]!;
  return mid[0] > mid[1] * 1.4 && mid[0] > mid[2] * 1.65;
};

/** Detects neutral high-value multiplier ramps used by vertex-tinted props. */
const isNeutralMultiplierRamp = (colors: readonly LinearTriple[]): boolean => {
  let lumaSum = 0;
  for (const c of colors) {
    const hi = Math.max(c[0], c[1], c[2]);
    const lo = Math.min(c[0], c[1], c[2]);
    if (hi - lo > 0.012) return false;
    lumaSum += rgbLuma(c);
  }
  return lumaSum / Math.max(1, colors.length) > 0.45;
};

/**
 * Calibrates linear diffuse reflectance into a plausible physical envelope while
 * preserving chromaticity/saturation ratios and leaving neutral prop multipliers untouched.
 */
export const calibrateDiffuse = (
  rgb: LinearTriple,
  colors: readonly LinearTriple[],
  maxLuma = 0.82,
  minLuma = 0.018,
): LinearTriple => {
  if (isNeutralMultiplierRamp(colors)) return rgb;
  const luma = rgbLuma(rgb);
  if (luma <= 1e-6) return [minLuma, minLuma, minLuma];
  if (luma < minLuma) {
    const s = minLuma / luma;
    return clampRgb(rgb[0] * s, rgb[1] * s, rgb[2] * s);
  }
  if (luma > maxLuma) {
    const s = maxLuma / luma;
    return clampRgb(rgb[0] * s, rgb[1] * s, rgb[2] * s);
  }
  return rgb;
};

/** Detects neutral or muted mineral ramps where crevice moss looks natural without recoloring vivid custom palettes. */
export const isNaturalStoneRamp = (colors: readonly LinearTriple[]): boolean => {
  const mid = colors[Math.floor(colors.length / 2)]!;
  const hi = Math.max(mid[0], mid[1], mid[2]);
  const lo = Math.min(mid[0], mid[1], mid[2]);
  if (hi <= 1e-5) return false;
  const sat = (hi - lo) / hi;
  // Exclude neutral white/gray prop multipliers and vivid custom palettes.
  if (isNeutralMultiplierRamp(colors)) return false;
  return sat < 0.34 && rgbLuma(mid) < 0.55;
};

/** Subtle damp moss linear tint scaled to the host ramp luminance. */
export const creviceMossTint = (colors: readonly LinearTriple[]): LinearTriple => {
  const dark = colors[0]!;
  const base = Math.max(0.025, rgbLuma(dark) * 0.9);
  return clampRgb(base * 0.72, base * 1.18, base * 0.56);
};

/** Clamps a noise frequency safely below the tile's Nyquist limit to prevent aliasing (scales natively to 512px). */
export const nyquistFreq = (freq: number, size: number, maxRatio = 0.36): number =>
  Math.max(4, Math.min(Math.round(freq), Math.max(4, Math.floor(size * maxRatio))));

/** High-frequency native-resolution wear and pitting signal in [-1, 1] scaled cleanly up to 512px. */
export const microWear = (u: number, v: number, seed: number, size = 256): number => {
  const baseScale = size >= 512 ? 2 : 1;
  const fPit = nyquistFreq(68 * baseScale, size, 0.32);
  const fFine = nyquistFreq(136 * baseScale, size, 0.36);
  const pit = tileValueNoise(u, v, fPit, fPit, seed + 409) - 0.5;
  const scratch =
    tileValueNoise(u, v, fFine, Math.max(4, Math.floor(fFine * 0.35)), seed + 467) - 0.5;
  return (pit * 0.65 + scratch * 0.35) * 2;
};

/** Crisp multi-octave mineral aggregate relief in [-1, 1] for stone/brick/plaster faces. */
export const mineralAggregate = (
  u: number,
  v: number,
  seed: number,
  size = 256,
  baseFreq = 28,
): number => {
  const res = size >= 512 ? 2 : 1;
  const f1 = nyquistFreq(baseFreq * res, size, 0.24);
  const f2 = nyquistFreq(baseFreq * 2.1 * res, size, 0.32);
  const f3 = nyquistFreq(baseFreq * 3.8 * res, size, 0.36);
  const n1 = tileValueNoise(u, v, f1, f1, seed + 17) - 0.5;
  const n2 = tileValueNoise(u, v, f2, f2, seed + 83) - 0.5;
  const n3 = tileValueNoise(u, v, f3, f3, seed + 193) - 0.5;
  return (n1 * 0.5 + n2 * 0.32 + n3 * 0.18) * 2;
};

export const sampleRamp = (
  colors: readonly LinearTriple[],
  t: number,
  quantizeSteps: number,
): LinearTriple => {
  const clamped = clamp01(t);
  const q = quantizeSteps > 0 ? Math.round(clamped * quantizeSteps) / quantizeSteps : clamped;
  const scaled = q * (colors.length - 1);
  const lo = Math.min(Math.floor(scaled), colors.length - 2);
  return mixRgb(colors[lo]!, colors[lo + 1]!, scaled - lo);
};

export const quantizeRgb = (rgb: LinearTriple, steps: number): LinearTriple => {
  if (steps <= 0) return rgb;
  return [
    Math.round(clamp01(rgb[0]) * steps) / steps,
    Math.round(clamp01(rgb[1]) * steps) / steps,
    Math.round(clamp01(rgb[2]) * steps) / steps,
  ];
};

/** Fast toroidal value noise in [0, 1] using quintic interpolation. */
export const tileValueNoise = (
  u: number,
  v: number,
  periodX: number,
  periodY: number,
  seed: number,
): number => {
  const px = Math.max(1, Math.round(periodX));
  const py = Math.max(1, Math.round(periodY));
  const fx = fract(u) * px;
  const fy = fract(v) * py;
  const x0 = Math.floor(fx);
  const y0 = Math.floor(fy);
  const tx = fx - x0;
  const ty = fy - y0;
  const sx = tx * tx * tx * (tx * (tx * 6 - 15) + 10);
  const sy = ty * ty * ty * (ty * (ty * 6 - 15) + 10);
  const ix0 = x0 >= px ? 0 : x0;
  const ix1 = ix0 + 1 >= px ? 0 : ix0 + 1;
  const iy0 = y0 >= py ? 0 : y0;
  const iy1 = iy0 + 1 >= py ? 0 : iy0 + 1;
  const a = hash2d(ix0, iy0, seed);
  const b = hash2d(ix1, iy0, seed);
  const c = hash2d(ix0, iy1, seed);
  const d = hash2d(ix1, iy1, seed);
  return lerp(lerp(a, b, sx), lerp(c, d, sx), sy);
};

/** Nyquist-filtered high-frequency secondary mineral grit in [-1, 1] without cloud blobs. */
export const microGrit = (u: number, v: number, freq: number, seed: number, size = 256): number => {
  const f1 = nyquistFreq(freq, size, 0.32);
  const f2 = nyquistFreq(freq * 2, size, 0.44);
  const n1 = tileValueNoise(u, v, f1, f1, seed);
  if (f2 <= f1) return (n1 - 0.5) * 2;
  const n2 = tileValueNoise(u, v, f2, f2, seed + 73);
  return (n1 * 0.62 + n2 * 0.38 - 0.5) * 2;
};
