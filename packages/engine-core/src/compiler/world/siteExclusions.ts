import type { WorldSourceUnit } from '../../project/world/contract';
import { gridWorldCoord } from './noise';

export type SiteExclusions = (
  index: number,
  distance: number,
  core: number,
  radius: number,
) => boolean;

const addSpan = (
  rows: Array<Int32Array | undefined>,
  row: number,
  width: number,
  size: number,
  grid: (v: number) => number,
  x: number,
  dz: number,
  r: number,
): void => {
  const span = Math.sqrt(Math.max(0, r * r - dz * dz));
  let left = Math.max(0, Math.floor(grid(x - span)) - 1);
  let right = Math.min(width - 1, Math.ceil(grid(x + span)) + 1);
  const outside = (col: number) => Math.hypot(gridWorldCoord(col, width, size) - x, dz) > r;
  while (left <= right && outside(left)) left++;
  while (left <= right && outside(right)) right--;
  if (left > right) return;
  const counts = (rows[row] ??= new Int32Array(width + 1));
  counts[left]!++;
  counts[right + 1]!--;
};

// Sparse rows of interval differences. Check endpoints with the same inclusive
// distance predicate as the envelope so exact boundary cells survive rounding.
const coverage = (width: number, size: number) => {
  const rows: Array<Int32Array | undefined> = [];
  const scale = (width - 1) / size;
  const grid = (v: number) => (v + size / 2) * scale;
  const add = (x: number, z: number, r: number) => {
    const last = Math.min(width - 1, Math.ceil(grid(z + r)));
    for (let row = Math.max(0, Math.floor(grid(z - r))); row <= last; row++) {
      const dz = gridWorldCoord(row, width, size) - z;
      if (Math.abs(dz) > r) continue;
      addSpan(rows, row, width, size, grid, x, dz, r);
    }
  };
  const finish = () => {
    for (const row of rows) {
      if (!row) continue;
      for (let x = 1; x < width; x++) row[x]! += row[x - 1]!;
    }
    return (i: number) => rows[Math.floor(i / width)]?.[i % width] ?? 0;
  };
  return { add, finish };
};

export const indexSiteExclusions = (
  source: WorldSourceUnit,
  width: number,
  size: number,
): SiteExclusions => {
  const portals = coverage(width, size);
  for (const b of source.bridges) portals.add(b.at[0], b.at[1], b.span / 2 + 4);
  for (const c of source.caves) portals.add(c.entrance[0], c.entrance[2], c.radius + 6);
  const sites = coverage(width, size);
  if (source.settlements.length > 1) {
    for (const s of source.settlements) sites.add(s.at[0], s.at[1], s.radius + 1);
  }
  const protectedAt = portals.finish();
  const sitesAt = sites.finish();
  return (i, dist, core, radius) =>
    protectedAt(i) > 0 || (dist > core && sitesAt(i) > (dist <= radius + 1 ? 1 : 0));
};
