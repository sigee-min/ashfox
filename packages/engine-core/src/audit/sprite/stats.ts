import { isVisibleSpriteAlphaByte } from '../../compiler/sprite/raster';
import { weightedSrgbLuminance } from '../../textures/oklch';

export interface SpriteRasterStats {
  readonly width: number;
  readonly height: number;
  readonly opaqueCount: number;
  readonly opaqueRatio: number;
  readonly softAlphaCount: number;
  readonly borderAlphaCount: number;
  readonly bounds: readonly [number, number, number, number];
  readonly centerOffset: number;
  readonly strayPixelCount: number;
  readonly edgeSpikeCount: number;
  readonly edgeSmoothnessRatio: number;
  readonly lumRange: number;
  readonly lumP10: number;
  readonly lumP90: number;
  readonly lumSpread: number;
  readonly topBottomContrast: number;
  readonly quantizedColors: number;
  readonly isolatedNoiseRate: number;
  readonly checkerRate: number;
  readonly smoothModeledRate: number;
  readonly tonalSteps: number;
}

export const colorDist = (rgba: Uint8Array, a: number, b: number): number => {
  const ia = a * 4;
  const ib = b * 4;
  return (
    (Math.abs(rgba[ia]! - rgba[ib]!) +
      Math.abs(rgba[ia + 1]! - rgba[ib + 1]!) +
      Math.abs(rgba[ia + 2]! - rgba[ib + 2]!)) /
    765
  );
};

const countOpaque4Neighbors = (
  rgba: Uint8Array,
  w: number,
  h: number,
  x: number,
  y: number,
  minAlpha = 64,
): number => {
  let count = 0;
  if (x > 0 && rgba[(y * w + x - 1) * 4 + 3]! >= minAlpha) count += 1;
  if (x + 1 < w && rgba[(y * w + x + 1) * 4 + 3]! >= minAlpha) count += 1;
  if (y > 0 && rgba[((y - 1) * w + x) * 4 + 3]! >= minAlpha) count += 1;
  if (y + 1 < h && rgba[((y + 1) * w + x) * 4 + 3]! >= minAlpha) count += 1;
  return count;
};

interface EdgeCounts {
  stray: number;
  spikes: number;
  boundary: number;
  smoothBoundary: number;
}

const recordPixelEdge = (
  rgba: Uint8Array,
  w: number,
  h: number,
  x: number,
  y: number,
  acc: EdgeCounts,
): void => {
  const a = rgba[(y * w + x) * 4 + 3]!;
  if (!isVisibleSpriteAlphaByte(a)) return;
  const n4 = countOpaque4Neighbors(rgba, w, h, x, y, 64);
  if (a >= 96 && countOpaque4Neighbors(rgba, w, h, x, y, 20) === 0) acc.stray += 1;
  if (a >= 160 && n4 <= 1) acc.spikes += 1;
  if (a >= 255 && n4 === 4) return;
  acc.boundary += 1;
  if (a < 255) acc.smoothBoundary += 1;
};

const computeEdgeQuality = (
  rgba: Uint8Array,
  w: number,
  h: number,
): {
  readonly strayPixelCount: number;
  readonly edgeSpikeCount: number;
  readonly edgeSmoothnessRatio: number;
} => {
  const acc: EdgeCounts = { stray: 0, spikes: 0, boundary: 0, smoothBoundary: 0 };
  for (let y = 0; y < h; y += 1) {
    for (let x = 0; x < w; x += 1) recordPixelEdge(rgba, w, h, x, y, acc);
  }
  return {
    strayPixelCount: acc.stray,
    edgeSpikeCount: acc.spikes,
    edgeSmoothnessRatio: acc.boundary > 0 ? acc.smoothBoundary / acc.boundary : 1,
  };
};

const isOpaque = (rgba: Uint8Array, idx: number): boolean => rgba[idx * 4 + 3]! >= 200;

