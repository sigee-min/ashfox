/** Wall and corner frames of the interior shell, cut around openings and reserved cells. */
import {
  axialBox,
  projectInwardSpan,
  type VerticalSpan,
  wallAlongX,
  type WallSpan,
} from './shellTypes';
import {
  SUBVOXEL_UNITS_PER_BLOCK,
  type StructureOpeningMeta,
  type SubVoxelBoxIR,
} from '../contract';
import type { CardinalFacing, IntVec3 } from '../../../project/structure/contract';
import { packCellKey } from '../tiles';
import { paintBox, partBoxes, type ProfilePaint } from './profileShell';
import type { InteriorProfile } from './contract';
import type { RoomGrid } from './roomGrid';

export const openingWallCellSpan = (
  op: StructureOpeningMeta,
  alongX: boolean,
): readonly [number, number] => (alongX ? [op.from[0], op.to[0]] : [op.from[2], op.to[2]]);

export const openingVerticalSpan = (
  op: StructureOpeningMeta,
  minY = -Infinity,
): readonly [number, number] => [
  Math.max(minY, op.from[1] * SUBVOXEL_UNITS_PER_BLOCK),
  (op.to[1] + 1) * SUBVOXEL_UNITS_PER_BLOCK,
];

export const isOpeningAt = (
  openings: readonly StructureOpeningMeta[],
  wall: CardinalFacing,
  u: number,
  yLo: number,
  yHi: number,
): boolean => {
  const ax = wallAlongX(wall);
  return openings.some((op) => {
    if (op.wall !== wall) return false;
    const [u0, u1] = openingWallCellSpan(op, ax);
    return u >= u0 && u <= u1 && yHi >= op.from[1] && yLo <= op.to[1];
  });
};

export const wallCellKey = (wc: WallSpan, u: number): number => {
  const cellFixed =
    wc.inward > 0
      ? Math.floor(wc.fixed / SUBVOXEL_UNITS_PER_BLOCK)
      : Math.floor(wc.fixed / SUBVOXEL_UNITS_PER_BLOCK) - 1;
  return wc.alongX ? packCellKey(u, cellFixed) : packCellKey(cellFixed, u);
};

/** Checks whether a wall-adjacent interior cell is reserved (e.g. stair shaft or landing). */
export const isWallCellReserved = (
  wc: WallSpan,
  u: number,
  wallSkipCells: ReadonlySet<number>,
): boolean => wallSkipCells.has(wallCellKey(wc, u));

/** Partitions an inclusive wall cell span `[uMin, uMax]` into maximal unreserved runs. */
export const collectUnreservedWallRuns = (
  wc: WallSpan,
  uMin: number,
  uMax: number,
  wallSkipCells: ReadonlySet<number>,
): readonly (readonly [number, number])[] => {
  if (uMax < uMin) return [];
  if (wallSkipCells.size === 0) return [[uMin, uMax]];
  const runs: (readonly [number, number])[] = [];
  let start: number | null = null;
  for (let u = uMin; u <= uMax; u += 1) {
    if (isWallCellReserved(wc, u, wallSkipCells)) {
      if (start !== null) {
        runs.push([start, u - 1]);
        start = null;
      }
    } else if (start === null) {
      start = u;
    }
  }
  if (start !== null) runs.push([start, uMax]);
  return runs;
};

/** Checks whether a 16th-unit wall span `[a, b]` avoids every reserved wall cell. */
export const isWallSpanUnreserved = (
  wc: WallSpan,
  a: number,
  b: number,
  wallSkipCells: ReadonlySet<number>,
): boolean => {
  if (b <= a) return false;
  if (wallSkipCells.size === 0) return true;
  const c0 = Math.floor(a / SUBVOXEL_UNITS_PER_BLOCK);
  const c1 = Math.ceil(b / SUBVOXEL_UNITS_PER_BLOCK) - 1;
  for (let u = c0; u <= c1; u += 1) {
    if (isWallCellReserved(wc, u, wallSkipCells)) return false;
  }
  return true;
};

const mergeVerticalSpans = (spans: readonly VerticalSpan[]): readonly VerticalSpan[] => {
  if (spans.length <= 1) return spans;
  const sorted = [...spans].sort((a, b) => a[0] - b[0] || a[1] - b[1]);
  const out: VerticalSpan[] = [sorted[0]!];
  for (let i = 1; i < sorted.length; i += 1) {
    const cur = sorted[i]!;
    const prev = out[out.length - 1]!;
    if (cur[0] <= prev[1]) out[out.length - 1] = [prev[0], Math.max(prev[1], cur[1])];
    else out.push(cur);
  }
  return out;
};

const clipVerticalSpan = (
  y0: number,
  y1: number,
  blocked: readonly VerticalSpan[] | undefined,
): readonly VerticalSpan[] => {
  if (y1 <= y0) return [];
  if (!blocked || blocked.length === 0) return [[y0, y1]];
  const out: VerticalSpan[] = [];
  let cursor = y0;
  for (const [b0, b1] of blocked) {
    if (b1 <= cursor) continue;
    if (b0 >= y1) break;
    if (b0 > cursor) out.push([cursor, b0]);
    cursor = Math.max(cursor, b1);
    if (cursor >= y1) break;
  }
  if (cursor < y1) out.push([cursor, y1]);
  return out;
};

