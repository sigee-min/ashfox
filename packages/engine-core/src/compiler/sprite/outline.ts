import { clampByte } from '@ashfox/internal-contracts';
import type { SpriteLayer } from '../../project/sprite/contract';
import { parseSurfaceColor } from '../../textures/color';
import {
  hexToOklch,
  oklchToHex,
  relativeLuminance,
  SAFE_SHADOW_LUMA,
  shiftHueToward,
  type OklchColor,
} from '../../textures/oklch';
import { blendPixelOver, blendPixelUnder } from './alpha';
import { SILHOUETTE_RGB, type Canvas } from './canvas';
import type { SpritePixelEvidence } from './contract';

type OutlineLayer = Extract<SpriteLayer, { readonly op: 'outline' }>;
type RgbTriple = readonly [number, number, number];

interface OutlineColorCache {
  readonly strength: number;
  readonly oklch: Map<number, OklchColor>;
  readonly selOut: Map<number, RgbTriple>;
  readonly rim: Map<number, RgbTriple>;
}

const HEX_DIGITS = '0123456789abcdef';
const LIT_BIAS_BIT = 0x1000000;

const packRgb24 = (r: number, g: number, b: number): number =>
  (clampByte(r) << 16) | (clampByte(g) << 8) | clampByte(b);

const rgb24ToHex = (rgb24: number): string => {
  const r = (rgb24 >>> 16) & 0xff;
  const g = (rgb24 >>> 8) & 0xff;
  const b = rgb24 & 0xff;
  return (
    '#' +
    HEX_DIGITS[r >>> 4]! +
    HEX_DIGITS[r & 15]! +
    HEX_DIGITS[g >>> 4]! +
    HEX_DIGITS[g & 15]! +
    HEX_DIGITS[b >>> 4]! +
    HEX_DIGITS[b & 15]!
  );
};

const createOutlineColorCache = (strength: number): OutlineColorCache => ({
  strength,
  oklch: new Map(),
  selOut: new Map(),
  rim: new Map(),
});

const getCachedOklch = (cache: OutlineColorCache, rgb24: number): OklchColor => {
  let cached = cache.oklch.get(rgb24);
  if (cached === undefined) {
    cached = hexToOklch(rgb24ToHex(rgb24));
    cache.oklch.set(rgb24, cached);
  }
  return cached;
};

const outlineTargetHue = (h: number): readonly [number, number] => {
  if (h >= 40 && h < 115) return [46, 0.22];
  if (h >= 115 && h < 185) return [195, 0.2];
  if (h < 40 || h >= 330) return [350, 0.2];
  return [265, 0.18];
};

const computeSelOutRgb = (c: OklchColor, strength: number, lit: boolean): RgbTriple => {
  const anchorL = Math.min(0.68, c.l);
  const drop = lit ? 0.18 + strength * 0.05 : 0.25 + strength * 0.06;
  const [target, pull] = outlineTargetHue(c.h);
  const hue = c.c < 0.02 ? 260 : shiftHueToward(c.h, target, pull);
  const chroma = c.c < 0.02 ? 0.02 : Math.min(0.15, c.c * (lit ? 0.78 : 0.68));
  let l = Math.max(0.26, anchorL - drop);
  let outHex = oklchToHex({ l, c: chroma, h: hue });
  for (let i = 0; i < 8 && relativeLuminance(outHex) < SAFE_SHADOW_LUMA; i += 1) {
    l = Math.min(0.45, l + 0.02);
    outHex = oklchToHex({ l, c: chroma, h: hue });
  }
  const rgb = parseSurfaceColor(outHex);
  return [rgb.r, rgb.g, rgb.b];
};

const getCachedSelOutRgb = (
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
    cached = computeSelOutRgb(getCachedOklch(cache, rgb24), cache.strength, lit);
    cache.selOut.set(key, cached);
  }
  return cached;
};

const darkOutlineRgb = (strength: number): RgbTriple =>
  strength === 1 ? [58, 53, 68] : strength === 2 ? [50, 46, 60] : [44, 41, 54];

const FORWARD_OFFSETS: readonly (readonly [number, number, number])[] = [
  [-1, 0, 1],
  [0, -1, 1],
  [-1, -1, Math.SQRT2],
  [1, -1, Math.SQRT2],
];

