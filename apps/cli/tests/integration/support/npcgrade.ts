import assert from 'node:assert/strict';
import { decodePngBytesRgba, encodeRgbaBufferPng } from '@ashfox/engine-core';
import { displayLuma } from './nightgrade';

interface NpcMetrics {
  readonly pixelCoverage: number;
  readonly heightCoverage: number;
  readonly headTorsoRatio: number;
  readonly legTorsoRatio: number;
  readonly colorEntropy: number;
  readonly luminanceEntropy: number;
}

/** A quantized histogram prevents tiny antialiasing changes from counting as texture variety. */
const entropy = (histogram: Uint32Array, total: number): number => {
  if (total === 0) return 0;
  return histogram.reduce((sum, count) => {
    if (count === 0) return sum;
    const p = count / total;
    return sum - p * Math.log2(p);
  }, 0);
};

const bandWidth = (
  rows: Uint32Array,
  first: number,
  last: number,
  low: number,
  high: number,
): number => {
  const start = Math.floor(first + (last - first + 1) * low);
  const end = Math.ceil(first + (last - first + 1) * high);
  return (
    rows.subarray(start, end).reduce((sum, count) => sum + count, 0) / Math.max(1, end - start)
  );
};

/** Compare the real rendered image with its live-world-free control, not background textures. */
const measureNpc = (frame: Buffer, background: Buffer): NpcMetrics => {
  const image = decodePngBytesRgba(frame);
  const control = decodePngBytesRgba(background);
  assert.ok(image && control);
  const { width, height, rgba } = image;
  assert.equal(control.width, width);
  assert.equal(control.height, height);
  const rows = new Uint32Array(height);
  const colors = new Uint32Array(512);
  const luminances = new Uint32Array(16);
  let total = 0;
  // The framing centers the resident; ignore distant world life outside the foreground.
  for (let y = Math.floor(height * 0.02); y < Math.ceil(height * 0.95); y += 1) {
    for (let x = Math.floor(width * 0.3); x < Math.ceil(width * 0.7); x += 1) {
      const i = (y * width + x) * 4;
      const [r, g, b] = [rgba[i]!, rgba[i + 1]!, rgba[i + 2]!];
      const delta = Math.max(
        Math.abs(r - control.rgba[i]!),
        Math.abs(g - control.rgba[i + 1]!),
        Math.abs(b - control.rgba[i + 2]!),
      );
      if (delta < 24) continue;
      total += 1;
      rows[y]! += 1;
      colors[(r >>> 5) * 64 + (g >>> 5) * 8 + (b >>> 5)]! += 1;
      luminances[Math.floor(displayLuma(r, g, b) / 16)]! += 1;
    }
  }
  const first = rows.findIndex((count) => count >= width * 0.01);
  let last = height - 1;
  while (last >= 0 && rows[last]! < width * 0.01) last -= 1;
  const torso = first < 0 ? 0 : bandWidth(rows, first, last, 0.25, 0.55);
  return {
    pixelCoverage: total / (width * height),
    heightCoverage: first < 0 ? 0 : (last - first + 1) / height,
    headTorsoRatio: torso > 0 ? bandWidth(rows, first, last, 0.03, 0.18) / torso : 0,
    legTorsoRatio: torso > 0 ? bandWidth(rows, first, last, 0.65, 0.9) / torso : 0,
    colorEntropy: entropy(colors, total),
    luminanceEntropy: entropy(luminances, total),
  };
};

export const verifyNpcCloseup = (frame: Buffer, background: Buffer, label: string): void => {
  const metrics = measureNpc(frame, background);
  console.log(`${label} NPC closeup metrics`, metrics);
  const {
    pixelCoverage,
    heightCoverage,
    headTorsoRatio,
    legTorsoRatio,
    colorEntropy,
    luminanceEntropy,
  } = metrics;
  assert.ok(
    pixelCoverage >= 0.035 && pixelCoverage <= 0.22,
    `${label}: centered silhouette coverage ${pixelCoverage}`,
  );
  assert.ok(
    heightCoverage >= 0.55 && heightCoverage <= 0.9,
    `${label}: full-height silhouette coverage ${heightCoverage}`,
  );
  assert.ok(
    headTorsoRatio >= 0.25 && headTorsoRatio <= 0.95,
    `${label}: silhouette must have a distinct head (${headTorsoRatio})`,
  );
  assert.ok(
    legTorsoRatio >= 0.2 && legTorsoRatio <= 0.95,
    `${label}: silhouette must have distinct lower limbs (${legTorsoRatio})`,
  );
  assert.ok(
    colorEntropy >= 2.5 && luminanceEntropy >= 2,
    `${label}: foreground must have multi-tone PBR detail (color ${colorEntropy}, luma ${luminanceEntropy})`,
  );
};

/** Real PNG controls: a blank frame and a same-color rectangular proxy must fail. */
export const verifyNpcGateBoundaries = (): void => {
  const size = 100;
  const base = new Uint8Array(size * size * 4);
  for (let i = 3; i < base.length; i += 4) base[i] = 255;
  const encode = (rgba: Uint8Array) => Buffer.from(encodeRgbaBufferPng(rgba, size, size));
  const background = encode(base);
  assert.throws(() => verifyNpcCloseup(background, background, 'empty'), /silhouette coverage/);
  const flat = base.slice();
  for (let y = 12; y < 88; y += 1) {
    for (let x = 40; x < 60; x += 1) flat.set([160, 120, 80, 255], (y * size + x) * 4);
  }
  assert.throws(() => verifyNpcCloseup(encode(flat), background, 'box'), /distinct head/);
  const humanoid = base.slice();
  const colored = base.slice();
  const tones = [
    [64, 32, 32],
    [96, 64, 32],
    [160, 96, 64],
    [192, 160, 96],
    [224, 192, 160],
    [64, 96, 128],
    [96, 128, 160],
    [160, 192, 224],
  ];
  for (let y = 15; y < 85; y += 1) {
    for (let x = 40; x < 60; x += 1) {
      if (y < 30 && (x < 44 || x >= 56)) continue;
      if (y >= 55 && (x < 42 || (x >= 48 && x < 52) || x >= 58)) continue;
      const i = (y * size + x) * 4;
      humanoid.set([160, 120, 80, 255], i);
      colored.set([...tones[(x + y) % tones.length]!, 255], i);
    }
  }
  assert.throws(
    () => verifyNpcCloseup(encode(humanoid), background, 'flat humanoid'),
    /multi-tone PBR/,
  );
  verifyNpcCloseup(encode(colored), background, 'textured humanoid');
};
