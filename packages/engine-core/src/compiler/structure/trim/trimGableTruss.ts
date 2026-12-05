import type { CardinalFacing } from '../../../project/structure/contract';
import { OPPOSITE } from '../gridQuery';
import { isInteriorRoomAirCell } from '../interior/shell';
import { OUTWARD } from '../mesh/subvoxelTrim';
import { DIR_BIT, emitOutwardBox, trimSolid, trimVox, type TrimCtx, type V3 } from './trimEaves';
import type { TrimProfile } from './trimProfile';

export interface GableRow {
  readonly y: number;
  readonly u0: number;
  readonly u1: number;
}

export interface GableTriangle {
  readonly dir: CardinalFacing;
  readonly v: number;
  readonly ax: boolean;
  readonly yBase: number;
  readonly yApex: number;
  readonly uBase0: number;
  readonly uBase1: number;
  readonly rows: readonly GableRow[];
  readonly masonryWall: boolean;
}

export const hasClearGableFace = (
  t: TrimCtx,
  x: number,
  y: number,
  z: number,
  ox: number,
  oz: number,
): boolean =>
  trimSolid(t, x, y, z) &&
  trimVox(t, x + ox, y, z + oz) <= 0 &&
  !isInteriorRoomAirCell(t.ctx.grid.rooms, x + ox, y, z + oz);

const isWallFramingCell = (t: TrimCtx, x: number, y: number, z: number): boolean => {
  const v = trimVox(t, x, y, z);
  return v > 0 && Boolean(t.ctx.descriptors[v]?.framing);
};

const resolveGableTrussTiles = (
  prof: TrimProfile,
  masonryWall: boolean,
): { readonly beamTile: string; readonly postTile: string; readonly collarTile: string } => {
  if (prof.family !== 'medieval') {
    return {
      beamTile: prof.slots.frame.beltTile,
      postTile: prof.slots.frame.primaryTile,
      collarTile: prof.slots.opening.headerTile,
    };
  }
  if (masonryWall) {
    const stone = prof.slots.opening.keystoneTile;
    return { beamTile: stone, postTile: stone, collarTile: prof.archTile };
  }
  return {
    beamTile: prof.slots.frame.beltTile,
    postTile: prof.slots.frame.primaryTile,
    collarTile: prof.slots.crown.eaveTile,
  };
};

const emitTrussBox = (
  t: TrimCtx,
  ax: boolean,
  fixed: number,
  u: number,
  y: number,
  dir: CardinalFacing,
  d1: number,
  u0: number,
  u1: number,
  y0: number,
  y1: number,
  tile: string,
): number => {
  const [ox, oz] = OUTWARD[dir];
  const pos: V3 = [ax ? u : fixed, y, ax ? fixed : u];
  const smp: V3 = [pos[0] + ox, y, pos[2] + oz];
  if (!hasClearGableFace(t, pos[0], y, pos[2], ox, oz)) return 0;
  return emitOutwardBox(t, pos, dir, [0, d1, u0, u1, y0, y1, tile, DIR_BIT[OPPOSITE[dir]]], smp);
};

const emitRowBeam = (
  t: TrimCtx,
  g: GableTriangle,
  row: GableRow,
  y0: number,
  y1: number,
  tile: string,
  skipIfFraming: boolean,
): number => {
  let count = 0;
  for (let u = row.u0; u <= row.u1; u += 1) {
    const x = g.ax ? u : g.v;
    const z = g.ax ? g.v : u;
    if (skipIfFraming && isWallFramingCell(t, x, row.y, z)) continue;
    count += emitTrussBox(t, g.ax, g.v, u, row.y, g.dir, 1.45, 0, 16, y0, y1, tile);
  }
  return count;
};

const emitRowKingPost = (
  t: TrimCtx,
  g: GableTriangle,
  row: GableRow,
  uMid: number,
  even: boolean,
  postTile: string,
): number => {
  let count = 0;
  if (even) {
    if (uMid >= row.u0 && uMid <= row.u1) {
      count += emitTrussBox(t, g.ax, g.v, uMid, row.y, g.dir, 1.55, 13.6, 16, 0, 16, postTile);
    }
    if (uMid + 1 >= row.u0 && uMid + 1 <= row.u1) {
      count += emitTrussBox(t, g.ax, g.v, uMid + 1, row.y, g.dir, 1.55, 0, 2.4, 0, 16, postTile);
    }
    return count;
  }
  if (uMid >= row.u0 && uMid <= row.u1) {
    count += emitTrussBox(t, g.ax, g.v, uMid, row.y, g.dir, 1.55, 6.2, 9.8, 0, 16, postTile);
  }
  return count;
};

const isSkipCell = (
  skip: { readonly u: number; readonly y: number } | null | undefined,
  u: number,
  y: number,
): boolean => skip !== null && skip !== undefined && skip.y === y && skip.u === u;

const emitRowQueenPosts = (
  t: TrimCtx,
  g: GableTriangle,
  row: GableRow,
  postTile: string,
  skipCell: { readonly u: number; readonly y: number } | null | undefined,
): number => {
  const [qL, qR] = [g.uBase0 + 1, g.uBase1 - 1];
  let count = 0;
  for (const q of qR !== qL ? [qL, qR] : [qL]) {
    if (q < row.u0 || q > row.u1 || isSkipCell(skipCell, q, row.y)) continue;
    count += emitTrussBox(t, g.ax, g.v, q, row.y, g.dir, 1.3, 6.5, 9.5, 0, 16, postTile);
  }
  return count;
};

