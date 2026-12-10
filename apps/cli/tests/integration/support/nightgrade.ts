import assert from 'node:assert/strict';
import { decodePngBytesRgba } from '@ashfox/engine-core';

interface FrameMetrics {
  readonly meanLum: number;
  readonly lowerHalfMeanLum: number;
  readonly lampHeadPx: number;
  readonly neonPx: number;
  readonly leafPx: number;
}

/** Night neon frame crop of the unoccluded Metro arterial street tree at (-5.5, 15.5). */
const STREET_TREE_CROP = [350, 180, 470, 310] as const;

const isLeafHue = (r: number, g: number, b: number): boolean =>
  g >= 20 && g > r * 1.3 && g > b * 1.3;

export const measureFrame = (bytes: Buffer): FrameMetrics => {
  const image = decodePngBytesRgba(bytes);
  assert.ok(image, 'rendered PNG must decode to RGBA');
  const { rgba, width, height } = image;
  const [x0, y0, x1, y1] = STREET_TREE_CROP;
  const lowerStart = Math.floor(height / 2);
  let lumSum = 0;
  let lowerLumSum = 0;
  let lampHeadPx = 0;
  let neonPx = 0;
  let leafPx = 0;
  for (let i = 0; i < rgba.length; i += 4) {
    const [r, g, b] = [rgba[i]!, rgba[i + 1]!, rgba[i + 2]!];
    const luminance = 0.2126 * r + 0.7152 * g + 0.0722 * b;
    lumSum += luminance;
    const [x, y] = [(i / 4) % width, Math.floor(i / 4 / width)];
    if (y >= lowerStart) lowerLumSum += luminance;
    if (luminance >= 200) lampHeadPx += 1;
    const mx = Math.max(r, g, b);
    const mn = Math.min(r, g, b);
    if (mx >= 140 && mx - mn >= 65) neonPx += 1;
    if (x >= x0 && x < x1 && y >= y0 && y < y1 && isLeafHue(r, g, b)) leafPx += 1;
  }
  return {
    meanLum: lumSum / (width * height),
    lowerHalfMeanLum: lowerLumSum / (width * (height - lowerStart)),
    lampHeadPx,
    neonPx,
    leafPx,
  };
};

export const verifyNightGrade = (day: FrameMetrics, night: FrameMetrics, label: string): void => {
  assert.ok(
    night.meanLum < day.meanLum * 0.72,
    `${label}: night luminance (${night.meanLum.toFixed(2)}) must be below 72% of day (${day.meanLum.toFixed(2)})`,
  );
  assert.ok(
    night.lowerHalfMeanLum >= 32,
    `${label}: night lower-half luminance (${night.lowerHalfMeanLum.toFixed(2)}) must be at least 32`,
  );
  assert.ok(night.lampHeadPx > 0, `${label}: night must contain lamp-head luminance >= 200`);
};
