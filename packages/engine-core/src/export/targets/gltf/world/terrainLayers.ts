/** The mip chain of one terrain array layer: sRGB alpha-weighted, linear data or renormalized normals. */

import { SRGB_BYTE_TO_LINEAR, linearToSrgbByte } from '../../../../textures/colorSpace';

type TerrainChannelMode = 'srgb' | 'linear' | 'normal';

export interface TerrainMipLevel {
  readonly width: number;
  readonly height: number;
  readonly data: Uint8Array;
}

const toByte = (v: number): number => (v <= 0 ? 0 : v >= 1 ? 255 : Math.round(v * 255));

/** Writes one texel at `out` from the four source texels at `i0`..`i3`. */
type TexelFilter = (
  src: Uint8Array,
  i0: number,
  i1: number,
  i2: number,
  i3: number,
  dst: Uint8Array,
  out: number,
) => void;

/** Averages in linear light by alpha weight; four transparent texels weigh evenly. */
const srgbTexel: TexelFilter = (src, i0, i1, i2, i3, dst, out) => {
  const a0 = src[i0 + 3]! / 255;
  const a1 = src[i1 + 3]! / 255;
  const a2 = src[i2 + 3]! / 255;
  const a3 = src[i3 + 3]! / 255;
  const alpha = a0 + a1 + a2 + a3;
  for (let c = 0; c < 3; c += 1) {
    const v0 = SRGB_BYTE_TO_LINEAR[src[i0 + c]!]!;
    const v1 = SRGB_BYTE_TO_LINEAR[src[i1 + c]!]!;
    const v2 = SRGB_BYTE_TO_LINEAR[src[i2 + c]!]!;
    const v3 = SRGB_BYTE_TO_LINEAR[src[i3 + c]!]!;
    const mean =
      alpha > 1e-6 ? (v0 * a0 + v1 * a1 + v2 * a2 + v3 * a3) / alpha : (v0 + v1 + v2 + v3) * 0.25;
    dst[out + c] = linearToSrgbByte(mean);
  }
  dst[out + 3] = toByte(alpha * 0.25);
};

const linearTexel: TexelFilter = (src, i0, i1, i2, i3, dst, out) => {
  for (let c = 0; c < 4; c += 1) {
    dst[out + c] = Math.round((src[i0 + c]! + src[i1 + c]! + src[i2 + c]! + src[i3 + c]!) * 0.25);
  }
};

const signed = (byte: number): number => (byte / 255) * 2 - 1;

const signedSum = (src: Uint8Array, i0: number, i1: number, i2: number, i3: number): number =>
  signed(src[i0]!) + signed(src[i1]!) + signed(src[i2]!) + signed(src[i3]!);

const normalTexel: TexelFilter = (src, i0, i1, i2, i3, dst, out) => {
  const x = signedSum(src, i0, i1, i2, i3);
  const y = signedSum(src, i0 + 1, i1 + 1, i2 + 1, i3 + 1);
  const z = signedSum(src, i0 + 2, i1 + 2, i2 + 2, i3 + 2);
  const len = Math.hypot(x, y, z);
  if (len > 1e-6) {
    dst[out] = toByte((x / len) * 0.5 + 0.5);
    dst[out + 1] = toByte((y / len) * 0.5 + 0.5);
    dst[out + 2] = toByte((z / len) * 0.5 + 0.5);
  } else {
    dst[out] = 128;
    dst[out + 1] = 128;
    dst[out + 2] = 255;
  }
  dst[out + 3] = Math.round((src[i0 + 3]! + src[i1 + 3]! + src[i2 + 3]! + src[i3 + 3]!) * 0.25);
};

/** Halves a level; an axis of one texel repeats it and an odd trailing texel is dropped. */
const nextLevel = (
  { width, height, data }: TerrainMipLevel,
  mode: TerrainChannelMode,
): TerrainMipLevel => {
  const w = Math.max(1, width >> 1);
  const h = Math.max(1, height >> 1);
  const next = new Uint8Array(w * h * 4);
  const right = width > 1 ? 4 : 0;
  const below = height > 1 ? width * 4 : 0;
  for (let y = 0, out = 0; y < h; y += 1) {
    for (let x = 0; x < w; x += 1, out += 4) {
      const i = (y * width + x) * 8;
      const j = i + below;
      if (mode === 'srgb') srgbTexel(data, i, i + right, j, j + right, next, out);
      else if (mode === 'normal') normalTexel(data, i, i + right, j, j + right, next, out);
      else linearTexel(data, i, i + right, j, j + right, next, out);
    }
  }
  return { width: w, height: h, data: next };
};

/**
 * Generates an aligned mip chain preserving authored level-0 inputs for later art passes.
 * Uses alpha-weighted linear-light filtering for `'srgb'`, linear averaging for `'linear'`
 * (packed height/roughness/AO/metallic), and unit-length vector renormalization for `'normal'`.
 */
export const buildTerrainMipChain = (
  level0Rgba: Uint8Array,
  width: number,
  height: number,
  mode: TerrainChannelMode,
): TerrainMipLevel[] => {
  if (level0Rgba.byteLength !== width * height * 4) {
    throw new RangeError(
      `Expected ${width * height * 4} RGBA bytes for level 0, got ${level0Rgba.byteLength}`,
    );
  }
  let level: TerrainMipLevel = { width, height, data: level0Rgba.slice() };
  const levels = [level];
  while (level.width > 1 || level.height > 1) {
    level = nextLevel(level, mode);
    levels.push(level);
  }
  return levels;
};
