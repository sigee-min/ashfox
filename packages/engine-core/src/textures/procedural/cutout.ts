/** Exact squared Euclidean distance transform per isolated square. Straight sRGB,
 * linear coverage. Ties prefer the earliest covered pixel in raster order. */
const closerRight = (left: number, right: number, i: number): boolean =>
  right >= 0 && (left < 0 || right - i < i - left);
const nearestInRows = (covered: (i: number) => boolean, size: number): Int32Array => {
  const rows = new Int32Array(size * size).fill(-1);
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
  n: number,
  x: number,
  sites: Int32Array,
  starts: Float64Array,
): number => {
  let last = -1;
  const intercept = (y: number) => y * y + ((rows[y * n + x]! % n) - x) ** 2;
  for (let y = 0; y < n; y++) {
    if (rows[y * n + x]! < 0) continue;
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
  size: number,
  covered: (i: number) => boolean,
  visit: (i: number, nearest: number) => void,
): boolean => {
  const rows = nearestInRows(covered, size);
  const sites = new Int32Array(size);
  const starts = new Float64Array(size);
  for (let x = 0; x < size; x++) {
    const last = columnEnvelope(rows, size, x, sites, starts);
    if (last < 0) return false;
    let k = 0;
    for (let y = 0; y < size; y++) {
      while (k < last && starts[k + 1]! < y) k++;
      const i = y * size + x;
      if (!covered(i)) visit(i, rows[sites[k]! * size + x]!);
    }
  }
  return true;
};
export const padCutoutCell = (rgba: Uint8Array, size: number): void => {
  const any = visitNearest(
    size,
    (i) => !!rgba[4 * i + 3],
    (i, nearest) => {
      const dst = i * 4,
        src = nearest * 4;
      rgba[dst] = rgba[src]!;
      rgba[dst + 1] = rgba[src + 1]!;
      rgba[dst + 2] = rgba[src + 2]!;
    },
  );
  if (!any) rgba.fill(0);
};
