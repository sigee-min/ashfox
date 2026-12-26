import {
  canonicalRgbaBackingBuffer,
  sealCanonicalRgba,
  type CanonicalTextureRaster,
} from '../../textures/textureRecipe/raster';
export const createCanonicalRaster = (
  width: number,
  height: number,
  rgba: Uint8Array,
): CanonicalTextureRaster => Object.freeze({ width, height, rgba: sealCanonicalRgba(rgba) });

export const isVisibleSpriteAlphaByte = (alpha: number): boolean => alpha > 0;

const bleedNeighbor = (
  filled: Uint8Array,
  rgba: Uint8Array,
  queue: Int32Array,
  tail: number,
  fromOff: number,
  to: number,
): number => {
  if (filled[to]) return tail;
  filled[to] = 1;
  rgba.copyWithin(to * 4, fromOff, fromOff + 3);
  queue[tail] = to;
  return tail + 1;
};

/** Dilate nearest visible RGB into fully transparent texels (alpha stays 0) deterministically. */
export const bleedTransparentRgb = (raster: CanonicalTextureRaster): CanonicalTextureRaster => {
  const { width, height } = raster;
  const total = width * height;
  if (total < 2) return raster;
  const backing = canonicalRgbaBackingBuffer(raster.rgba);
  const alphaAt = backing
    ? (i: number) => backing[i * 4 + 3]!
    : (i: number) => raster.rgba.at(i * 4 + 3)!;
  const first = alphaAt(0) !== 0;
  let mixed = false;
  for (let i = 1; i < total; i += 1) {
    if ((alphaAt(i) !== 0) !== first) {
      mixed = true;
      break;
    }
  }
  if (!mixed) return raster;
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
    const off = from * 4;
    if (x + 1 < width) tail = bleedNeighbor(filled, rgba, queue, tail, off, from + 1);
    if (x > 0) tail = bleedNeighbor(filled, rgba, queue, tail, off, from - 1);
    if (y + 1 < height) tail = bleedNeighbor(filled, rgba, queue, tail, off, from + width);
    if (y > 0) tail = bleedNeighbor(filled, rgba, queue, tail, off, from - width);
  }
  return createCanonicalRaster(width, height, rgba);
};
