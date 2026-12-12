import assert from 'node:assert/strict';
import { decodePngBytesRgba, encodeRgbaBufferPng } from '@ashfox/engine-core';

interface FrameMetrics {
  readonly meanLum: number;
  readonly lowerHalfMeanLum: number;
  readonly lampHeadPx: number;
  readonly litSurfaceCoverage: number;
  readonly neonPx: number;
  readonly leafPx: number;
}

/** Night neon frame crop of the unoccluded Metro arterial street tree at (-6.5, 15.5). */
const STREET_TREE_CROP = [350, 180, 470, 310] as const;

export const displayLuma = (r: number, g: number, b: number): number =>
  0.2126 * r + 0.7152 * g + 0.0722 * b;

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
  let litSurfacePx = 0;
  const streetStart = Math.floor(height * 0.4);
  let neonPx = 0;
  let leafPx = 0;
  for (let i = 0; i < rgba.length; i += 4) {
    const [r, g, b] = [rgba[i]!, rgba[i + 1]!, rgba[i + 2]!];
    const luminance = displayLuma(r, g, b);
    lumSum += luminance;
    const [x, y] = [(i / 4) % width, Math.floor(i / 4 / width)];
    if (y >= lowerStart) lowerLumSum += luminance;
    if (luminance >= 200) lampHeadPx += 1;
    if (y >= streetStart && luminance >= 55 && luminance < 200 && r >= b * 0.85) {
      litSurfacePx += 1;
    }
    const mx = Math.max(r, g, b);
    const mn = Math.min(r, g, b);
    if (mx >= 140 && mx - mn >= 65) neonPx += 1;
    if (x >= x0 && x < x1 && y >= y0 && y < y1 && isLeafHue(r, g, b)) leafPx += 1;
  }
  return {
    meanLum: lumSum / (width * height),
    lowerHalfMeanLum: lowerLumSum / (width * (height - lowerStart)),
    lampHeadPx,
    litSurfaceCoverage: litSurfacePx / (width * (height - streetStart)),
    neonPx,
    leafPx,
  };
};

export const verifyNightGrade = (
  day: Pick<FrameMetrics, 'meanLum'>,
  night: FrameMetrics,
  label: string,
): void => {
  assert.ok(
    night.meanLum < day.meanLum * 0.72,
    `${label}: night luminance (${night.meanLum.toFixed(2)}) must be below 72% of day (${day.meanLum.toFixed(2)})`,
  );
  verifyLitStreet(night, label);
  assert.ok(
    night.lampHeadPx > 120,
    `${label}: expected >120 emissive lamp-head pixels (got ${night.lampHeadPx})`,
  );
};

// SwiftShader measured 141.35 at noon and 96.47 at night. Separate jobs cannot
// share frames. A common floor guarantees night < 72% of the actual noon frame.
const PLAZA_DAY_FLOOR = 138;

export const verifyPlazaGrade = (period: 'day' | 'night', frame: FrameMetrics): void => {
  if (period === 'night') {
    verifyNightGrade({ meanLum: PLAZA_DAY_FLOOR }, frame, 'plaza_night');
    return;
  }
  assert.ok(
    frame.meanLum >= PLAZA_DAY_FLOOR,
    `plaza_day: luminance ${frame.meanLum.toFixed(2)} must be at least ${PLAZA_DAY_FLOOR}`,
  );
};

/** Lower 60% coverage excludes bright emitters and predominantly blue sky. */
export const verifyLitStreet = (frame: FrameMetrics, label: string): void => {
  assert.ok(
    frame.lowerHalfMeanLum >= 32,
    `${label}: lower-half luminance (${frame.lowerHalfMeanLum.toFixed(2)}) must be at least 32`,
  );
  assert.ok(
    frame.litSurfaceCoverage > 0.1,
    `${label}: warm/lit street coverage (${(frame.litSurfaceCoverage * 100).toFixed(2)}%) must exceed 10%`,
  );
};

/** Pin exact gate boundaries and ensure RGB metrics do not misclassify sky/emitters as streets. */
export const verifyNightGateBoundaries = (): void => {
  const day: FrameMetrics = {
    meanLum: 100,
    lowerHalfMeanLum: 100,
    lampHeadPx: 0,
    litSurfaceCoverage: 1,
    neonPx: 0,
    leafPx: 0,
  };
  const night: FrameMetrics = {
    meanLum: 71.999,
    lowerHalfMeanLum: 32,
    lampHeadPx: 121,
    litSurfaceCoverage: 0.1001,
    neonPx: 0,
    leafPx: 0,
  };
  verifyPlazaGrade('day', { ...day, meanLum: PLAZA_DAY_FLOOR });
  assert.throws(
    () => verifyPlazaGrade('day', { ...day, meanLum: PLAZA_DAY_FLOOR - 0.01 }),
    /plaza_day/,
  );
  verifyPlazaGrade('night', night);
  assert.throws(
    () => verifyPlazaGrade('night', { ...night, meanLum: PLAZA_DAY_FLOOR * 0.72 }),
    /72%/,
  );
  verifyNightGrade(day, night, 'boundary');
  assert.throws(() => verifyNightGrade(day, { ...night, meanLum: 72 }, 'daylight'), /72%/);
  assert.throws(
    () => verifyNightGrade(day, { ...night, lowerHalfMeanLum: 31.99 }, 'dark'),
    /at least 32/,
  );
  assert.throws(
    () => verifyNightGrade(day, { ...night, lampHeadPx: 120 }, 'unlit lamp'),
    /emissive lamp-head/,
  );
  assert.throws(
    () => verifyNightGrade(day, { ...night, litSurfaceCoverage: 0.1 }, 'no pools'),
    /10%/,
  );
  const rgba = new Uint8Array(4 * 5 * 4);
  for (let i = 0; i < 20; i += 1) rgba.set([0, 0, 0, 255], i * 4);
  // Top 40% is excluded from the street metric even if warm and bright.
  rgba.set([180, 120, 80, 255], 0);
  rgba.set([200, 200, 200, 255], 4);
  rgba.set([80, 70, 60, 255], 8 * 4);
  rgba.set([200, 200, 200, 255], 9 * 4);
  rgba.set([40, 80, 180, 255], 10 * 4);
  rgba.set([54, 54, 54, 255], 11 * 4);
  rgba.set([55, 55, 55, 255], 12 * 4);
  rgba.set([199, 199, 199, 255], 13 * 4);
  const measured = measureFrame(Buffer.from(encodeRgbaBufferPng(rgba, 4, 5)));
  assert.equal(measured.lampHeadPx, 2);
  assert.equal(measured.litSurfaceCoverage, 3 / 12);
};
