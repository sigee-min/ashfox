import { emitRuns } from '../mesh/batch';
import { isExposedWall } from './plinthAccents';
import { openingsAt, OPPOSITE, CARDINALS, OUTWARD } from '../spatial';
import { type V3, resolveRoomTrimProfile, type TrimCtx } from './context';
import type { CardinalFacing } from '../../../project/structure/contract';
import type { StructureRoomMeta } from '../contract';
import { isTimberRoom } from '../mesh/subvoxel';
import { DIR_BIT, emitOutwardBox, trimAir, trimSolid } from './emit';
import type { TrimProfile } from './profile';

interface WallFrame {
  readonly t: TrimCtx;
  readonly r: StructureRoomMeta;
  readonly dir: CardinalFacing;
  readonly prof: TrimProfile;
  readonly ax: boolean;
  readonly fixed: number;
  readonly uMin: number;
  readonly uMax: number;
  readonly yStart: number;
  readonly yEnd: number;
}

const isFullHeightStudColumn = (w: WallFrame, u: number): boolean => {
  const [ox, oz] = OUTWARD[w.dir];
  const [x, z] = [w.ax ? u : w.fixed, w.ax ? w.fixed : u];
  for (let y = w.yStart; y <= w.yEnd; y += 1) {
    if (!isExposedWall(w.t, x, y, z, ox, oz)) return false;
  }
  return true;
};

const subdivideBlankBays = (w: WallFrame, studs: Set<number>): void => {
  const isBlankClear = (u: number) => !studs.has(u) && isFullHeightStudColumn(w, u);
  emitRuns(w.uMin + 1, w.uMax, isBlankClear, (b0, b1) => {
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

const collectAdjacentStuds = (w: WallFrame, studs: Set<number>, u: number) => {
  for (const op of openingsAt(
    w.t.ctx.grid.openings,
    w.ax ? u : w.fixed,
    w.ax ? w.fixed : u,
    w.yStart,
    w.yEnd,
  )) {
    if (op.wall !== w.dir) continue;
    const axis = w.ax ? 0 : 2;
    if (op.from[axis] === u) studs.add(u - 1);
    if (op.to[axis] === u) studs.add(u + 1);
  }
};

const collectWallStudColumns = (w: WallFrame): ReadonlySet<number> => {
  const studs = new Set<number>();
  for (let u = w.uMin; u <= w.uMax; u++) {
    collectAdjacentStuds(w, studs, u);
  }
  for (const u of studs) {
    if (u <= w.uMin || u >= w.uMax || !isFullHeightStudColumn(w, u)) studs.delete(u);
  }
  subdivideBlankBays(w, studs);
  return studs;
};

const emitFullHeightStud = (w: WallFrame, u: number): number => {
  const [ox, oz] = OUTWARD[w.dir];
  const pos: V3 = [w.ax ? u : w.fixed, w.yStart, w.ax ? w.fixed : u];
  const smp: V3 = [pos[0] + ox, Math.floor((w.yStart + w.yEnd) / 2), pos[2] + oz];
  const f = w.prof.slots.frame;
  const h16 = (w.yEnd - w.yStart + 1) * 16;
  const d = Math.max(1.2, f.pilasterDepth - 0.25);
  const skip = DIR_BIT[OPPOSITE[w.dir]] | DIR_BIT.up | DIR_BIT.down;
  return emitOutwardBox(w.t, pos, w.dir, [0, d, 6.2, 9.8, 0, h16, f.primaryTile, skip], smp);
};

const hasCornerPilasterAt = (w: WallFrame, uCorner: number, y: number): boolean => {
  if (
    !w.prof.slots.frame.alwaysCornerPilasters &&
    !isTimberRoom(w.t.ctx.grid, w.t.ctx.descriptors, w.r)
  ) {
    return false;
  }
  const [ox, oz] = OUTWARD[w.dir];
  const [cx, cz] = [w.ax ? uCorner : w.fixed, w.ax ? w.fixed : uCorner];
  const step = uCorner === w.uMin ? -1 : 1;
  const [px, pz] = [w.ax ? step : 0, w.ax ? 0 : step];
  return (
    trimSolid(w.t, cx, y, cz) &&
    trimAir(w.t, cx + ox, y, cz + oz) &&
    trimAir(w.t, cx + px, y, cz + pz)
  );
};

const emitRailRunBox = (
  w: WallFrame,
  yRail: number,
  yLo16: number,
  yHi16: number,
  studs: ReadonlySet<number>,
  u0: number,
  u1: number,
): number => {
  if (u0 === u1 && !studs.has(u0) && u0 !== w.uMin && u0 !== w.uMax) return 0;
  const startOff = u0 === w.uMin && hasCornerPilasterAt(w, w.uMin, yRail) ? 5 : 0;
  const endOff = u1 === w.uMax && hasCornerPilasterAt(w, w.uMax, yRail) ? 11 : 16;
  const span = (u1 - u0) * 16 + endOff - startOff;
  if (span <= 1) return 0;
  const [ox, oz] = OUTWARD[w.dir];
  const uMid = Math.floor((u0 + u1) / 2);
  const pos: V3 = [w.ax ? u0 : w.fixed, yRail, w.ax ? w.fixed : u0];
  const smp: V3 = [(w.ax ? uMid : w.fixed) + ox, yRail, (w.ax ? w.fixed : uMid) + oz];
  const spec = [
    0,
    1.3,
    startOff,
    startOff + span,
    yLo16,
    yHi16,
    w.prof.slots.frame.beltTile,
    DIR_BIT[OPPOSITE[w.dir]],
  ] as const;
  return emitOutwardBox(w.t, pos, w.dir, spec, smp);
};

const emitWallHorizontalRail = (
  w: WallFrame,
  yRail: number,
  yLo16: number,
  yHi16: number,
  studs: ReadonlySet<number>,
): number => {
  if (yRail <= 0 || yRail >= w.t.ctx.maxY) return 0;
  const [ox, oz] = OUTWARD[w.dir];
  return emitRuns(
    w.uMin,
    w.uMax + 1,
    (u) => isExposedWall(w.t, w.ax ? u : w.fixed, yRail, w.ax ? w.fixed : u, ox, oz),
    (u0, u1) => emitRailRunBox(w, yRail, yLo16, yHi16, studs, u0, u1),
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
  const span = roomWallSpan(r, dir);
  const yStart = r.from[1] + 1;
  const yEnd = Math.min(r.to[1] - 1, t.ctx.maxY - 1);
  if (span.uMax - span.uMin < 3 || yEnd <= yStart) return 0;
  const w: WallFrame = { t, r, dir, prof, ...span, yStart, yEnd };
  const studs = collectWallStudColumns(w);
  let count = emitWallHorizontalRail(w, yStart, 13.0, 16.0, studs);
  if (yEnd > yStart) {
    count += emitWallHorizontalRail(w, yEnd, 12.8, 16.0, studs);
  }
  for (const u of studs) {
    count += emitFullHeightStud(w, u);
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
    if (!prof.timberFrame && !isTimberRoom(t.ctx.grid, t.ctx.descriptors, r)) continue;
    for (const dir of CARDINALS) {
      count += emitRoomWallBayFraming(t, r, dir, prof);
      count += emitGableTieBeam(t, r, dir, prof);
    }
  }
  return count;
};
