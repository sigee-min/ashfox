import type { UvRect } from '../../model/identity';
import type { CanonicalTextureRaster } from '../../textures/textureRecipe/raster';

const split = ([x, y, right, bottom]: UvRect): readonly [UvRect, UvRect] => {
  if (right - x > bottom - y) {
    const mid = Math.floor((x + right) / 2);
    return [
      [x, y, mid, bottom],
      [mid, y, right, bottom],
    ];
  }
  const mid = Math.floor((y + bottom) / 2);
  return [
    [x, y, right, mid],
    [x, mid, right, bottom],
  ];
};

type Sample<T> = (
  out: T,
  x: number,
  y: number,
  area: number,
  centerX: number,
  centerY: number,
) => void;

export const sampleTexel = <T>(target: T, crop: UvRect, x: number, y: number, add: Sample<T>) => {
  const left = Math.max(x, crop[0]),
    top = Math.max(y, crop[1]);
  const right = Math.min(x + 1, crop[2]),
    bottom = Math.min(y + 1, crop[3]);
  if (right <= left || bottom <= top) return;
  add(target, x, y, (right - left) * (bottom - top), (left + right) / 2, (top + bottom) / 2);
};

export const scanTexels = <T>(target: T, crop: UvRect, add: Sample<T>) => {
  for (let row = Math.floor(crop[1]); row < crop[3]; row++)
    for (let col = Math.floor(crop[0]); col < crop[2]; col++)
      sampleTexel(target, crop, col, row, add);
};

// Cache complete subtrees, descending only along crop boundaries on subsequent
// queries. Partial leaves share decoded texels without reading outside the UV.
const rectangles = <T>(
  atlas: UvRect,
  empty: () => T,
  add: Sample<T>,
  merge: (out: T, part: T) => void,
) => {
  const cache = new Map<number, T>();
  const visit = (out: T, id: number, bounds: UvRect, crop: UvRect): void => {
    const [x, y, right, bottom] = bounds;
    const left = Math.max(x, crop[0]),
      top = Math.max(y, crop[1]),
      end = Math.min(right, crop[2]),
      stop = Math.min(bottom, crop[3]);
    if (end <= left || stop <= top) return;
    const full = left === x && top === y && end === right && stop === bottom;
    const saved = full && cache.get(id);
    if (saved) return merge(out, saved);
    const target = full ? empty() : out;
    if (right - x <= 16 && bottom - y <= 16) {
      scanTexels(target, [left, top, end, stop], add);
    } else {
      const [a, b] = split(bounds);
      visit(target, id * 2, a, crop);
      visit(target, id * 2 + 1, b, crop);
    }
    if (full) {
      cache.set(id, target);
      merge(out, target);
    }
  };
  return (crop: UvRect) => {
    const result = empty();
    visit(result, 1, atlas, crop);
    return result;
  };
};

export const pixelColor = (raster: CanonicalTextureRaster, offset: number) => {
  const bytes = raster.rgba;
  const rgb = bytes.at(offset)! * 65536 + bytes.at(offset + 1)! * 256 + bytes.at(offset + 2)!;
  return '#' + rgb.toString(16).padStart(6, '0');
};

export const indexCoverage = (raster: CanonicalTextureRaster) => {
  const { width, height } = raster;
  const atlas: UvRect = [0, 0, width, height];
  const rows: Uint8Array[] = [];
  const alpha = (x: number, y: number) => {
    const row = (rows[y] ??= new Uint8Array(width));
    // Reserve zero for unread texels.
    if (!row[x]) {
      const value = raster.rgba.at((y * width + x) * 4 + 3)!;
      row[x] = value === 255 ? 3 : value >= 128 ? 2 : 1;
    }
    return row[x]! - 1;
  };
  return rectangles(
    atlas,
    () => ({ ones: 0, opaque: true }),
    (out, x, y) => {
      const value = alpha(x, y);
      if (value) out.ones++;
      if (value !== 2) out.opaque = false;
    },
    (out, part) => {
      out.ones += part.ones;
      out.opaque &&= part.opaque;
    },
  );
};
