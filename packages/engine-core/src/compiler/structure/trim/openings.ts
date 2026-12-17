import { type CardinalFacing } from '../../../project/structure/contract';
import type { StructureOpeningMeta, StructureRoomMeta } from '../contract';
import { isInteriorRoomAirCell } from '../interior/volume';
import { emitRuns } from '../mesh/lighting';
import { isTimberRoom, openingSpan, windowMullionSpecs } from '../mesh/subvoxel';
import { CARDINALS, OPPOSITE, OUTWARD, nativeVoxelAt, openingsAt } from '../spatial';
import {
  bracketArmInterval,
  headerSection,
  resolveHeaderAccent,
  type TrimProfile,
} from './profile';
import {
  DIR_BIT,
  isExposedWall,
  emitOutwardBox,
  emitTrimBox,
  emitTrimStrip,
  resolveRoomTrimProfile,
  trimAir,
  trimSolid,
  trimVox,
  type TrimCtx,
  type V3,
} from './base';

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

const collectAdjacentStuds = (
  studs: Set<number>,
  t: TrimCtx,
  ax: boolean,
  fixed: number,
  dir: CardinalFacing,
  yStart: number,
  yEnd: number,
  u: number,
) => {
  for (const op of openingsAt(t.ctx.grid.openings, ax ? u : fixed, ax ? fixed : u, yStart, yEnd)) {
    if (op.wall !== dir) continue;
    const axis = ax ? 0 : 2;
    if (op.from[axis] === u) studs.add(u - 1);
    if (op.to[axis] === u) studs.add(u + 1);
  }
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
): ReadonlySet<number> => {
  const studs = new Set<number>();
  for (let u = uMin; u <= uMax; u++) {
    collectAdjacentStuds(studs, t, ax, fixed, dir, yStart, yEnd, u);
  }
  for (const u of studs) {
    if (u <= uMin || u >= uMax || !isFullHeightStudColumn(t, ax, u, fixed, dir, yStart, yEnd))
      studs.delete(u);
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
  studs: ReadonlySet<number>,
): number => {
  if (yRail <= 0 || yRail >= t.ctx.maxY) return 0;
  const [ox, oz] = OUTWARD[dir];
  return emitRuns(
    uMin,
    uMax + 1,
    (u) => isExposedWall(t, ax ? u : fixed, yRail, ax ? fixed : u, ox, oz),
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
  const studs = collectWallStudColumns(t, ax, fixed, dir, uMin, uMax, yStart, yEnd);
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
    if (!prof.timberFrame && !isTimberRoom(t.ctx.grid, t.ctx.descriptors, r)) continue;
    for (const dir of CARDINALS) {
      count += emitRoomWallBayFraming(t, r, dir, prof);
      count += emitGableTieBeam(t, r, dir, prof);
    }
  }
  return count;
};

const emitOpeningJambs = (
  t: TrimCtx,
  op: StructureOpeningMeta,
  tileId: string,
  depth: number,
): number => {
  const { tx, tz } = openingSpan(op);
  const [ox, oz] = OUTWARD[op.wall];
  const yMax = Math.min(op.to[1], t.ctx.maxY - 1);
  const jamb = (x: number, z: number, u0: number, u1: number) =>
    emitRuns(
      op.from[1],
      yMax + 1,
      (y) => trimSolid(t, x, y, z) && trimVox(t, x + ox, y, z + oz) <= 0,
      (y0, y1) => {
        const cap =
          (y0 === 0 || trimSolid(t, x, y0 - 1, z) ? DIR_BIT.down : 0) |
          (y1 + 1 >= t.ctx.maxY || trimSolid(t, x, y1 + 1, z) ? DIR_BIT.up : 0);
        return emitTrimStrip(t, [x, y0, z], op.wall, [
          depth,
          u0,
          u1,
          0,
          (y1 - y0 + 1) * 16,
          tileId,
          cap,
        ]);
      },
    );
  return jamb(op.from[0] - tx, op.from[2] - tz, 12, 16) + jamb(op.to[0] + tx, op.to[2] + tz, 0, 4);
};

const emitRecessHorizontal = (
  t: TrimCtx,
  op: StructureOpeningMeta,
  cx: number,
  y: number,
  cz: number,
  uStart: number,
  uEnd: number,
  prof: TrimProfile,
  smp: V3,
): number => {
  const o = prof.slots.opening;
  let count = 0;
  if (y === op.to[1] && y + 1 < t.ctx.maxY && trimSolid(t, cx, y + 1, cz)) {
    count += emitOutwardBox(
      t,
      [cx, y, cz],
      op.wall,
      [-o.recessDepth, 0, uStart, uEnd, 14.5, 16, o.jambTile, DIR_BIT.up],
      smp,
    );
  }
  if (y === op.from[1] && y - 1 >= 0 && trimSolid(t, cx, y - 1, cz)) {
    count += emitOutwardBox(
      t,
      [cx, y, cz],
      op.wall,
      [-o.recessDepth, 0, uStart, uEnd, 0, 1.5, o.sillTile, DIR_BIT.down],
      smp,
    );
  }
  return count;
};

const emitRecessCell = (
  t: TrimCtx,
  op: StructureOpeningMeta,
  cx: number,
  y: number,
  cz: number,
  u: number,
  len: number,
  tx: number,
  tz: number,
  prof: TrimProfile,
): number => {
  const [ox, oz] = OUTWARD[op.wall];
  const v = trimVox(t, cx, y, cz);
  const isPaneOrAir =
    v <= 0 || (nativeVoxelAt(t.ctx.grid, cx, y, cz) > 0 && t.ctx.descriptors[v]!.shape === 'pane');
  if (!isPaneOrAir || trimVox(t, cx + ox, y, cz + oz) > 0) return 0;
  const o = prof.slots.opening;
  const alongX = op.wall === 'north' || op.wall === 'south';
  const smp: V3 = [cx + ox, y, cz + oz];
  const hasLeft = u === 0 && trimSolid(t, cx - tx, y, cz - tz);
  const hasRight = u === len - 1 && trimSolid(t, cx + tx, y, cz + tz);
  let count = 0;
  if (hasLeft) {
    const skip = alongX ? DIR_BIT.west : DIR_BIT.north;
    count += emitOutwardBox(
      t,
      [cx, y, cz],
      op.wall,
      [-o.recessDepth, 0, 0, 1.5, 0, 16, o.jambTile, skip],
      smp,
    );
  }
  if (hasRight) {
    const skip = alongX ? DIR_BIT.east : DIR_BIT.south;
    count += emitOutwardBox(
      t,
      [cx, y, cz],
      op.wall,
      [-o.recessDepth, 0, 14.5, 16, 0, 16, o.jambTile, skip],
      smp,
    );
  }
  return (
    count +
    emitRecessHorizontal(t, op, cx, y, cz, hasLeft ? 1.5 : 0, hasRight ? 14.5 : 16, prof, smp)
  );
};

const emitOpeningRecess = (t: TrimCtx, op: StructureOpeningMeta, prof: TrimProfile): number => {
  const { tx, tz, len } = openingSpan(op);
  const yMax = Math.min(op.to[1], t.ctx.maxY - 1);
  let count = 0;
  for (let u = 0; u < len; u += 1) {
    const cx = op.from[0] + u * tx;
    const cz = op.from[2] + u * tz;
    for (let y = op.from[1]; y <= yMax; y += 1) {
      count += emitRecessCell(t, op, cx, y, cz, u, len, tx, tz, prof);
    }
  }
  return count;
};

const emitHeaderCrown = (
  t: TrimCtx,
  op: StructureOpeningMeta,
  pos: V3,
  rx0: number,
  rx1: number,
  prof: TrimProfile,
): number => {
  const o = prof.slots.opening;
  const backSkip = DIR_BIT[OPPOSITE[op.wall]];
  const { depth: d, split, cap: dTop, top, lower, upper } = headerSection(o);
  let count =
    emitOutwardBox(t, pos, op.wall, [0, d, rx0, rx1, 0, split, lower, backSkip | DIR_BIT.up]) +
    emitOutwardBox(t, pos, op.wall, [
      0,
      dTop,
      rx0,
      rx1,
      split,
      top,
      upper,
      backSkip | DIR_BIT.down,
    ]);
  // The courses touch only over the shallower depth. Emit just the exposed ledge.
  if (dTop > d) {
    count += emitOutwardBox(t, pos, op.wall, [d, dTop, rx0, rx1, split, top, upper, ~DIR_BIT.down]);
  } else if (d > dTop) {
    count += emitOutwardBox(t, pos, op.wall, [dTop, d, rx0, rx1, 0, split, lower, ~DIR_BIT.up]);
  }
  const accent = resolveHeaderAccent(prof);
  if (accent) {
    count += emitOutwardBox(t, pos, op.wall, [
      dTop,
      accent.depth,
      rx0,
      rx1,
      4.2,
      5.4,
      accent.tile,
      backSkip,
      accent.layer,
    ]);
  }
  return count;
};

const emitOpeningKeystone = (
  t: TrimCtx,
  op: StructureOpeningMeta,
  hy: number,
  prof: TrimProfile,
  start: number,
  end: number,
): number => {
  const o = prof.slots.opening;
  if (o.headerStyle !== 'keystone_arch') return 0;
  const { tx, tz, len } = openingSpan(op);
  const midU = Math.floor(len / 2);
  if (start > Math.floor((len - 1) / 2) || end < midU) return 0;
  const kx = op.from[0] + midU * tx;
  const kz = op.from[2] + midU * tz;
  const center = (len % 2) * 8;
  return emitOutwardBox(t, [kx, hy, kz], op.wall, [
    headerSection(o).cap,
    o.headerDepth + 1.4,
    center - 2,
    center + 2,
    0,
    6.8,
    o.keystoneTile,
    DIR_BIT[OPPOSITE[op.wall]],
  ]);
};

const emitOpeningHeader = (t: TrimCtx, op: StructureOpeningMeta, prof: TrimProfile): number => {
  const hy = op.to[1] + 1;
  if (hy >= t.ctx.maxY) return 0;
  const { tx, tz, len } = openingSpan(op);
  const [ox, oz] = OUTWARD[op.wall];
  const ok = (u: number) => {
    const cx = op.from[0] + u * tx;
    const cz = op.from[2] + u * tz;
    return trimSolid(t, cx, hy, cz) && trimVox(t, cx + ox, hy, cz + oz) <= 0;
  };
  return emitRuns(-1, len + 1, ok, (u0, u1) => {
    const pos: V3 = [op.from[0] + u0 * tx, hy, op.from[2] + u0 * tz];
    const [rx0, rx1] = [u0 === -1 ? 12 : 0, (u1 - u0) * 16 + (u1 === len ? 4 : 16)];
    return (
      emitHeaderCrown(t, op, pos, rx0, rx1, prof) + emitOpeningKeystone(t, op, hy, prof, u0, u1)
    );
  });
};

const emitWindowShutters = (t: TrimCtx, op: StructureOpeningMeta, prof: TrimProfile): number => {
  if (!prof.timberFrame) return 0;
  const { tx, tz, len } = openingSpan(op);
  const [ox, oz] = OUTWARD[op.wall];
  const yMax = Math.min(op.to[1], t.ctx.maxY - 1);
  const backSkip = DIR_BIT[OPPOSITE[op.wall]];
  const shutterTile = prof.slots.crown.eaveTile;
  const railTile = prof.slots.opening.jambTile;
  const side = (x: number, z: number, u0: number, u1: number) =>
    emitRuns(
      op.from[1],
      yMax + 1,
      (y) => trimSolid(t, x, y, z) && trimVox(t, x + ox, y, z + oz) <= 0,
      (y0, y1) => {
        const h16 = (y1 - y0 + 1) * 16;
        const pos: V3 = [x, y0, z];
        const smp: V3 = [x + ox, Math.floor((y0 + y1) / 2), z + oz];
        return (
          emitOutwardBox(
            t,
            pos,
            op.wall,
            [0, 1.3, u0, u1, 0.5, h16 - 0.5, shutterTile, backSkip],
            smp,
          ) +
          emitOutwardBox(
            t,
            pos,
            op.wall,
            [1.3, 1.9, u0 + 0.4, u1 - 0.4, 2.5, 4.0, railTile, backSkip],
            smp,
          ) +
          emitOutwardBox(
            t,
            pos,
            op.wall,
            [1.3, 1.9, u0 + 0.4, u1 - 0.4, h16 - 4.0, h16 - 2.5, railTile, backSkip],
            smp,
          )
        );
      },
    );
  return (
    side(op.from[0] - tx, op.from[2] - tz, 8.5, 14.5) +
    side(op.from[0] + len * tx, op.from[2] + len * tz, 1.5, 7.5)
  );
};

/** Emit recessed 3D depth reveals, jambs, stepped headers/keystones, drip sills, and window accents. */
export const emitWindowAndDoorTrims = (t: TrimCtx): number => {
  let count = 0;
  for (const op of t.ctx.grid.openings) {
    const prof = resolveRoomTrimProfile(t.ctx.grid, op.room, t.profile);
    const o = prof.slots.opening;
    const tile = op.kind === 'arch' || op.kind === 'arcade' ? o.archTile : o.jambTile;
    count += emitOpeningJambs(t, op, tile, o.jambDepth);
    if (op.kind !== 'door') count += emitOpeningRecess(t, op, prof);
    count += emitOpeningHeader(t, op, prof);
    if (op.kind === 'window' || op.kind === 'bay_window') {
      count += emitWindowExtras(t, op, prof);
      if (op.kind === 'window') count += emitWindowShutters(t, op, prof);
    }
  }
  return count;
};

const emitVerticalMullions = (
  t: TrimCtx,
  op: StructureOpeningMeta,
  tx: number,
  tz: number,
  len: number,
  vS: ReturnType<typeof windowMullionSpecs>[0],
): number => {
  const [y0, yMax] = [op.from[1], Math.min(op.to[1], t.ctx.maxY - 1)];
  let count = 0;
  for (let u = 0; u < len; u += 1) {
    const [cx, cz] = [op.from[0] + u * tx, op.from[2] + u * tz];
    count += emitRuns(
      y0,
      yMax + 1,
      (y) => {
        const v = nativeVoxelAt(t.ctx.grid, cx, y, cz);
        return v > 0 && t.ctx.descriptors[v]!.shape !== 'pane';
      },
      (ya, yb) =>
        emitTrimBox(
          t,
          [cx, ya, cz],
          [cx, ya, cz],
          { ...vS!, to: [vS!.to[0], (yb - ya + 1) * 16, vS!.to[2]] },
          DIR_BIT.up | DIR_BIT.down,
        ),
    );
  }
  return count;
};

const emitWindowMullions = (
  t: TrimCtx,
  op: StructureOpeningMeta,
  ax: boolean,
  tx: number,
  tz: number,
  len: number,
  mullionTile: string,
): number => {
  const [vS, hS] = windowMullionSpecs(ax, mullionTile);
  const [y0, yMax] = [op.from[1], Math.min(op.to[1], t.ctx.maxY - 1)];
  const endMask = ax ? DIR_BIT.east | DIR_BIT.west : DIR_BIT.north | DIR_BIT.south;
  let count = emitVerticalMullions(t, op, tx, tz, len, vS);
  for (let y = y0; y <= yMax; y += 1) {
    count += emitRuns(
      0,
      len,
      (u) => {
        const v = nativeVoxelAt(t.ctx.grid, op.from[0] + u * tx, y, op.from[2] + u * tz);
        return v > 0 && t.ctx.descriptors[v]!.shape !== 'pane';
      },
      (ua, ub) => {
        const s16 = (ub - ua + 1) * 16;
        const p: V3 = [op.from[0] + ua * tx, y, op.from[2] + ua * tz];
        return emitTrimBox(
          t,
          p,
          p,
          { ...hS!, to: [ax ? s16 : hS!.to[0], hS!.to[1], ax ? hS!.to[2] : s16] },
          endMask,
        );
      },
    );
  }
  return count;
};

const emitWindowFlowerBox = (
  t: TrimCtx,
  op: StructureOpeningMeta,
  sy: number,
  tx: number,
  tz: number,
  len: number,
  prof: TrimProfile,
): number => {
  const o = prof.slots.opening;
  const [ox, oz] = OUTWARD[op.wall];
  const backSkip = DIR_BIT[OPPOSITE[op.wall]];
  return emitRuns(
    0,
    len,
    (u) => {
      const [cx, cz] = [op.from[0] + u * tx, op.from[2] + u * tz];
      return (
        trimSolid(t, cx, sy, cz) &&
        trimVox(t, cx + ox, sy, cz + oz) <= 0 &&
        trimVox(t, cx + ox, sy + 1, cz + oz) <= 0
      );
    },
    (u0, u1) => {
      const boxTile = o.accentTile;
      if (!boxTile) {
        throw new Error(
          `Trim profile "${prof.arch}" uses flower_box window_accent without opening.accent_tile.`,
        );
      }
      const span = (u1 - u0 + 1) * 16;
      const pos: V3 = [op.from[0] + u0 * tx, sy, op.from[2] + u0 * tz];
      return (
        emitOutwardBox(t, pos, op.wall, [
          0,
          o.sillDepth + 3.5,
          1,
          span - 1,
          8,
          13,
          boxTile,
          backSkip,
        ]) +
        emitOutwardBox(t, pos, op.wall, [
          0,
          o.sillDepth + 2.5,
          2,
          span - 2,
          6.5,
          8,
          o.jambTile,
          backSkip | DIR_BIT.up,
        ])
      );
    },
  );
};

const emitUpperBriseLouver = (
  t: TrimCtx,
  op: StructureOpeningMeta,
  tx: number,
  tz: number,
  len: number,
  jambTile: string,
): number => {
  const topY = op.to[1];
  if (topY >= t.ctx.maxY || op.kind !== 'window') return 0;
  const [ox, oz] = OUTWARD[op.wall];
  return emitRuns(
    0,
    len,
    (u) => trimVox(t, op.from[0] + u * tx + ox, topY, op.from[2] + u * tz + oz) <= 0,
    (u0, u1) => {
      const [cx, cz] = [op.from[0] + u0 * tx, op.from[2] + u0 * tz];
      const upSkip = topY + 1 < t.ctx.maxY && trimSolid(t, cx, topY + 1, cz) ? DIR_BIT.up : 0;
      return emitOutwardBox(t, [cx, topY, cz], op.wall, [
        -1.5,
        3.6,
        0,
        (u1 - u0 + 1) * 16,
        14.2,
        16.0,
        jambTile,
        upSkip,
      ]);
    },
  );
};

const emitBriseSoleil = (
  t: TrimCtx,
  op: StructureOpeningMeta,
  sy: number,
  tx: number,
  tz: number,
  len: number,
  prof: TrimProfile,
): number => {
  const o = prof.slots.opening;
  const [ox, oz] = OUTWARD[op.wall];
  const backSkip = DIR_BIT[OPPOSITE[op.wall]];
  const lower = emitRuns(
    0,
    len,
    (u) => {
      const [cx, cz] = [op.from[0] + u * tx, op.from[2] + u * tz];
      return trimSolid(t, cx, sy, cz) && trimVox(t, cx + ox, sy, cz + oz) <= 0;
    },
    (u0, u1) =>
      emitOutwardBox(t, [op.from[0] + u0 * tx, sy, op.from[2] + u0 * tz], op.wall, [
        o.sillDepth,
        o.sillDepth + 0.9,
        0,
        (u1 - u0 + 1) * 16,
        13.5,
        15.0,
        o.jambTile,
        backSkip,
      ]),
  );
  return lower + emitUpperBriseLouver(t, op, tx, tz, len, o.jambTile);
};

const emitSillBrackets = (
  t: TrimCtx,
  op: StructureOpeningMeta,
  sy: number,
  tx: number,
  tz: number,
  len: number,
  prof: TrimProfile,
): number => {
  const o = prof.slots.opening;
  const [ox, oz] = OUTWARD[op.wall];
  const backSkip = DIR_BIT[OPPOSITE[op.wall]];
  const ends = len > 1 ? [0, len - 1] : [0];
  let count = 0;
  for (const u of ends) {
    const [cx, cz] = [op.from[0] + u * tx, op.from[2] + u * tz];
    if (!trimSolid(t, cx, sy, cz) || trimVox(t, cx + ox, sy, cz + oz) > 0) continue;
    const d = Math.max(1.0, o.sillDepth - 1.1);
    count += emitOutwardBox(t, [cx, sy, cz], op.wall, [
      0,
      d,
      u === 0 ? 1 : 12,
      u === 0 ? 4 : 15,
      7.5,
      10.5,
      o.keystoneTile,
      backSkip | DIR_BIT.up,
    ]);
  }
  return count;
};

const emitWindowAccentDetail = (
  t: TrimCtx,
  op: StructureOpeningMeta,
  sy: number,
  tx: number,
  tz: number,
  len: number,
  prof: TrimProfile,
): number => {
  const o = prof.slots.opening;
  const [ox, oz] = OUTWARD[op.wall];
  if (o.windowAccent === 'flower_box') return emitWindowFlowerBox(t, op, sy, tx, tz, len, prof);
  if (o.windowAccent === 'brise_soleil') return emitBriseSoleil(t, op, sy, tx, tz, len, prof);
  if (o.windowAccent === 'shutter_bracket') return emitSillBrackets(t, op, sy, tx, tz, len, prof);
  if (o.windowAccent === 'diagnostic_trim' && prof.accentTile) {
    return emitRuns(
      0,
      len,
      (u) => {
        const [cx, cz] = [op.from[0] + u * tx, op.from[2] + u * tz];
        return trimSolid(t, cx, sy, cz) && trimVox(t, cx + ox, sy, cz + oz) <= 0;
      },
      (u0, u1) =>
        emitOutwardBox(t, [op.from[0] + u0 * tx, sy, op.from[2] + u0 * tz], op.wall, [
          o.sillDepth - 1.1,
          o.sillDepth - 0.6,
          0,
          (u1 - u0 + 1) * 16,
          11.2,
          12.5,
          prof.accentTile!,
          DIR_BIT[OPPOSITE[op.wall]],
          prof.accentLayer,
        ]),
    );
  }
  return 0;
};

const emitWindowSillExtras = (
  t: TrimCtx,
  op: StructureOpeningMeta,
  sy: number,
  tx: number,
  tz: number,
  len: number,
  prof: TrimProfile,
): number => {
  const o = prof.slots.opening;
  const [ox, oz] = OUTWARD[op.wall];
  const backSkip = DIR_BIT[OPPOSITE[op.wall]];
  const sillCount = emitRuns(
    0,
    len,
    (u) => {
      const [cx, cz] = [op.from[0] + u * tx, op.from[2] + u * tz];
      return trimSolid(t, cx, sy, cz) && trimVox(t, cx + ox, sy, cz + oz) <= 0;
    },
    (u0, u1) => {
      const span = (u1 - u0 + 1) * 16;
      const pos: V3 = [op.from[0] + u0 * tx, sy, op.from[2] + u0 * tz];
      const lipD = Math.max(1.2, o.sillDepth - 1.1);
      return (
        emitOutwardBox(t, pos, op.wall, [0, o.sillDepth, 0, span, 13, 16, o.sillTile, backSkip]) +
        emitOutwardBox(t, pos, op.wall, [
          0,
          lipD,
          0,
          span,
          10.5,
          13,
          o.sillTile,
          backSkip | DIR_BIT.up,
        ])
      );
    },
  );
  return sillCount + emitWindowAccentDetail(t, op, sy, tx, tz, len, prof);
};

/** Emit stepped drip sills, window accents (flower boxes, louvers, diagnostic strips, brackets), and mullions. */
const emitWindowExtras = (t: TrimCtx, op: StructureOpeningMeta, prof: TrimProfile): number => {
  const { alongX, tx, tz, len } = openingSpan(op);
  const sy = op.from[1] - 1;
  const sill = sy >= 0 && sy < t.ctx.maxY ? emitWindowSillExtras(t, op, sy, tx, tz, len, prof) : 0;
  return sill + emitWindowMullions(t, op, alongX, tx, tz, len, prof.slots.opening.mullionTile);
};

const hasCanopyClearance = (
  t: TrimCtx,
  op: StructureOpeningMeta,
  hy: number,
  tx: number,
  tz: number,
  len: number,
): boolean => {
  const [ox, oz] = OUTWARD[op.wall];
  for (let u = 0; u < len; u += 1) {
    const cx = op.from[0] + u * tx;
    const cz = op.from[2] + u * tz;
    if (!trimSolid(t, cx, hy, cz)) return false;
    for (const cy of [op.to[1], hy]) {
      const nx = cx + ox;
      const nz = cz + oz;
      if (!trimAir(t, nx, cy, nz) || trimVox(t, nx, cy, nz) > 0) return false;
      if (isInteriorRoomAirCell(t.ctx.grid, nx, cy, nz)) return false;
    }
  }
  return true;
};

const isFlankClear = (t: TrimCtx, op: StructureOpeningMeta, cx: number, hy: number, cz: number) => {
  const [ox, oz] = OUTWARD[op.wall];
  return (
    trimSolid(t, cx, hy, cz) &&
    trimVox(t, cx + ox, hy, cz + oz) <= 0 &&
    !isInteriorRoomAirCell(t.ctx.grid, cx + ox, hy, cz + oz)
  );
};

const emitBracketArm = (
  t: TrimCtx,
  pos: V3,
  op: StructureOpeningMeta,
  uA: number,
  uB: number,
  prof: TrimProfile,
): number => {
  const c = prof.slots.canopy;
  const { depth: dLo, cap: dHi, split: ySplit, top } = headerSection(prof.slots.opening);
  const backSkip = DIR_BIT[OPPOSITE[op.wall]];
  const arm = bracketArmInterval(c, dHi);
  if (c.style === 'flat_cantilever') {
    return emitOutwardBox(t, pos, op.wall, [
      arm.start,
      arm.end,
      uA,
      uB,
      top,
      7.0,
      c.bracketTile,
      backSkip | DIR_BIT.up,
    ]);
  }
  return (
    emitOutwardBox(t, pos, op.wall, [
      arm.start,
      arm.end,
      uA,
      uB,
      ySplit,
      6.5,
      c.bracketTile,
      backSkip | DIR_BIT.up,
    ]) +
    emitOutwardBox(t, pos, op.wall, [
      dLo,
      dLo + 2.8,
      uA,
      uB,
      0.8,
      ySplit,
      c.bracketTile,
      backSkip | DIR_BIT.up,
    ])
  );
};

const emitCanopyBrackets = (
  t: TrimCtx,
  op: StructureOpeningMeta,
  hy: number,
  tx: number,
  tz: number,
  len: number,
  prof: TrimProfile,
): number => {
  const ends = len > 1 ? [0, len - 1] : [0];
  let count = 0;
  for (const u of ends) {
    const pos: V3 = [op.from[0] + u * tx, hy, op.from[2] + u * tz];
    const [uA, uB] = u === 0 ? [0.5, 3.0] : [13.0, 15.5];
    count += emitBracketArm(t, pos, op, uA, uB, prof);
  }
  return count;
};

const emitCantileverHood = (
  t: TrimCtx,
  op: StructureOpeningMeta,
  pos: V3,
  uStart: number,
  uEnd: number,
  prof: TrimProfile,
): number => {
  const c = prof.slots.canopy;
  const backSkip = DIR_BIT[OPPOSITE[op.wall]];
  return (
    emitOutwardBox(t, pos, op.wall, [
      0,
      c.projection,
      uStart,
      uEnd,
      7.0,
      9.5,
      c.roofTile,
      backSkip,
    ]) +
    emitOutwardBox(t, pos, op.wall, [
      c.projection,
      c.projection + 0.8,
      uStart,
      uEnd,
      6.2,
      9.8,
      c.trimTile,
      backSkip,
    ])
  );
};

const emitCanopyHood = (
  t: TrimCtx,
  op: StructureOpeningMeta,
  pos: V3,
  uStart: number,
  uEnd: number,
  prof: TrimProfile,
): number => {
  const c = prof.slots.canopy;
  if (c.style === 'flat_cantilever') return emitCantileverHood(t, op, pos, uStart, uEnd, prof);
  const backSkip = DIR_BIT[OPPOSITE[op.wall]];
  const upperProj = Math.max(4, Math.floor(c.projection * 0.58));
  let count =
    emitOutwardBox(t, pos, op.wall, [
      0,
      c.projection,
      uStart,
      uEnd,
      6.5,
      9.5,
      c.roofTile,
      backSkip,
    ]) +
    emitOutwardBox(t, pos, op.wall, [
      0,
      upperProj,
      uStart,
      uEnd,
      9.5,
      12.0,
      c.trimTile,
      backSkip | DIR_BIT.down,
    ]);
  if (c.style === 'armored_visor' && c.accentTile) {
    count += emitOutwardBox(t, pos, op.wall, [
      4.5,
      7.5,
      uStart + 2,
      uEnd - 2,
      6.0,
      6.5,
      c.accentTile,
      DIR_BIT.up,
      c.accentLayer,
    ]);
  }
  return count;
};

const emitSingleCanopy = (t: TrimCtx, op: StructureOpeningMeta, prof: TrimProfile): number => {
  const hy = op.to[1] + 1;
  if (hy <= 0 || hy >= t.ctx.maxY || prof.slots.canopy.style === 'none') return 0;
  const { tx, tz, len } = openingSpan(op);
  if (!hasCanopyClearance(t, op, hy, tx, tz, len)) return 0;
  const extL = isFlankClear(t, op, op.from[0] - tx, hy, op.from[2] - tz) ? 2.5 : 0;
  const extR = isFlankClear(t, op, op.to[0] + tx, hy, op.to[2] + tz) ? 2.5 : 0;
  const pos: V3 = [op.from[0], hy, op.from[2]];
  return (
    emitCanopyHood(t, op, pos, -extL, len * 16 + extR, prof) +
    emitCanopyBrackets(t, op, hy, tx, tz, len, prof)
  );
};

/** Emit overhead entry canopies with stepped support brackets for clear exterior doors and arches. */
export const emitEntryCanopies = (t: TrimCtx): number => {
  let count = 0;
  for (const op of t.ctx.grid.openings) {
    if (op.kind !== 'door' && op.kind !== 'arch') continue;
    const prof = resolveRoomTrimProfile(t.ctx.grid, op.room, t.profile);
    count += emitSingleCanopy(t, op, prof);
  }
  return count;
};