const BACKWARD_OFFSETS: readonly (readonly [number, number, number])[] = [
  [1, 0, 1],
  [0, 1, 1],
  [1, 1, Math.SQRT2],
  [-1, 1, Math.SQRT2],
];

const relaxSweepCell = (
  dist: Float32Array,
  nearest: Int32Array,
  w: number,
  h: number,
  x: number,
  y: number,
  offsets: readonly (readonly [number, number, number])[],
): void => {
  const i = y * w + x;
  let best = dist[i]!;
  let bestIdx = nearest[i]!;
  for (const [dx, dy, cost] of offsets) {
    const nx = x + dx;
    const ny = y + dy;
    if (nx < 0 || ny < 0 || nx >= w || ny >= h) continue;
    const ni = ny * w + nx;
    const cand = dist[ni]! + cost;
    if (cand < best) {
      best = cand;
      bestIdx = nearest[ni]!;
    }
  }
  dist[i] = best;
  nearest[i] = bestIdx;
};

const sweepDistancePass = (
  dist: Float32Array,
  nearest: Int32Array,
  w: number,
  h: number,
  forward: boolean,
): void => {
  const offsets = forward ? FORWARD_OFFSETS : BACKWARD_OFFSETS;
  const yStart = forward ? 0 : h - 1;
  const yEnd = forward ? h : -1;
  const yStep = forward ? 1 : -1;
  const xStart = forward ? 0 : w - 1;
  const xEnd = forward ? w : -1;
  const xStep = forward ? 1 : -1;
  for (let y = yStart; y !== yEnd; y += yStep) {
    for (let x = xStart; x !== xEnd; x += xStep) {
      relaxSweepCell(dist, nearest, w, h, x, y, offsets);
    }
  }
};

/**
 * Build the eight-neighbor chamfer (octile) field with two raster sweeps from pixels
 * whose alpha is at least 0.5. For absolute offsets dx and dy from one seed, the
 * metric is max(dx, dy) + (sqrt(2) - 1) * min(dx, dy), not hypot(dx, dy).
 * Keep these axial/diagonal costs and nearest-source propagation to preserve artwork.
 */
const computeOuterChamferField = (
  rgba: Float32Array,
  w: number,
  h: number,
): { readonly dist: Float32Array; readonly nearest: Int32Array } => {
  const total = w * h;
  const dist = new Float32Array(total).fill(1e4);
  const nearest = new Int32Array(total).fill(-1);
  for (let i = 0; i < total; i += 1) {
    const a = rgba[i * 4 + 3]! / 255;
    if (a >= 0.5) {
      dist[i] = 0;
      nearest[i] = i;
    }
  }
  sweepDistancePass(dist, nearest, w, h, true);
  sweepDistancePass(dist, nearest, w, h, false);
  return { dist, nearest };
};

interface RimCell {
  readonly idx: number;
  readonly r: number;
  readonly g: number;
  readonly b: number;
  readonly a: number;
}

const getCachedRimRgb = (cache: OutlineColorCache, rgb24: number, c: OklchColor): RgbTriple => {
  let cached = cache.rim.get(rgb24);
  if (cached === undefined) {
    const nextHex = oklchToHex({
      l: Math.min(0.92, c.l + 0.08),
      c: c.c * 0.9,
      h: shiftHueToward(c.h, 80, 0.12),
    });
    const rgb = parseSurfaceColor(nextHex);
    cached = [rgb.r, rgb.g, rgb.b];
    cache.rim.set(rgb24, cached);
  }
  return cached;
};

const computeRimCell = (
  rgba: Float32Array,
  w: number,
  x: number,
  y: number,
  cache: OutlineColorCache,
): RimCell | null => {
  const i = y * w + x;
  const o = i * 4;
  const alpha = rgba[o + 3]! / 255;
  if (alpha < 0.72) return null;
  const upA = rgba[((y - 1) * w + x) * 4 + 3]! / 255;
  const leftA = rgba[(y * w + x - 1) * 4 + 3]! / 255;
  const dnA = rgba[((y + 1) * w + x) * 4 + 3]! / 255;
  const rtA = rgba[(y * w + x + 1) * 4 + 3]! / 255;
  if ((upA >= 0.6 && leftA >= 0.6) || dnA < 0.7 || rtA < 0.7) return null;
  const rgb24 = packRgb24(rgba[o]!, rgba[o + 1]!, rgba[o + 2]!);
  const c = getCachedOklch(cache, rgb24);
  const limit = upA < 0.4 && leftA < 0.4 ? 0.78 : 0.68;
  if (c.l >= limit) return null;
  const [r, g, b] = getCachedRimRgb(cache, rgb24, c);
  return { idx: i, r, g, b, a: 0.72 * alpha };
};