export interface WallLayer {
  readonly walls: readonly WallSpan[];
  readonly grid: RoomGrid;
  readonly skip: ReadonlySet<number>;
  /** Frame bottom and top, in 1/16 block. */
  readonly datum: number;
  readonly top: number;
  readonly paint: ProfilePaint;
}

/** Vertical spans of one wall cell with no full block behind them: doors, windows, holes. */
const bareSpans = (layer: WallLayer, wc: WallSpan, u: number): readonly VerticalSpan[] => {
  const U = SUBVOXEL_UNITS_PER_BLOCK;
  const fixed = Math.floor(wc.fixed / U) - (wc.inward > 0 ? 1 : 0);
  const [x, z] = wc.alongX ? [u, fixed] : [fixed, u];
  const spans: VerticalSpan[] = [];
  for (let y = Math.floor(layer.datum / U); y * U < layer.top; y += 1) {
    if (!layer.grid.backs(x, y, z)) spans.push([y * U, (y + 1) * U]);
  }
  return mergeVerticalSpans(spans);
};

/** Places a wall profile on every free wall cell, only where a full block backs it. */
export const wallBoxes = (
  layer: WallLayer,
  profile: InteriorProfile,
  tag: string,
): readonly SubVoxelBoxIR[] => {
  const out: SubVoxelBoxIR[] = [];
  const U = SUBVOXEL_UNITS_PER_BLOCK;
  for (const wc of layer.walls) {
    for (let u = wc.uMin; u <= wc.uMax; u += 1) {
      if (isWallCellReserved(wc, u, layer.skip)) continue;
      const bare = bareSpans(layer, wc, u);
      for (const box of partBoxes(profile.parts, [U, layer.top - layer.datum, 0], u)) {
        const [u0, y0, v0, u1, y1, v1] = box.at;
        const [d0, d1] = projectInwardSpan(wc, v0, v1);
        const open = clipVerticalSpan(layer.datum + y0, layer.datum + y1, bare);
        for (const [i, [lo, hi]] of open.entries()) {
          const bounds = axialBox(wc.alongX, u * U + u0, lo, d0, u * U + u1, hi, d1);
          out.push(
            paintBox(box, bounds, layer.paint, {
              id: `${tag}_${wc.wall}_${u}_${box.key}${open.length > 1 ? `_${i}` : ''}`,
              tag: `${tag}_${profile.name}`,
              fixture: 'trim',
              odd: Boolean(u & 1),
            }),
          );
        }
      }
    }
  }
  return out;
};

/** Places the corner boxes of a wall profile where both walls of a corner are whole. */
export const cornerBoxes = (
  layer: WallLayer,
  from: IntVec3,
  to: IntVec3,
  profile: InteriorProfile,
  tag: string,
): readonly SubVoxelBoxIR[] => {
  const U = SUBVOXEL_UNITS_PER_BLOCK;
  const corners = [
    ['nw', from[0] + 1, from[2] + 1, 'north', 'west'],
    ['ne', to[0] - 1, from[2] + 1, 'north', 'east'],
    ['sw', from[0] + 1, to[2] - 1, 'south', 'west'],
    ['se', to[0] - 1, to[2] - 1, 'south', 'east'],
  ] as const;
  const out: SubVoxelBoxIR[] = [];
  for (const [key, ux, uz, wallZ, wallX] of corners) {
    const [dx, dz] = [wallX === 'west' ? -1 : 1, wallZ === 'north' ? -1 : 1];
    if (layer.skip.has(packCellKey(ux, uz))) continue;
    for (const box of partBoxes(profile.corners, [0, layer.top - layer.datum, 0])) {
      const [u0, y0, v0, u1, y1, v1] = box.at;
      const [lo, hi] = [layer.datum + y0, layer.datum + y1];
      let whole = true;
      for (let y = Math.floor(lo / U); y * U < hi; y += 1) {
        whole &&= layer.grid.backs(ux + dx, y, uz) && layer.grid.backs(ux, y, uz + dz);
      }
      if (!whole) continue;
      const [x0, x1] = wallX === 'west' ? [ux * U + u0, ux * U + u1] : mirrored(ux, u0, u1);
      const [z0, z1] = wallZ === 'north' ? [uz * U + v0, uz * U + v1] : mirrored(uz, v0, v1);
      out.push(
        paintBox(box, [x0, lo, z0, x1, hi, z1], layer.paint, {
          id: `${tag}_${key}_${box.key}`,
          tag: `${tag}_${profile.name}`,
          fixture: 'trim',
        }),
      );
    }
  }
  return out;
};

/** Offsets measured back from the far face of a corner cell. */
const mirrored = (cell: number, a: number, b: number): readonly [number, number] => {
  const face = (cell + 1) * SUBVOXEL_UNITS_PER_BLOCK;
  return [face - b, face - a];
};