const hasOpaque4 = (rgba: Uint8Array, w: number, i: number): boolean =>
  isOpaque(rgba, i - 1) && isOpaque(rgba, i + 1) && isOpaque(rgba, i - w) && isOpaque(rgba, i + w);

const isSmoothStep = (d: number): boolean => d > 0 && d <= 0.1;

const isCheckerPixel = (rgba: Uint8Array, w: number, i: number): boolean =>
  isOpaque(rgba, i - w - 1) &&
  isOpaque(rgba, i + w + 1) &&
  isOpaque(rgba, i - 1) &&
  isOpaque(rgba, i + 1) &&
  colorDist(rgba, i, i - w - 1) < 0.03 &&
  colorDist(rgba, i, i + w + 1) < 0.03 &&
  colorDist(rgba, i, i - 1) > 0.07 &&
  colorDist(rgba, i, i + 1) > 0.07;

const classifyInteriorPixel = (rgba: Uint8Array, w: number, i: number): -1 | 0 | 1 => {
  if (!hasOpaque4(rgba, w, i)) return 0;
  const dL = colorDist(rgba, i, i - 1);
  const dR = colorDist(rgba, i, i + 1);
  const dU = colorDist(rgba, i, i - w);
  const dD = colorDist(rgba, i, i + w);
  if (dL > 0.04 && dR > 0.04 && dU > 0.04 && dD > 0.04) return -1;
  return isSmoothStep(dL) || isSmoothStep(dR) || isSmoothStep(dU) || isSmoothStep(dD) ? 1 : 0;
};

const computeSurfaceMetrics = (
  rgba: Uint8Array,
  w: number,
  h: number,
): {
  readonly isolatedNoiseRate: number;
  readonly checkerRate: number;
  readonly smoothModeledRate: number;
} => {
  let active = 0;
  let isolated = 0;
  let checker = 0;
  let modeled = 0;
  for (let y = 1; y < h - 1; y += 1) {
    for (let x = 1; x < w - 1; x += 1) {
      const i = y * w + x;
      if (!isOpaque(rgba, i)) continue;
      active += 1;
      const cls = classifyInteriorPixel(rgba, w, i);
      isolated += cls < 0 ? 1 : 0;
      modeled += cls > 0 ? 1 : 0;
      checker += isCheckerPixel(rgba, w, i) ? 1 : 0;
    }
  }
  const denom = Math.max(1, active);
  return {
    isolatedNoiseRate: isolated / denom,
    checkerRate: checker / denom,
    smoothModeledRate: modeled / denom,
  };
};

const countTonalSteps = (lums: readonly number[]): number => {
  const n = lums.length;
  const span = n > 0 ? lums[n - 1]! - lums[0]! : 0;
  if (n === 0 || span < 0.04) return n > 0 ? 1 : 0;
  let mask = 0;
  for (let i = 0; i < n; i += 1)
    mask |= 1 << Math.min(15, Math.floor(((lums[i]! - lums[0]!) / span) * 16));
  let steps = 0;
  for (; mask !== 0; mask &= mask - 1) steps += 1;
  return steps;
};

interface PixelAccum {
  readonly lums: number[];
  readonly quantized: Set<number>;
  sumX: number;
  sumY: number;
  softAlpha: number;
  borderAlpha: number;
  topSum: number;
  topN: number;
  botSum: number;
  botN: number;
}

const recordOpaquePixel = (
  acc: PixelAccum,
  rgba: Uint8Array,
  w: number,
  h: number,
  x: number,
  y: number,
  midY: number,
): void => {
  const o = (y * w + x) * 4;
  const alpha = rgba[o + 3]!;
  if (!isVisibleSpriteAlphaByte(alpha)) return;
  if (alpha < 255) acc.softAlpha += 1;
  if (x === 0 || y === 0 || x === w - 1 || y === h - 1) acc.borderAlpha += 1;
  const r = rgba[o]!;
  const g = rgba[o + 1]!;
  const b = rgba[o + 2]!;
  const lum = weightedSrgbLuminance(r / 255, g / 255, b / 255);
  if (alpha >= 200) acc.quantized.add(((r >> 4) << 8) | ((g >> 4) << 4) | (b >> 4));
  acc.lums.push(lum);
  acc.sumX += x + 0.5;
  acc.sumY += y + 0.5;
  if (y < midY) {
    acc.topSum += lum;
    acc.topN += 1;
  } else {
    acc.botSum += lum;
    acc.botN += 1;
  }
};

