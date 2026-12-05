import type { CardinalFacing } from '../../../project/structure/contract';
import type { StructureOpeningMeta, StructureRoomMeta } from '../contract';
import { CARDINALS, OPPOSITE } from '../gridQuery';
import { isInteriorRoomAirCell } from '../interior/shell';
import { emitRuns } from '../mesh/greedyMask';
import { OUTWARD, isTimberRoom } from '../mesh/subvoxelTrim';
import { packVoxelKey } from '../tiles/voxelKey';
import {
  DIR_BIT,
  emitOutwardBox,
  trimAir,
  trimSolid,
  trimVox,
  type TrimCtx,
  type V3,
} from './trimEaves';
import { resolveRoomTrimProfile, type TrimProfile } from './trimProfile';

const isOpeningCell = (
  openings: readonly StructureOpeningMeta[],
  x: number,
  y: number,
  z: number,
): boolean =>
  openings.some(
    (op) =>
      x >= op.from[0] &&
      x <= op.to[0] &&
      y >= op.from[1] &&
      y <= op.to[1] &&
      z >= op.from[2] &&
      z <= op.to[2],
  );

const isExposedWall = (
  t: TrimCtx,
  x: number,
  y: number,
  z: number,
  ox: number,
  oz: number,
): boolean =>
  trimSolid(t, x, y, z) &&
  trimAir(t, x + ox, y, z + oz) &&
  trimVox(t, x + ox, y, z + oz) <= 0 &&
  !isInteriorRoomAirCell(t.ctx.grid.rooms, x + ox, y, z + oz) &&
  !isOpeningCell(t.ctx.grid.openings, x, y, z);

const emitCornerQuoinPair = (
  t: TrimCtx,
  cx: number,
  y: number,
  cz: number,
  dir: CardinalFacing,
  isFirstEdge: boolean,
  longRun: boolean,
  tileId: string,
): number => {
  const [ox, oz] = OUTWARD[dir];
  if (!isExposedWall(t, cx, y, cz, ox, oz)) return 0;
  const backSkip = DIR_BIT[OPPOSITE[dir]];
  const longW = longRun ? 10.5 : 6.0;
  const [u0, u1] = isFirstEdge ? [0, longW] : [16 - longW, 16];
  const smp: V3 = [cx + ox, y, cz + oz];
  return (
    emitOutwardBox(t, [cx, y, cz], dir, [0, 1.5, u0, u1, 0.5, 7.5, tileId, backSkip], smp) +
    emitOutwardBox(
      t,
      [cx, y, cz],
      dir,
      [
        0,
        1.5,
        isFirstEdge ? 0 : 16 - (longRun ? 6.0 : 10.5),
        isFirstEdge ? (longRun ? 6.0 : 10.5) : 16,
        8.5,
        15.5,
        tileId,
        backSkip,
      ],
      smp,
    )
  );
};

const emitRoomQuoinCorner = (
  t: TrimCtx,
  r: StructureRoomMeta,
  cx: number,
  cz: number,
  xDir: CardinalFacing,
  zDir: CardinalFacing,
  tileId: string,
): number => {
  const yStart = r.from[1] + 1;
  const yEnd = Math.min(r.to[1] - 1, t.ctx.maxY - 1);
  let count = 0;
  for (let y = yStart; y <= yEnd; y += 1) {
    const longZ = (y - yStart) % 2 === 0;
    count += emitCornerQuoinPair(t, cx, y, cz, zDir, cx === r.from[0], longZ, tileId);
    count += emitCornerQuoinPair(t, cx, y, cz, xDir, cz === r.from[2], !longZ, tileId);
  }
  return count;
};

/** Emit alternating stepped stone corner quoins on masonry/non-pilastered enclosed rooms. */
export const emitCornerQuoins = (t: TrimCtx): number => {
  let count = 0;
  const seen = new Set<number>();
  for (const r of t.ctx.grid.rooms) {
    if (!r.enclosed || r.shape === 'octagon') continue;
    const prof = resolveRoomTrimProfile(t.ctx.grid, r.name, t.profile);
    if (prof.slots.frame.alwaysCornerPilasters || isTimberRoom(t.ctx.grid, t.ctx.descriptors, r)) {
      continue;
    }
    const tileId = prof.slots.opening.keystoneTile;
    const corners: readonly [number, number, CardinalFacing, CardinalFacing][] = [
      [r.from[0], r.from[2], 'west', 'north'],
      [r.to[0], r.from[2], 'east', 'north'],
      [r.from[0], r.to[2], 'west', 'south'],
      [r.to[0], r.to[2], 'east', 'south'],
    ];
    for (const [cx, cz, xDir, zDir] of corners) {
      const key = packVoxelKey(cx, r.from[1], cz);
      if (seen.has(key)) continue;
      seen.add(key);
      count += emitRoomQuoinCorner(t, r, cx, cz, xDir, zDir, tileId);
    }
  }
  return count;
};

const emitStudRun = (
  t: TrimCtx,
  ax: boolean,
  u: number,
  fixed: number,
  dir: CardinalFacing,
  yStart: number,
  yEnd: number,
  prof: TrimProfile,
): number => {
  const [ox, oz] = OUTWARD[dir];
  const at = (y: number): V3 => [ax ? u : fixed, y, ax ? fixed : u];
  const f = prof.slots.frame;
  const backSkip = DIR_BIT[OPPOSITE[dir]];
  return emitRuns(
    yStart,
    yEnd + 1,
    (y) => isExposedWall(t, at(y)[0], y, at(y)[2], ox, oz),
    (y0, y1) => {
      if (y1 - y0 < 1) return 0;
      const pos = at(y0);
      const smp: V3 = [pos[0] + ox, Math.floor((y0 + y1) / 2), pos[2] + oz];
      const h16 = (y1 - y0 + 1) * 16;
      const d = Math.max(1.2, f.pilasterDepth - 0.35);
      return emitOutwardBox(t, pos, dir, [0, d, 6.2, 9.8, 0, h16, f.primaryTile, backSkip], smp);
    },
  );
};

