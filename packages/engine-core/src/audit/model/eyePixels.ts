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

const packedRgb = (raster: CanonicalTextureRaster, offset: number) => {
  const bytes = raster.rgba;
  return bytes.at(offset)! * 65536 + bytes.at(offset + 1)! * 256 + bytes.at(offset + 2)!;
};
const hex = (rgb: number) => '#' + rgb.toString(16).padStart(6, '0');
export const pixelColor = (raster: CanonicalTextureRaster, offset: number) =>
  hex(packedRgb(raster, offset));

const pixels = (
  width: number,
  Row: Uint8ArrayConstructor | Uint32ArrayConstructor,
  read: (offset: number) => number,
) => {
  const rows: (Uint8Array | Uint32Array)[] = [];
  return (x: number, y: number) => {
    const row = (rows[y] ??= new Row(width));
    // Reserve zero for unread texels.
    if (!row[x]) row[x] = read((y * width + x) * 4) + 1;
    return row[x]! - 1;
  };
};

type Histogram = Map<number, number>;
const increment = (out: Histogram, color: number, count: number) => {
  out.set(color, (out.get(color) ?? 0) + count);
};

type Exclusion = (pixel: number) => boolean;
const colorIndex = (
  atlas: UvRect,
  alpha: (x: number, y: number) => number,
  rgb: (x: number, y: number) => number,
) => {
  const make = (excluded?: Exclusion) =>
    rectangles(
      atlas,
      (): Histogram => new Map(),
      (out, x, y, area) => {
        if (alpha(x, y) && !excluded?.(y * atlas[2] + x)) increment(out, rgb(x, y), area);
      },
      (out, part) => {
        for (const [key, n] of part) increment(out, key, n);
      },
    );
  const all = make();
  // A stamp keeps its own summaries because the first containing declaration
  // can differ between crops. All summaries share the same decoded texels.
  const indexes = new WeakMap<Exclusion, typeof all>();
  const histogramFor = (excluded?: Exclusion) => {
    if (!excluded) return all;
    let histogram = indexes.get(excluded);
    if (!histogram) indexes.set(excluded, (histogram = make(excluded)));
    return histogram;
  };
  return (uv: UvRect, excluded?: Exclusion): ReadonlyMap<string, number> => {
    const result = new Map<string, number>();
    for (const [color, n] of histogramFor(excluded)(uv)) result.set(hex(color), n);
    return result;
  };
};

export const indexPaintPixels = (raster: CanonicalTextureRaster) => {
  const { width, height } = raster;
  const atlas: UvRect = [0, 0, width, height];
  const alpha = pixels(width, Uint8Array, (offset) => {
    const value = raster.rgba.at(offset + 3)!;
    return value === 255 ? 2 : value >= 128 ? 1 : 0;
  });
  const rgb = pixels(width, Uint32Array, (offset) => packedRgb(raster, offset));
  const coverage = rectangles(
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
  return { coverage, colors: colorIndex(atlas, alpha, rgb) };
};