const collectPixelAccum = (rgba: Uint8Array, w: number, h: number, midY: number): PixelAccum => {
  const acc: PixelAccum = {
    lums: [],
    quantized: new Set(),
    sumX: 0,
    sumY: 0,
    softAlpha: 0,
    borderAlpha: 0,
    topSum: 0,
    topN: 0,
    botSum: 0,
    botN: 0,
  };
  for (let y = 0; y < h; y += 1) {
    for (let x = 0; x < w; x += 1) recordOpaquePixel(acc, rgba, w, h, x, y, midY);
  }
  return acc;
};

const opaquePixelBounds = (
  rgba: Uint8Array,
  w: number,
  h: number,
): readonly [number, number, number, number] => {
  let minX = w;
  let minY = h;
  let maxX = -1;
  let maxY = -1;
  for (let y = 0; y < h; y += 1) {
    for (let x = 0; x < w; x += 1) {
      if (!isVisibleSpriteAlphaByte(rgba[(y * w + x) * 4 + 3]!)) continue;
      minX = Math.min(minX, x);
      maxX = Math.max(maxX, x);
      minY = Math.min(minY, y);
      maxY = Math.max(maxY, y);
    }
  }
  return maxX < minX ? [0, 0, 0, 0] : [minX, minY, maxX + 1, maxY + 1];
};

export const analyzeSpriteRaster = (rgba: Uint8Array, w: number, h: number): SpriteRasterStats => {
  const bounds = opaquePixelBounds(rgba, w, h);
  const acc = collectPixelAccum(rgba, w, h, (bounds[1] + bounds[3]) * 0.5);
  const n = acc.lums.length;
  acc.lums.sort((a, b) => a - b);
  const cx = n > 0 ? acc.sumX / n : w / 2;
  const cy = n > 0 ? acc.sumY / n : h / 2;
  const { isolatedNoiseRate, checkerRate, smoothModeledRate } = computeSurfaceMetrics(rgba, w, h);
  const edge = computeEdgeQuality(rgba, w, h);
  const lumP05 = n > 0 ? acc.lums[Math.min(n - 1, Math.floor(n * 0.05))]! : 0;
  const lumP95 = n > 0 ? acc.lums[Math.min(n - 1, Math.floor(n * 0.95))]! : 0;
  return {
    width: w,
    height: h,
    opaqueCount: n,
    opaqueRatio: n / (w * h),
    softAlphaCount: acc.softAlpha,
    borderAlphaCount: acc.borderAlpha,
    bounds,
    centerOffset: Math.hypot((cx - w / 2) / (w / 2), (cy - h / 2) / (h / 2)),
    strayPixelCount: edge.strayPixelCount,
    edgeSpikeCount: edge.edgeSpikeCount,
    edgeSmoothnessRatio: edge.edgeSmoothnessRatio,
    lumRange: n > 0 ? acc.lums[n - 1]! - acc.lums[0]! : 0,
    lumP10: n > 0 ? acc.lums[Math.floor(n * 0.1)]! : 0,
    lumP90: n > 0 ? acc.lums[Math.min(n - 1, Math.floor(n * 0.9))]! : 0,
    lumSpread: n > 0 ? lumP95 / Math.max(1 / 255, lumP05) : 1,
    topBottomContrast:
      acc.topN > 0 && acc.botN > 0 ? Math.max(0, acc.topSum / acc.topN - acc.botSum / acc.botN) : 0,
    quantizedColors: acc.quantized.size,
    isolatedNoiseRate,
    checkerRate,
    smoothModeledRate,
    tonalSteps: countTonalSteps(acc.lums),
  };
};