const emitWallSillRail = (
  t: TrimCtx,
  ax: boolean,
  fixed: number,
  uMin: number,
  uMax: number,
  yRail: number,
  dir: CardinalFacing,
  prof: TrimProfile,
): number => {
  if (yRail <= 0 || yRail >= t.ctx.maxY) return 0;
  const [ox, oz] = OUTWARD[dir];
  const at = (u: number): V3 => [ax ? u : fixed, yRail, ax ? fixed : u];
  const f = prof.slots.frame;
  const backSkip = DIR_BIT[OPPOSITE[dir]];
  return emitRuns(
    uMin + 1,
    uMax,
    (u) => isExposedWall(t, at(u)[0], yRail, at(u)[2], ox, oz),
    (u0, u1) => {
      if (u1 - u0 < 1) return 0;
      const span = (u1 - u0 + 1) * 16;
      const pos = at(u0);
      const mid = at(Math.floor((u0 + u1) / 2));
      return emitOutwardBox(
        t,
        pos,
        dir,
        [0, 1.3, 0, span, 13.0, 16.0, f.beltTile, backSkip],
        [mid[0] + ox, yRail, mid[2] + oz],
      );
    },
  );
};

export const roomWallSpan = (
  r: StructureRoomMeta,
  dir: CardinalFacing,
): {
  readonly ax: boolean;
  readonly fixed: number;
  readonly uMin: number;
  readonly uMax: number;
} => {
  const ax = dir === 'north' || dir === 'south';
  const fixedMap: Record<CardinalFacing, number> = {
    north: r.from[2],
    south: r.to[2],
    west: r.from[0],
    east: r.to[0],
  };
  return {
    ax,
    fixed: fixedMap[dir],
    uMin: ax ? r.from[0] : r.from[2],
    uMax: ax ? r.to[0] : r.to[2],
  };
};

const emitRoomWallBayFraming = (
  t: TrimCtx,
  r: StructureRoomMeta,
  dir: CardinalFacing,
  prof: TrimProfile,
): number => {
  const { ax, fixed, uMin, uMax } = roomWallSpan(r, dir);
  const yStart = r.from[1] + 1;
  const yEnd = Math.min(r.to[1] - 1, t.ctx.maxY - 1);
  if (uMax - uMin < 4 || yEnd <= yStart) return 0;
  let count = emitWallSillRail(t, ax, fixed, uMin, uMax, yStart, dir, prof);
  for (let u = uMin + 3; u <= uMax - 3; u += 3) {
    count += emitStudRun(t, ax, u, fixed, dir, yStart, yEnd, prof);
  }
  return count;
};

const emitTieBeamSpan = (
  t: TrimCtx,
  ax: boolean,
  fixed: number,
  gy: number,
  u0: number,
  u1: number,
  dir: CardinalFacing,
  prof: TrimProfile,
): number => {
  if (u1 - u0 < 2) return 0;
  const [ox, oz] = OUTWARD[dir];
  const uMid = Math.floor((u0 + u1) / 2);
  const pos: V3 = [ax ? u0 : fixed, gy, ax ? fixed : u0];
  const smp: V3 = [(ax ? uMid : fixed) + ox, gy, (ax ? fixed : uMid) + oz];
  const span = (u1 - u0 + 1) * 16;
  const backSkip = DIR_BIT[OPPOSITE[dir]] | DIR_BIT.down;
  return emitOutwardBox(
    t,
    pos,
    dir,
    [0, 1.5, 0, span, 0, 3.2, prof.slots.frame.beltTile, backSkip],
    smp,
  );
};

const emitGableTieBeam = (
  t: TrimCtx,
  r: StructureRoomMeta,
  dir: CardinalFacing,
  prof: TrimProfile,
): number => {
  const gy = r.to[1] + 1;
  if (gy <= 0 || gy >= t.ctx.maxY) return 0;
  const { ax, fixed, uMin, uMax } = roomWallSpan(r, dir);
  const [ox, oz] = OUTWARD[dir];
  return emitRuns(
    uMin,
    uMax + 1,
    (u) => isExposedWall(t, ax ? u : fixed, gy, ax ? fixed : u, ox, oz),
    (u0, u1) => emitTieBeamSpan(t, ax, fixed, gy, u0, u1, dir, prof),
  );
};

/** Emit recessed half-timbered bay studs, wainscot sill rails, and gable collar beams. */
export const emitTimberBayFraming = (t: TrimCtx): number => {
  let count = 0;
  for (const r of t.ctx.grid.rooms) {
    if (!r.enclosed || r.shape === 'octagon') continue;
    const prof = resolveRoomTrimProfile(t.ctx.grid, r.name, t.profile);
    if (prof.family !== 'medieval' && !isTimberRoom(t.ctx.grid, t.ctx.descriptors, r)) continue;
    for (const dir of CARDINALS) {
      count += emitRoomWallBayFraming(t, r, dir, prof);
      count += emitGableTieBeam(t, r, dir, prof);
    }
  }
  return count;
};