const applySmoothInnerRim = (
  canvas: Canvas,
  owner: SpritePixelEvidence | null,
  cache: OutlineColorCache,
): void => {
  const { rgba, width: w, height: h } = canvas;
  const rimBuf: RimCell[] = [];
  for (let y = 1; y < h - 1; y += 1) {
    for (let x = 1; x < w - 1; x += 1) {
      const cell = computeRimCell(rgba, w, x, y, cache);
      if (cell) rimBuf.push(cell);
    }
  }
  for (const cell of rimBuf) {
    if (canvas.telemetry) {
      canvas.telemetry.hasRimHighlight = true;
      canvas.telemetry.cells[cell.idx] = null;
    }
    blendPixelOver(rgba, cell.idx, cell.r, cell.g, cell.b, cell.a);
    if (canvas.evidence && owner) {
      const baseTone = canvas.evidence[cell.idx]?.baseTone ?? null;
      canvas.evidence[cell.idx] = { ...owner, baseTone };
    }
  }
};

const outlineColorAt = (
  rgba: Float32Array,
  w: number,
  layer: OutlineLayer,
  cache: OutlineColorCache,
  x: number,
  y: number,
  srcIdx: number,
): RgbTriple => {
  if (layer.mode === 'dark') return darkOutlineRgb(layer.strength);
  const so = srcIdx * 4;
  const sx = srcIdx % w;
  const sy = (srcIdx - sx) / w;
  return getCachedSelOutRgb(cache, rgba[so]!, rgba[so + 1]!, rgba[so + 2]!, x < sx || y < sy);
};

const blendOutlineCell = (
  canvas: Canvas,
  layer: OutlineLayer,
  owner: SpritePixelEvidence | null,
  cache: OutlineColorCache,
  x: number,
  y: number,
  d: number,
  srcIdx: number,
  thickness: number,
): void => {
  if (d <= 0 || d > thickness + 0.85 || srcIdx < 0) return;
  const { rgba, width: w } = canvas;
  const i = y * w + x;
  const subD = d - (rgba[i * 4 + 3]! / 255) * 0.45;
  const cov = Math.max(0, Math.min(1, thickness + 0.35 - subD));
  if (cov <= 0.01) return;
  if (canvas.telemetry) {
    canvas.telemetry.outlinePixels += 1;
    canvas.telemetry.cells[i] ??= null;
  }
  const [or, og, ob] =
    canvas.stage === 'silhouette'
      ? SILHOUETTE_RGB
      : outlineColorAt(rgba, w, layer, cache, x, y, srcIdx);
  blendPixelUnder(rgba, i, or, og, ob, cov);
  if (canvas.evidence) {
    if (canvas.evidence[i] === null) canvas.evidence[i] = owner;
  } else if (canvas.baseTones && canvas.baseTones[i] === -2) {
    canvas.baseTones[i] = -1;
  }
};

/**
 * Applies a subpixel-smooth eight-neighbor chamfer outer outline and optional
 * top-left inner rim catchlight.
 */
export const applySmoothOutline = (
  canvas: Canvas,
  layer: OutlineLayer,
  owner: SpritePixelEvidence | null,
): void => {
  const { rgba, width: w, height: h } = canvas;
  const { dist, nearest } = computeOuterChamferField(rgba, w, h);
  const scaleBias = w >= 128 ? 0.6 : 0;
  const thickness = (layer.strength === 1 ? 1.15 : layer.strength === 2 ? 1.65 : 2.35) + scaleBias;
  const cache = createOutlineColorCache(layer.strength);
  for (let y = 0; y < h; y += 1) {
    for (let x = 0; x < w; x += 1) {
      const i = y * w + x;
      blendOutlineCell(canvas, layer, owner, cache, x, y, dist[i]!, nearest[i]!, thickness);
    }
  }
  if (layer.inner_rim && canvas.stage === 'final') applySmoothInnerRim(canvas, owner, cache);
};
