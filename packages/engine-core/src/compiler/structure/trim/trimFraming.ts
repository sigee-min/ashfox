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

interface FaceOpeningSpan {
  readonly u0: number;
  readonly u1: number;
  readonly y0: number;
  readonly y1: number;
}

const collectFaceOpenings = (
  openings: readonly StructureOpeningMeta[],
  dir: CardinalFacing,
  ax: boolean,
  fixed: number,
  yStart: number,
  yEnd: number,
): readonly FaceOpeningSpan[] => {
  const out: FaceOpeningSpan[] = [];
  for (const op of openings) {
    if (op.wall !== dir) continue;
    if ((ax ? op.from[2] : op.from[0]) !== fixed) continue;
    if (op.from[1] > yEnd || op.to[1] < yStart) continue;
    out.push({
      u0: ax ? op.from[0] : op.from[2],
      u1: ax ? op.to[0] : op.to[2],
      y0: op.from[1],
      y1: op.to[1],
    });
  }
  return out;
};

const isFullHeightStudColumn = (
  t: TrimCtx,
  ax: boolean,
  u: number,
  fixed: number,
  dir: CardinalFacing,
  yStart: number,
  yEnd: number,
): boolean => {
  const [ox, oz] = OUTWARD[dir];
  const [x, z] = [ax ? u : fixed, ax ? fixed : u];
  for (let y = yStart; y <= yEnd; y += 1) {
    if (!isExposedWall(t, x, y, z, ox, oz)) return false;
  }
  return true;
};

const subdivideBlankBays = (
  t: TrimCtx,
  ax: boolean,
  fixed: number,
  dir: CardinalFacing,
  uMin: number,
  uMax: number,
  yStart: number,
  yEnd: number,
  studs: Set<number>,
): void => {
  const isBlankClear = (u: number) =>
    !studs.has(u) && isFullHeightStudColumn(t, ax, u, fixed, dir, yStart, yEnd);
  emitRuns(uMin + 1, uMax, isBlankClear, (b0, b1) => {
    const blankLen = b1 - b0 + 1;
    if (blankLen < 4) return 0;
    const nStuds = Math.floor(blankLen / 3);
    for (let k = 0; k < nStuds; k += 1) {
      const su = Math.round(b0 - 1 + ((k + 1) * (blankLen + 1)) / (nStuds + 1));
      if (su >= b0 && su <= b1) studs.add(su);
    }
    return 0;
  });
};

const collectWallStudColumns = (
  t: TrimCtx,
  ax: boolean,
  fixed: number,
  dir: CardinalFacing,
  uMin: number,
  uMax: number,
  yStart: number,
  yEnd: number,
  faceOpenings: readonly FaceOpeningSpan[],
): ReadonlySet<number> => {
  const studs = new Set<number>();
  for (const op of faceOpenings) {
    for (const cand of [op.u0 - 1, op.u1 + 1]) {
      if (
        cand > uMin &&
        cand < uMax &&
        isFullHeightStudColumn(t, ax, cand, fixed, dir, yStart, yEnd)
      ) {
        studs.add(cand);
      }
    }
  }
  subdivideBlankBays(t, ax, fixed, dir, uMin, uMax, yStart, yEnd, studs);
  return studs;
};

const emitFullHeightStud = (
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
  const pos: V3 = [ax ? u : fixed, yStart, ax ? fixed : u];
  const smp: V3 = [pos[0] + ox, Math.floor((yStart + yEnd) / 2), pos[2] + oz];
  const f = prof.slots.frame;
  const h16 = (yEnd - yStart + 1) * 16;
  const d = Math.max(1.2, f.pilasterDepth - 0.25);
  const skip = DIR_BIT[OPPOSITE[dir]] | DIR_BIT.up | DIR_BIT.down;
  return emitOutwardBox(t, pos, dir, [0, d, 6.2, 9.8, 0, h16, f.primaryTile, skip], smp);
};

const hasCornerPilasterAt = (
  t: TrimCtx,
  r: StructureRoomMeta,
  dir: CardinalFacing,
  uCorner: number,
  uMin: number,
  ax: boolean,
  fixed: number,
  y: number,
  prof: TrimProfile,
): boolean => {
  if (!prof.slots.frame.alwaysCornerPilasters && !isTimberRoom(t.ctx.grid, t.ctx.descriptors, r)) {
    return false;
  }
  const [ox, oz] = OUTWARD[dir];
  const [cx, cz] = [ax ? uCorner : fixed, ax ? fixed : uCorner];
  const step = uCorner === uMin ? -1 : 1;
  const [px, pz] = [ax ? step : 0, ax ? 0 : step];
  return (
    trimSolid(t, cx, y, cz) && trimAir(t, cx + ox, y, cz + oz) && trimAir(t, cx + px, y, cz + pz)
  );
};

