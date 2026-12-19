import { clampByte } from '@ashfox/internal-contracts';
import type { SpriteLayer } from '../../project/sprite/contract';
import { parseSurfaceColor } from '../../textures/color';
import { hexToOklch, oklchToHex, shiftHueToward, type OklchColor } from '../../textures/oklch';

type RgbTriple = readonly [number, number, number];
export type OutlineLayer = Extract<SpriteLayer, { readonly op: 'outline' }>;

const LIT_BIAS_BIT = 0x1000000;
const OUTLINE_THICKNESS = [0, 1.15, 1.65, 2.35] as const;
const DARK_OUTLINE_RGB: readonly RgbTriple[] = [
  [44, 41, 54],
  [58, 53, 68],
  [50, 46, 60],
  [44, 41, 54],
];

export interface OutlineScratch {
  readonly dist: Float32Array;
  readonly nearest: Int32Array;
  readonly rimBuf: number[];
}

interface OutlineColorCache {
  readonly strength: number;
  readonly oklch: Map<number, OklchColor>;
  readonly selOut: Map<number, RgbTriple>;
  readonly rim: Map<number, RgbTriple>;
}

export const createOutlineScratch = (total: number): OutlineScratch => ({
  dist: new Float32Array(total),
  nearest: new Int32Array(total),
  rimBuf: [],
});

export const createOutlineColorCache = (strength: number): OutlineColorCache => ({
  strength,
  oklch: new Map(),
  selOut: new Map(),
  rim: new Map(),
});

export const outlineThickness = (layer: OutlineLayer, w: number): number =>
  OUTLINE_THICKNESS[layer.strength]! + (w >= 128 ? 0.6 : 0);

export const darkOutlineRgb = (strength: OutlineLayer['strength']): RgbTriple =>
  DARK_OUTLINE_RGB[strength]!;

const packRgb24 = (r: number, g: number, b: number): number =>
  (clampByte(r) << 16) | (clampByte(g) << 8) | clampByte(b);

const getCachedOklch = (cache: OutlineColorCache, rgb24: number): OklchColor => {
  let cached = cache.oklch.get(rgb24);
  if (cached === undefined) {
    cached = hexToOklch(`#${rgb24.toString(16).padStart(6, '0')}`);
    cache.oklch.set(rgb24, cached);
  }
  return cached;
};

export const resolveSelOutRgb = (
  cache: OutlineColorCache,
  r: number,
  g: number,
  b: number,
  lit: boolean,
): RgbTriple => {
  const rgb24 = packRgb24(r, g, b);
  const key = lit ? rgb24 | LIT_BIAS_BIT : rgb24;
  let cached = cache.selOut.get(key);
  if (cached === undefined) {
    const c = getCachedOklch(cache, rgb24);
    const drop = lit ? 0.18 + cache.strength * 0.05 : 0.25 + cache.strength * 0.06;
    const [target, pull] =
      c.h >= 40 && c.h < 115
        ? [46, 0.22]
        : c.h >= 115 && c.h < 185
          ? [195, 0.2]
          : c.h < 40 || c.h >= 330
            ? [350, 0.2]
            : [265, 0.18];
    const hue = c.c < 0.02 ? 260 : shiftHueToward(c.h, target, pull);
    const chroma = c.c < 0.02 ? 0.02 : Math.min(0.15, c.c * (lit ? 0.78 : 0.68));
    const rgb = parseSurfaceColor(
      oklchToHex({ l: Math.max(0, Math.min(0.68, c.l) - drop), c: chroma, h: hue }),
    );
    cached = [rgb.r, rgb.g, rgb.b];
    cache.selOut.set(key, cached);
  }
  return cached;
};

