import type { SpritePixelEvidence } from './contract';
import { clamp01, clampByte } from '@ashfox/internal-contracts';
import { parseSurfaceColor } from '../../textures/color';
import { hexToOklch, oklchToHex, shiftHueToward, type OklchColor } from '../../textures/oklch';
import {
  RgbTriple,
  OutlineLayer,
  SILHOUETTE_RGB,
  LIT_BIAS_BIT,
  FORWARD_OFFSETS,
  BACKWARD_OFFSETS,
  OutlineCanvasView,
  blendPixelOver,
  blendPixelUnder,
} from './pixel';

// --- Eight-neighbor chamfer outer outline and top-left inner rim catchlight ---

interface OutlineColorCache {
  readonly strength: number;
  readonly oklch: Map<number, OklchColor>;
  readonly selOut: Map<number, RgbTriple>;
  readonly rim: Map<number, RgbTriple>;
}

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

const outlineTargetHue = (h: number): readonly [number, number] => {
  if (h >= 40 && h < 115) return [46, 0.22];
  if (h >= 115 && h < 185) return [195, 0.2];
  if (h < 40 || h >= 330) return [350, 0.2];
  return [265, 0.18];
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
    const c = getCachedOklch(cache, rgb24);
    const drop = lit ? 0.18 + cache.strength * 0.05 : 0.25 + cache.strength * 0.06;
    const [target, pull] = outlineTargetHue(c.h);
    const hue = c.c < 0.02 ? 260 : shiftHueToward(c.h, target, pull);
    const chroma = c.c < 0.02 ? 0.02 : Math.min(0.15, c.c * (lit ? 0.78 : 0.68));
    const rgb = parseSurfaceColor(
      oklchToHex({
        l: Math.max(0, Math.min(0.68, c.l) - drop),
        c: chroma,
        h: hue,
      }),
    );
    cached = [rgb.r, rgb.g, rgb.b];
    cache.selOut.set(key, cached);
  }
  return cached;
};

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
  const [yStart, yEnd, yStep] = forward ? [0, h, 1] : [h - 1, -1, -1];
  const [xStart, xEnd, xStep] = forward ? [0, w, 1] : [w - 1, -1, -1];
  for (let y = yStart; y !== yEnd; y += yStep) {
    for (let x = xStart; x !== xEnd; x += xStep) {
      relaxSweepCell(dist, nearest, w, h, x, y, offsets);
    }
  }
};

const computeRimCell = (
  rgba: Float32Array,
  w: number,
  x: number,
  y: number,
  cache: OutlineColorCache,
) => {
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
  if (c.l >= (upA < 0.4 && leftA < 0.4 ? 0.78 : 0.68)) return null;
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
  return { idx: i, r: rgb[0], g: rgb[1], b: rgb[2], a: 0.72 * alpha };
};

const applySmoothInnerRim = (
  canvas: OutlineCanvasView,
  owner: SpritePixelEvidence | null,
  cache: OutlineColorCache,
): void => {
  const { rgba, width: w, height: h } = canvas;
  const rimBuf: NonNullable<ReturnType<typeof computeRimCell>>[] = [];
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
      canvas.evidence[cell.idx] = {
        ...owner,
        baseTone: canvas.evidence[cell.idx]?.baseTone ?? null,
      };
    }
  }
};

const blendOutlineCell = (
  canvas: OutlineCanvasView,
  layer: OutlineLayer,
  owner: SpritePixelEvidence | null,
  cache: OutlineColorCache,
  darkRgb: RgbTriple,
  x: number,
  y: number,
  d: number,
  srcIdx: number,
  thickness: number,
): void => {
  if (d <= 0 || d > thickness + 0.85 || srcIdx < 0) return;
  const { rgba, width: w } = canvas;
  const i = y * w + x;
  const cov = clamp01(thickness + 0.35 - (d - (rgba[i * 4 + 3]! / 255) * 0.45));
  if (cov <= 0.01) return;
  if (canvas.telemetry) {
    canvas.telemetry.outlinePixels += 1;
    canvas.telemetry.cells[i] ??= null;
  }
  const so = srcIdx * 4;
  const sx = srcIdx % w;
  const sy = (srcIdx - sx) / w;
  const [or, og, ob] =
    canvas.stage === 'silhouette'
      ? SILHOUETTE_RGB
      : layer.mode === 'dark'
        ? darkRgb
        : getCachedSelOutRgb(cache, rgba[so]!, rgba[so + 1]!, rgba[so + 2]!, x < sx || y < sy);
  blendPixelUnder(rgba, i, or, og, ob, cov);
  if (canvas.evidence) {
    if (canvas.evidence[i] === null) canvas.evidence[i] = owner;
  } else if (canvas.baseTones && canvas.baseTones[i] === -2) {
    canvas.baseTones[i] = -1;
  }
};

export const applySmoothOutline = (
  canvas: OutlineCanvasView,
  layer: OutlineLayer,
  owner: SpritePixelEvidence | null,
): void => {
  const { rgba, width: w, height: h } = canvas;
  const total = w * h;
  const dist = new Float32Array(total).fill(1e4);
  const nearest = new Int32Array(total).fill(-1);
  for (let i = 0; i < total; i += 1) {
    if (rgba[i * 4 + 3]! / 255 >= 0.5) {
      dist[i] = 0;
      nearest[i] = i;
    }
  }
  sweepDistancePass(dist, nearest, w, h, true);
  sweepDistancePass(dist, nearest, w, h, false);
  const thickness =
    (layer.strength === 1 ? 1.15 : layer.strength === 2 ? 1.65 : 2.35) + (w >= 128 ? 0.6 : 0);
  const darkRgb: RgbTriple =
    layer.strength === 1 ? [58, 53, 68] : layer.strength === 2 ? [50, 46, 60] : [44, 41, 54];
  const cache: OutlineColorCache = {
    strength: layer.strength,
    oklch: new Map(),
    selOut: new Map(),
    rim: new Map(),
  };
  for (let y = 0; y < h; y += 1) {
    for (let x = 0; x < w; x += 1) {
      const i = y * w + x;
      blendOutlineCell(
        canvas,
        layer,
        owner,
        cache,
        darkRgb,
        x,
        y,
        dist[i]!,
        nearest[i]!,
        thickness,
      );
    }
  }
  if (layer.inner_rim && canvas.stage === 'final') applySmoothInnerRim(canvas, owner, cache);
};