const isRailCellAt = (
  t: TrimCtx,
  ax: boolean,
  fixed: number,
  u: number,
  yRail: number,
  ox: number,
  oz: number,
  faceOpenings: readonly FaceOpeningSpan[],
): boolean => {
  const [x, z] = [ax ? u : fixed, ax ? fixed : u];
  if (!isExposedWall(t, x, yRail, z, ox, oz)) return false;
  return !faceOpenings.some((op) => u >= op.u0 && u <= op.u1 && yRail >= op.y0 && yRail <= op.y1);
};

const emitRailRunBox = (
  t: TrimCtx,
  r: StructureRoomMeta,
  ax: boolean,
  fixed: number,
  uMin: number,
  uMax: number,
  yRail: number,
  yLo16: number,
  yHi16: number,
  dir: CardinalFacing,
  prof: TrimProfile,
  studs: ReadonlySet<number>,
  u0: number,
  u1: number,
): number => {
  if (u0 === u1 && !studs.has(u0) && u0 !== uMin && u0 !== uMax) return 0;
  const startOff =
    u0 === uMin && hasCornerPilasterAt(t, r, dir, uMin, uMin, ax, fixed, yRail, prof) ? 5 : 0;
  const endOff =
    u1 === uMax && hasCornerPilasterAt(t, r, dir, uMax, uMin, ax, fixed, yRail, prof) ? 11 : 16;
  const span = (u1 - u0) * 16 + endOff - startOff;
  if (span <= 1) return 0;
  const [ox, oz] = OUTWARD[dir];
  const uMid = Math.floor((u0 + u1) / 2);
  const pos: V3 = [ax ? u0 : fixed, yRail, ax ? fixed : u0];
  const smp: V3 = [(ax ? uMid : fixed) + ox, yRail, (ax ? fixed : uMid) + oz];
  const spec = [
    0,
    1.3,
    startOff,
    startOff + span,
    yLo16,
    yHi16,
    prof.slots.frame.beltTile,
    DIR_BIT[OPPOSITE[dir]],
  ] as const;
  return emitOutwardBox(t, pos, dir, spec, smp);
};

const emitWallHorizontalRail = (
  t: TrimCtx,
  r: StructureRoomMeta,
  ax: boolean,
  fixed: number,
  uMin: number,
  uMax: number,
  yRail: number,
  yLo16: number,
  yHi16: number,
  dir: CardinalFacing,
  prof: TrimProfile,
  faceOpenings: readonly FaceOpeningSpan[],
  studs: ReadonlySet<number>,
): number => {
  if (yRail <= 0 || yRail >= t.ctx.maxY) return 0;
  const [ox, oz] = OUTWARD[dir];
  return emitRuns(
    uMin,
    uMax + 1,
    (u) => isRailCellAt(t, ax, fixed, u, yRail, ox, oz, faceOpenings),
    (u0, u1) =>
      emitRailRunBox(t, r, ax, fixed, uMin, uMax, yRail, yLo16, yHi16, dir, prof, studs, u0, u1),
  );
};

const roomWallSpan = (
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
  if (uMax - uMin < 3 || yEnd <= yStart) return 0;
  const faceOpenings = collectFaceOpenings(t.ctx.grid.openings, dir, ax, fixed, yStart, yEnd);
  const studs = collectWallStudColumns(t, ax, fixed, dir, uMin, uMax, yStart, yEnd, faceOpenings);
  let count = emitWallHorizontalRail(
    t,
    r,
    ax,
    fixed,
    uMin,
    uMax,
    yStart,
    13.0,
    16.0,
    dir,
    prof,
    faceOpenings,
    studs,
  );
  if (yEnd > yStart) {
    count += emitWallHorizontalRail(
      t,
      r,
      ax,
      fixed,
      uMin,
      uMax,
      yEnd,
      12.8,
      16.0,
      dir,
      prof,
      faceOpenings,
      studs,
    );
  }
  for (const u of studs) {
    count += emitFullHeightStud(t, ax, u, fixed, dir, yStart, yEnd, prof);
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
