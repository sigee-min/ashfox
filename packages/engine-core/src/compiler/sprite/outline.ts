import type { SpriteLayer } from '../../project/sprite/contract';
import { parseHexRgbBytes, parseSurfaceColor } from '../../textures/color';
import { hexToOklch, oklchToHex, relativeLuminance, shiftHueToward } from '../../textures/oklch';
import { blendPixelOver, blendPixelUnder } from './alpha';
import { SILHOUETTE_RGB, type Canvas } from './canvas';
import type { SpritePixelEvidence } from './contract';

type OutlineLayer = Extract<SpriteLayer, { readonly op: 'outline' }>;

const outlineTargetHue = (h: number): readonly [number, number] => {
  if (h >= 40 && h < 115) return [46, 0.22];
  if (h >= 115 && h < 185) return [195, 0.2];
  if (h < 40 || h >= 330) return [350, 0.2];
  return [265, 0.18];
};

const selOutRgb = (
  r: number,
  g: number,
  b: number,
  strength: number,
  lightBias: number,
): readonly [number, number, number] => {
  const hex =
    '#' +
    [r, g, b]
      .map((v) =>
        Math.max(0, Math.min(255, Math.round(v)))
          .toString(16)
          .padStart(2, '0'),
      )
      .join('');
  const c = hexToOklch(hex);
  const anchorL = Math.min(0.68, c.l);
  const drop = lightBias > 0 ? 0.18 + strength * 0.05 : 0.25 + strength * 0.06;
  const [target, pull] = outlineTargetHue(c.h);
  const hue = c.c < 0.02 ? 260 : shiftHueToward(c.h, target, pull);
  const chroma = c.c < 0.02 ? 0.02 : Math.min(0.15, c.c * (lightBias > 0 ? 0.78 : 0.68));
  let l = Math.max(0.26, anchorL - drop);
  let outHex = oklchToHex({ l, c: chroma, h: hue });
  for (let i = 0; i < 8 && relativeLuminance(outHex) < 0.145; i += 1) {
    l = Math.min(0.45, l + 0.02);
    outHex = oklchToHex({ l, c: chroma, h: hue });
  }
  const rgb = parseSurfaceColor(outHex);
  return [rgb.r, rgb.g, rgb.b];
};

const darkOutlineRgb = (strength: number): readonly [number, number, number] =>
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

