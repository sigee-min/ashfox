import { isVisibleSpriteAlphaByte } from '../../compiler/sprite/alpha';
import { hexToOklch, weightedSrgbLuminance, type OklchColor } from '../../textures/oklch';

export interface SpriteRasterStats {
  readonly width: number;
  readonly height: number;
  readonly opaqueCount: number;
  readonly opaqueRatio: number;
  readonly softAlphaCount: number;
  readonly borderAlphaCount: number;
  readonly bounds: readonly [number, number, number, number];
  readonly boundsFillRatio: number;
  readonly centerOffset: number;
  readonly strayPixelCount: number;
  readonly edgeSpikeCount: number;
  readonly edgeSmoothnessRatio: number;
  readonly lumRange: number;
  readonly lumP10: number;
  readonly lumP90: number;
  readonly lumP95: number;
  readonly darkCrushRate: number;
  readonly topBottomContrast: number;
  readonly hueShiftDegrees: number;
  readonly uniqueColors: number;
  readonly quantizedColors: number;
  readonly isolatedNoiseRate: number;
  readonly checkerRate: number;
}

const HEX_DIGITS = '0123456789abcdef';
const DARK_CRUSH_LUMA = 0.14;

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

const isIsolatedNoisyPixel = (rgba: Uint8Array, w: number, i: number): boolean =>
  isOpaque(rgba, i - 1) &&
  isOpaque(rgba, i + 1) &&
  isOpaque(rgba, i - w) &&
  isOpaque(rgba, i + w) &&
  colorDist(rgba, i, i - 1) > 0.04 &&
  colorDist(rgba, i, i + 1) > 0.04 &&
  colorDist(rgba, i, i - w) > 0.04 &&
  colorDist(rgba, i, i + w) > 0.04;

const isCheckerPixel = (rgba: Uint8Array, w: number, i: number): boolean =>
  isOpaque(rgba, i - w - 1) &&
  isOpaque(rgba, i + w + 1) &&
  isOpaque(rgba, i - 1) &&
  isOpaque(rgba, i + 1) &&
  colorDist(rgba, i, i - w - 1) < 0.03 &&
  colorDist(rgba, i, i + w + 1) < 0.03 &&
  colorDist(rgba, i, i - 1) > 0.07 &&
  colorDist(rgba, i, i + 1) > 0.07;

const computeNoiseAndChecker = (
  rgba: Uint8Array,
  w: number,
  h: number,
): { readonly isolatedNoiseRate: number; readonly checkerRate: number } => {
  let active = 0;
  let isolated = 0;
  let checker = 0;
  for (let y = 1; y < h - 1; y += 1) {
    for (let x = 1; x < w - 1; x += 1) {
      const i = y * w + x;
      if (!isOpaque(rgba, i)) continue;
      active += 1;
      if (isIsolatedNoisyPixel(rgba, w, i)) isolated += 1;
      if (isCheckerPixel(rgba, w, i)) checker += 1;
    }
  }
  return {
    isolatedNoiseRate: active > 0 ? isolated / active : 0,
    checkerRate: active > 0 ? checker / active : 0,
  };
};

const hueDelta = (a: number, b: number): number => {
  const diff = Math.abs(a - b) % 360;
  return diff > 180 ? 360 - diff : diff;
};

interface PixelAccum {
  readonly lums: number[];
  readonly colors: Set<number>;
  readonly quantized: Set<number>;
  readonly oklchCache: Map<number, OklchColor>;
  readonly darkHues: number[];
  readonly lightHues: number[];
  sumX: number;
  sumY: number;
  softAlpha: number;
  borderAlpha: number;
  crushed: number;
  topSum: number;
  topN: number;
  botSum: number;
  botN: number;
}

const getCachedOklch = (acc: PixelAccum, rgb24: number): OklchColor => {
  let cached = acc.oklchCache.get(rgb24);
  if (cached === undefined) {
    cached = hexToOklch(rgb24ToHex(rgb24));
    acc.oklchCache.set(rgb24, cached);
  }
  return cached;
};

