import {
  canonicalRgbaBackingBuffer,
  sealCanonicalRgba,
  type CanonicalTextureRaster,
} from '../../textures/textureRecipe/raster';

/** Wrap freshly allocated RGBA bytes in a frozen canonical texture raster view. */
export const createCanonicalRaster = (
  width: number,
  height: number,
  rgba: Uint8Array,
): CanonicalTextureRaster => Object.freeze({ width, height, rgba: sealCanonicalRgba(rgba) });

const NEIGHBOURS: readonly (readonly [number, number])[] = [
  [1, 0],
  [-1, 0],
  [0, 1],
  [0, -1],
];

const hasMixedAlphaInBuffer = (backing: Uint8Array, total: number): boolean => {
  const firstOpaque = backing[3] !== 0;
  for (let i = 1; i < total; i += 1) {
    if ((backing[i * 4 + 3] !== 0) !== firstOpaque) return true;
  }
  return false;
};

const hasMixedAlpha = (raster: CanonicalTextureRaster, total: number): boolean => {
  if (total < 2) return false;
  const backing = canonicalRgbaBackingBuffer(raster.rgba);
  if (backing) return hasMixedAlphaInBuffer(backing, total);
  const firstOpaque = raster.rgba.at(3) !== 0;
  for (let i = 1; i < total; i += 1) {
    if ((raster.rgba.at(i * 4 + 3) !== 0) !== firstOpaque) return true;
  }
  return false;
};

/**
 * Dilate the nearest visible RGB into fully transparent texels (alpha stays 0), so linear
 * filtering, mip minification and atlas edge bleed never average toward black.
 * Breadth-first in raster order, so the result is deterministic.
 */
export const bleedTransparentRgb = (raster: CanonicalTextureRaster): CanonicalTextureRaster => {
  const { width, height } = raster;
  const total = width * height;
  if (!hasMixedAlpha(raster, total)) return raster;
  const rgba = raster.rgba.copy();
  const filled = new Uint8Array(total);
  const queue = new Int32Array(total);
  let tail = 0;
  for (let i = 0; i < total; i += 1) {
    if (rgba[i * 4 + 3] !== 0) {
      filled[i] = 1;
      queue[tail++] = i;
    }
  }
  for (let head = 0; head < tail; head += 1) {
    const from = queue[head]!;
    const x = from % width;
    const y = (from - x) / width;
    for (const [dx, dy] of NEIGHBOURS) {
      const nx = x + dx;
      const ny = y + dy;
      if (nx < 0 || ny < 0 || nx >= width || ny >= height) continue;
      const to = ny * width + nx;
      if (filled[to]) continue;
      filled[to] = 1;
      rgba.copyWithin(to * 4, from * 4, from * 4 + 3);
      queue[tail++] = to;
    }
  }
  return createCanonicalRaster(width, height, rgba);
};