const sweepRowForward = (dist: Float32Array, nearest: Int32Array, w: number, y: number): void => {
  const row = y * w;
  const upRow = row - w;
  const hasUp = y > 0;
  for (let x = 0; x < w; x += 1) {
    const i = row + x;
    let best = dist[i]!;
    let bestIdx = nearest[i]!;
    if (x > 0 && dist[i - 1]! + 1 < best) {
      best = dist[i - 1]! + 1;
      bestIdx = nearest[i - 1]!;
    }
    if (hasUp) {
      const n = upRow + x;
      if (dist[n]! + 1 < best) {
        best = dist[n]! + 1;
        bestIdx = nearest[n]!;
      }
      if (x > 0 && dist[n - 1]! + Math.SQRT2 < best) {
        best = dist[n - 1]! + Math.SQRT2;
        bestIdx = nearest[n - 1]!;
      }
      if (x + 1 < w && dist[n + 1]! + Math.SQRT2 < best) {
        best = dist[n + 1]! + Math.SQRT2;
        bestIdx = nearest[n + 1]!;
      }
    }
    dist[i] = best;
    nearest[i] = bestIdx;
  }
};

const sweepRowBackward = (
  dist: Float32Array,
  nearest: Int32Array,
  w: number,
  h: number,
  y: number,
): void => {
  const row = y * w;
  const dnRow = row + w;
  const hasDn = y + 1 < h;
  for (let x = w - 1; x >= 0; x -= 1) {
    const i = row + x;
    let best = dist[i]!;
    let bestIdx = nearest[i]!;
    if (x + 1 < w && dist[i + 1]! + 1 < best) {
      best = dist[i + 1]! + 1;
      bestIdx = nearest[i + 1]!;
    }
    if (hasDn) {
      const n = dnRow + x;
      if (dist[n]! + 1 < best) {
        best = dist[n]! + 1;
        bestIdx = nearest[n]!;
      }
      if (x + 1 < w && dist[n + 1]! + Math.SQRT2 < best) {
        best = dist[n + 1]! + Math.SQRT2;
        bestIdx = nearest[n + 1]!;
      }
      if (x > 0 && dist[n - 1]! + Math.SQRT2 < best) {
        best = dist[n - 1]! + Math.SQRT2;
        bestIdx = nearest[n - 1]!;
      }
    }
    dist[i] = best;
    nearest[i] = bestIdx;
  }
};

export const sweepOutlineField = (
  rgba: Float32Array,
  w: number,
  h: number,
  scratch: OutlineScratch,
): void => {
  const { dist, nearest } = scratch;
  const total = w * h;
  for (let i = 0; i < total; i += 1) {
    if (rgba[i * 4 + 3]! / 255 >= 0.5) {
      dist[i] = 0;
      nearest[i] = i;
    } else {
      dist[i] = 1e4;
      nearest[i] = -1;
    }
  }
  for (let y = 0; y < h; y += 1) sweepRowForward(dist, nearest, w, y);
  for (let y = h - 1; y >= 0; y -= 1) sweepRowBackward(dist, nearest, w, h, y);
};

export const collectInnerRim = (
  rgba: Float32Array,
  w: number,
  h: number,
  cache: OutlineColorCache,
  rimBuf: number[],
): void => {
  rimBuf.length = 0;
  for (let y = 1; y < h - 1; y += 1) {
    const row = y * w;
    for (let x = 1; x < w - 1; x += 1) {
      const i = row + x;
      const o = i * 4;
      const alpha = rgba[o + 3]! / 255;
      if (alpha < 0.72) continue;
      const upA = rgba[(i - w) * 4 + 3]! / 255;
      const leftA = rgba[(i - 1) * 4 + 3]! / 255;
      const dnA = rgba[(i + w) * 4 + 3]! / 255;
      const rtA = rgba[(i + 1) * 4 + 3]! / 255;
      if ((upA >= 0.6 && leftA >= 0.6) || dnA < 0.7 || rtA < 0.7) continue;
      const rgb24 = packRgb24(rgba[o]!, rgba[o + 1]!, rgba[o + 2]!);
      const c = getCachedOklch(cache, rgb24);
      if (c.l >= (upA < 0.4 && leftA < 0.4 ? 0.78 : 0.68)) continue;
      let rgb = cache.rim.get(rgb24);
      if (rgb === undefined) {
        const p = parseSurfaceColor(
          oklchToHex({
            l: Math.min(0.92, c.l + 0.08),
            c: c.c * 0.9,
            h: shiftHueToward(c.h, 80, 0.12),
          }),
        );
        rgb = [p.r, p.g, p.b];
        cache.rim.set(rgb24, rgb);
      }
      rimBuf.push(i, rgb[0], rgb[1], rgb[2], 0.72 * alpha);
    }
  }
};