const recordHueSample = (acc: PixelAccum, rgb24: number, lum: number, alpha: number): void => {
  if (alpha < 160) return;
  const oklch = getCachedOklch(acc, rgb24);
  if (oklch.c <= 0.025) return;
  if (lum < 0.35) acc.darkHues.push(oklch.h);
  if (lum > 0.45) acc.lightHues.push(oklch.h);
};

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
  const rgb24 = (r << 16) | (g << 8) | b;
  const lum = weightedSrgbLuminance(r / 255, g / 255, b / 255);
  acc.colors.add(rgb24);
  if (alpha >= 200) acc.quantized.add(((r >> 4) << 8) | ((g >> 4) << 4) | (b >> 4));
  acc.lums.push(lum);
  acc.sumX += x + 0.5;
  acc.sumY += y + 0.5;
  if (lum < DARK_CRUSH_LUMA && alpha >= 128) acc.crushed += 1;
  if (y < midY) {
    acc.topSum += lum;
    acc.topN += 1;
  } else {
    acc.botSum += lum;
    acc.botN += 1;
  }
  recordHueSample(acc, rgb24, lum, alpha);
};

const collectPixelAccum = (rgba: Uint8Array, w: number, h: number, midY: number): PixelAccum => {
  const acc: PixelAccum = {
    lums: [],
    colors: new Set(),
    quantized: new Set(),
    oklchCache: new Map(),
    darkHues: [],
    lightHues: [],
    sumX: 0,
    sumY: 0,
    softAlpha: 0,
    borderAlpha: 0,
    crushed: 0,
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

/** Circular mean of hue angles in degrees: 350 and 10 average to 0, not 180. */
const circularMeanDeg = (degrees: readonly number[]): number => {
  let sin = 0;
  let cos = 0;
  for (const d of degrees) {
    const r = (d * Math.PI) / 180;
    sin += Math.sin(r);
    cos += Math.cos(r);
  }
  const mean = (Math.atan2(sin, cos) * 180) / Math.PI;
  return mean < 0 ? mean + 360 : mean;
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
  const [bx0, by0, bx1, by1] = bounds;
  const acc = collectPixelAccum(rgba, w, h, (by0 + by1) * 0.5);
  const n = acc.lums.length;
  acc.lums.sort((a, b) => a - b);
  const avgDarkHue = circularMeanDeg(acc.darkHues);
  const avgLightHue = circularMeanDeg(acc.lightHues);
  const cx = n > 0 ? acc.sumX / n : w / 2;
  const cy = n > 0 ? acc.sumY / n : h / 2;
  const { isolatedNoiseRate, checkerRate } = computeNoiseAndChecker(rgba, w, h);
  const edge = computeEdgeQuality(rgba, w, h);
  return {
    width: w,
    height: h,
    opaqueCount: n,
    opaqueRatio: n / (w * h),
    softAlphaCount: acc.softAlpha,
    borderAlphaCount: acc.borderAlpha,
    bounds,
    boundsFillRatio: n / (Math.max(1, bx1 - bx0) * Math.max(1, by1 - by0)),
    centerOffset: Math.hypot((cx - w / 2) / (w / 2), (cy - h / 2) / (h / 2)),
    strayPixelCount: edge.strayPixelCount,
    edgeSpikeCount: edge.edgeSpikeCount,
    edgeSmoothnessRatio: edge.edgeSmoothnessRatio,
    lumRange: n > 0 ? acc.lums[n - 1]! - acc.lums[0]! : 0,
    lumP10: n > 0 ? acc.lums[Math.floor(n * 0.1)]! : 0,
    lumP90: n > 0 ? acc.lums[Math.min(n - 1, Math.floor(n * 0.9))]! : 0,
    lumP95: n > 0 ? acc.lums[Math.min(n - 1, Math.floor(n * 0.95))]! : 0,
    darkCrushRate: n > 0 ? acc.crushed / n : 0,
    topBottomContrast:
      acc.topN > 0 && acc.botN > 0 ? Math.max(0, acc.topSum / acc.topN - acc.botSum / acc.botN) : 0,
    hueShiftDegrees:
      acc.darkHues.length && acc.lightHues.length ? hueDelta(avgDarkHue, avgLightHue) : 0,
    uniqueColors: acc.colors.size,
    quantizedColors: acc.quantized.size,
    isolatedNoiseRate,
    checkerRate,
  };
};
