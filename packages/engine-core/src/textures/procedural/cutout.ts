import type { TextureUsedArea } from '../../model/texture';

/** Exact squared Euclidean distance transform per isolated image. Straight sRGB,
 * linear coverage. Ties prefer the earliest covered pixel in raster order. */
const closerRight = (left: number, right: number, i: number): boolean =>
  right >= 0 && (left < 0 || right - i < i - left);
const nearestInRows = (covered: (i: number) => boolean, size: number, n: number): Int32Array => {
  const rows = new Int32Array(size * n).fill(-1);
  for (let start = 0; start < rows.length; start += size) {
    let left = -1;
    for (let i = start; i < start + size; i++) {
      if (covered(i)) left = i;
      rows[i] = left;
    }
    let right = -1;
    for (let i = start + size - 1; i >= start; i--) {
      if (covered(i)) right = i;
      if (closerRight(rows[i]!, right, i)) rows[i] = right;
    }
  }
  return rows;
};

// Lower envelope of the squared distances to each row's closest covered sample.
// Each row is pushed and popped at most once per column.
const columnEnvelope = (
  rows: Int32Array,
  width: number,
  x: number,
  sites: Int32Array,
  starts: Float64Array,
): number => {
  let last = -1;
  const intercept = (y: number) => y * y + ((rows[y * width + x]! % width) - x) ** 2;
  for (let y = 0; y < sites.length; y++) {
    if (rows[y * width + x]! < 0) continue;
    let start = -Infinity;
    while (last >= 0) {
      const prev = sites[last]!;
      start = (intercept(y) - intercept(prev)) / (2 * (y - prev));
      if (start > starts[last]!) break;
      last--;
    }
    sites[++last] = y;
    starts[last] = start;
  }
  return last;
};

export const visitNearest = (
  width: number,
  height: number,
  covered: (i: number) => boolean,
  visit: (i: number, nearest: number) => void,
): boolean => {
  const rows = nearestInRows(covered, width, height);
  const sites = new Int32Array(height);
  const starts = new Float64Array(height);
  for (let x = 0; x < width; x++) {
    const last = columnEnvelope(rows, width, x, sites, starts);
    if (last < 0) return false;
    let k = 0;
    for (let y = 0; y < height; y++) {
      while (k < last && starts[k + 1]! < y) k++;
      const i = y * width + x;
      if (!covered(i)) visit(i, rows[sites[k]! * width + x]!);
    }
  }
  return true;
};

/**
 * Gives every pixel outside the used areas the first `bytes` of the nearest used one, so that no
 * filter or smaller level mixes unused ground into an island. Nothing used leaves the image alone.
 */
export const fillUnused = (
  rgba: Uint8Array,
  width: number,
  height: number,
  areas: readonly TextureUsedArea[],
  bytes: number,
): void => {
  const used = new Uint8Array(width * height);
  for (const area of areas)
    for (let row = 0; row < area.height; row++)
      for (let col = 0; col < area.width; col++)
        if (!area.bits || area.bits[row * area.width + col] === '1')
          used[(area.y + row) * width + area.x + col] = 1;
  visitNearest(
    width,
    height,
    (i) => used[i] === 1,
    (i, nearest) => rgba.copyWithin(i * 4, nearest * 4, nearest * 4 + bytes),
  );
};