const computeOuterDistanceField = (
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

const rgbToHex = (r: number, g: number, b: number): string =>
  '#' +
  [r, g, b]
    .map((v) =>
      Math.max(0, Math.min(255, Math.round(v)))
        .toString(16)
        .padStart(2, '0'),
    )
    .join('');

const computeRimCell = (rgba: Float32Array, w: number, x: number, y: number): RimCell | null => {
  const i = y * w + x;
  const o = i * 4;
  const alpha = rgba[o + 3]! / 255;
  if (alpha < 0.72) return null;
  const upA = rgba[((y - 1) * w + x) * 4 + 3]! / 255;
  const leftA = rgba[(y * w + x - 1) * 4 + 3]! / 255;
  const dnA = rgba[((y + 1) * w + x) * 4 + 3]! / 255;
  const rtA = rgba[(y * w + x + 1) * 4 + 3]! / 255;
  if ((upA >= 0.6 && leftA >= 0.6) || dnA < 0.7 || rtA < 0.7) return null;
  const c = hexToOklch(rgbToHex(rgba[o]!, rgba[o + 1]!, rgba[o + 2]!));
  const limit = upA < 0.4 && leftA < 0.4 ? 0.78 : 0.68;
  if (c.l >= limit) return null;
  const nextHex = oklchToHex({
    l: Math.min(0.92, c.l + 0.08),
    c: c.c * 0.9,
    h: shiftHueToward(c.h, 80, 0.12),
  });
  const rgb = parseSurfaceColor(nextHex);
  return { idx: i, r: rgb.r, g: rgb.g, b: rgb.b, a: 0.72 * alpha };
};

const applySmoothInnerRim = (canvas: Canvas, owner: SpritePixelEvidence): void => {
  const { rgba, width: w, height: h } = canvas;
  const rimBuf: RimCell[] = [];
  for (let y = 1; y < h - 1; y += 1) {
    for (let x = 1; x < w - 1; x += 1) {
      const cell = computeRimCell(rgba, w, x, y);
      if (cell) rimBuf.push(cell);
    }
  }
  for (const cell of rimBuf) {
    canvas.hasRimHighlight = true;
    if (canvas.stage === 'final') {
      blendPixelOver(rgba, cell.idx, cell.r, cell.g, cell.b, cell.a);
      canvas.evidence[cell.idx] = owner;
    }
  }
};

const outlineColorAt = (
  rgba: Float32Array,
  w: number,
  layer: OutlineLayer,
  x: number,
  y: number,
  srcIdx: number,
  fixedRgb: readonly [number, number, number] | null,
): readonly [number, number, number] => {
  if (fixedRgb) return fixedRgb;
  if (layer.mode === 'dark') return darkOutlineRgb(layer.strength);
  const so = srcIdx * 4;
  const sx = srcIdx % w;
  const sy = (srcIdx - sx) / w;
  const bias = x < sx || y < sy ? 1 : x > sx || y > sy ? -1 : 0;
  return selOutRgb(rgba[so]!, rgba[so + 1]!, rgba[so + 2]!, layer.strength, bias);
};

const parseFixedOutlineRgba = (
  hex: string,
): { readonly rgb: readonly [number, number, number]; readonly alpha: number } => {
  const rgb = parseHexRgbBytes(hex);
  if (!rgb) {
    const c = parseSurfaceColor(hex);
    return { rgb: [c.r, c.g, c.b], alpha: 1 };
  }
  const alpha = hex.length === 9 ? Number.parseInt(hex.slice(7, 9), 16) / 255 : 1;
  return { rgb, alpha };
};

const blendOutlineCell = (
  canvas: Canvas,
  layer: OutlineLayer,
  owner: SpritePixelEvidence,
  x: number,
  y: number,
  d: number,
  srcIdx: number,
  thickness: number,
  fixed: { readonly rgb: readonly [number, number, number]; readonly alpha: number } | null,
): void => {
  if (d <= 0 || d > thickness + 0.85 || srcIdx < 0) return;
  const { rgba, width: w } = canvas;
  const i = y * w + x;
  const subD = d - (rgba[i * 4 + 3]! / 255) * 0.45;
  const baseCov = Math.max(0, Math.min(1, thickness + 0.35 - subD));
  const cov = canvas.stage === 'silhouette' || !fixed ? baseCov : baseCov * fixed.alpha;
  if (cov <= 0.01) return;
  canvas.outlinePixels += 1;
  const [or, og, ob] =
    canvas.stage === 'silhouette'
      ? SILHOUETTE_RGB
      : outlineColorAt(rgba, w, layer, x, y, srcIdx, fixed ? fixed.rgb : null);
  blendPixelUnder(rgba, i, or, og, ob, cov);
  if (canvas.evidence[i] === null) canvas.evidence[i] = owner;
};

/** Applies subpixel-smooth Euclidean outer outline and optional top-left inner rim catchlight. */
export const applySmoothOutline = (
  canvas: Canvas,
  layer: OutlineLayer,
  owner: SpritePixelEvidence,
): void => {
  const { rgba, width: w, height: h } = canvas;
  const { dist, nearest } = computeOuterDistanceField(rgba, w, h);
  const scaleBias = w >= 128 ? 0.6 : 0;
  const thickness = (layer.strength === 1 ? 1.15 : layer.strength === 2 ? 1.65 : 2.35) + scaleBias;
  const fixed =
    layer.mode === 'colored' && layer.color
      ? parseFixedOutlineRgba(canvas.doc.item.palette[layer.color]!)
      : null;
  for (let y = 0; y < h; y += 1) {
    for (let x = 0; x < w; x += 1) {
      const i = y * w + x;
      blendOutlineCell(canvas, layer, owner, x, y, dist[i]!, nearest[i]!, thickness, fixed);
    }
  }
  if (layer.inner_rim) applySmoothInnerRim(canvas, owner);
};