const emitKingAndQueenPosts = (
  t: TrimCtx,
  g: GableTriangle,
  postTile: string,
  skipCell?: { readonly u: number; readonly y: number } | null,
): number => {
  const span = g.uBase1 - g.uBase0 + 1;
  const uMid = Math.floor((g.uBase0 + g.uBase1) / 2);
  const even = span % 2 === 0;
  const queenYMax = g.yBase + Math.floor((g.yApex - g.yBase) * 0.55);
  let count = 0;
  for (const row of g.rows) {
    const skipMid =
      isSkipCell(skipCell, uMid, row.y) || (even && isSkipCell(skipCell, uMid + 1, row.y));
    if (!skipMid) count += emitRowKingPost(t, g, row, uMid, even, postTile);
    if (span >= 7 && row.y <= queenYMax) {
      count += emitRowQueenPosts(t, g, row, postTile, skipCell);
    }
  }
  return count;
};

const emitDiagonalBraceCell = (
  t: TrimCtx,
  g: GableTriangle,
  u: number,
  y: number,
  upRight: boolean,
  tile: string,
): number => {
  const [ox, oz] = OUTWARD[g.dir];
  const pos: V3 = [g.ax ? u : g.v, y, g.ax ? g.v : u];
  if (!hasClearGableFace(t, pos[0], y, pos[2], ox, oz)) return 0;
  const backSkip = DIR_BIT[OPPOSITE[g.dir]];
  const smp: V3 = [pos[0] + ox, y, pos[2] + oz];
  const steps = [0, 3.6, 7.6, 11.5] as const;
  let count = 0;
  for (let i = 0; i < steps.length; i += 1) {
    const y0 = steps[i]!;
    const y1 = i === steps.length - 1 ? 16 : y0 + 4.6;
    const u0 = upRight ? y0 : 16 - y1;
    const u1 = upRight ? y1 : 16 - y0;
    count += emitOutwardBox(t, pos, g.dir, [0, 1.25, u0, u1, y0, y1, tile, backSkip], smp);
  }
  return count;
};

const emitDiagonalStruts = (t: TrimCtx, g: GableTriangle, postTile: string): number => {
  const span = g.uBase1 - g.uBase0 + 1;
  if (span < 5 || g.rows.length < 2) return 0;
  const uCenter = (g.uBase0 + g.uBase1) * 0.5;
  const collarIdx = Math.max(1, Math.floor(g.rows.length * 0.55));
  let count = 0;
  for (let idx = 0; idx < collarIdx; idx += 1) {
    const row = g.rows[idx]!;
    const leftU = row.u0 + (row.u1 - row.u0 >= 4 ? 1 : 0);
    const rightU = row.u1 - (row.u1 - row.u0 >= 4 ? 1 : 0);
    if (leftU < uCenter - 0.5) count += emitDiagonalBraceCell(t, g, leftU, row.y, true, postTile);
    if (rightU > uCenter + 0.5)
      count += emitDiagonalBraceCell(t, g, rightU, row.y, false, postTile);
  }
  return count;
};

const emitApexBargeboardCollar = (
  t: TrimCtx,
  g: GableTriangle,
  postTile: string,
  collarTile: string,
): number => {
  const apex = g.rows[g.rows.length - 1]!;
  let count = 0;
  for (let u = apex.u0; u <= apex.u1; u += 1) {
    count += emitTrussBox(t, g.ax, g.v, u, apex.y, g.dir, 1.75, 1.2, 14.8, 10.5, 14.8, collarTile);
    if (u === Math.floor((apex.u0 + apex.u1) / 2)) {
      count += emitTrussBox(t, g.ax, g.v, u, apex.y, g.dir, 1.85, 6.2, 9.8, 1.5, 15.5, postTile);
    }
  }
  return count;
};

/** Emit king-post, collar-tie, queen-posts, diagonal V-struts, and apex collar across a gable triangle. */
export const emitGableTrussFraming = (
  t: TrimCtx,
  g: GableTriangle,
  prof: TrimProfile,
  skipCell?: { readonly u: number; readonly y: number } | null,
): number => {
  const { beamTile, postTile, collarTile } = resolveGableTrussTiles(prof, g.masonryWall);
  const baseRow = g.rows[0]!;
  let count = emitRowBeam(t, g, baseRow, 0, 3.2, beamTile, true);
  if (g.rows.length >= 3) {
    const collarIdx = Math.max(1, Math.floor(g.rows.length * 0.55));
    const collarRow = g.rows[collarIdx]!;
    if (!skipCell || collarRow.y !== skipCell.y) {
      count += emitRowBeam(t, g, collarRow, 12.2, 15.4, beamTile, false);
    }
  }
  count += emitKingAndQueenPosts(t, g, postTile, skipCell);
  count += emitDiagonalStruts(t, g, postTile);
  count += emitApexBargeboardCollar(t, g, postTile, collarTile);
  return count;
};
