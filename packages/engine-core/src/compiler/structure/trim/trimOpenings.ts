import { OPPOSITE } from '../gridQuery';
import type { StructureOpeningMeta } from '../contract';
import { emitRuns } from '../mesh/greedyMask';
import { OUTWARD, openingSpan } from '../mesh/subvoxelTrim';
import {
  DIR_BIT,
  emitOutwardBox,
  emitTrimStrip,
  trimSolid,
  trimVox,
  type TrimCtx,
  type V3,
} from './trimEaves';
import { resolveRoomTrimProfile, type TrimProfile } from './trimProfile';
import { emitWindowExtras } from './trimWinSills';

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
  const isPaneOrAir = v <= 0 || t.ctx.descriptors[v]!.shape === 'pane';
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
  if (op.kind === 'door') return 0;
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

const emitBeveledHeader = (
  t: TrimCtx,
  op: StructureOpeningMeta,
  pos: V3,
  rx0: number,
  rx1: number,
  prof: TrimProfile,
): number => {
  const o = prof.slots.opening;
  const backSkip = DIR_BIT[OPPOSITE[op.wall]];
  const d = o.headerDepth;
  const dTop = Math.max(1.2, d - 0.6);
  let count =
    emitOutwardBox(t, pos, op.wall, [0, d, rx0, rx1, 0, 4.0, o.headerTile, backSkip]) +
    emitOutwardBox(t, pos, op.wall, [
      0,
      dTop,
      rx0,
      rx1,
      4.0,
      6.0,
      o.keystoneTile,
      backSkip | DIR_BIT.down,
    ]);
  if (prof.family === 'scifi' && prof.accentTile) {
    count += emitOutwardBox(t, pos, op.wall, [
      dTop,
      d - 0.2,
      rx0,
      rx1,
      4.2,
      5.4,
      prof.accentTile,
      backSkip,
      prof.accentLayer,
    ]);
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
  if (o.headerStyle === 'beveled_frame') return emitBeveledHeader(t, op, pos, rx0, rx1, prof);
  const backSkip = DIR_BIT[OPPOSITE[op.wall]];
  const d = o.headerDepth;
  const [yMid, yTop, capD, loTile, hiTile] =
    o.headerStyle === 'cornice_hood'
      ? [1.2, 4.6, d + 1.0, o.jambTile, o.headerTile]
      : o.headerStyle === 'timber_lintel'
        ? [4.2, 6.2, d + 0.7, o.headerTile, o.keystoneTile]
        : [4.0, 6.0, d + 0.5, o.headerTile, o.headerTile];
  return (
    emitOutwardBox(t, pos, op.wall, [0, d, rx0, rx1, 0, yMid, loTile, backSkip]) +
    emitOutwardBox(t, pos, op.wall, [
      0,
      capD,
      rx0,
      rx1,
      yMid,
      yTop,
      hiTile,
      backSkip | DIR_BIT.down,
    ])
  );
};

const emitOpeningKeystone = (
  t: TrimCtx,
  op: StructureOpeningMeta,
  hy: number,
  prof: TrimProfile,
): number => {
  const o = prof.slots.opening;
  if (o.headerStyle !== 'keystone_arch') return 0;
  const { tx, tz, len } = openingSpan(op);
  const [ox, oz] = OUTWARD[op.wall];
  const midU = Math.floor(len / 2);
  const kx = op.from[0] + midU * tx;
  const kz = op.from[2] + midU * tz;
  if (!trimSolid(t, kx, hy, kz) || trimVox(t, kx + ox, hy, kz + oz) > 0) return 0;
  const [uStart, uEnd] = len % 2 === 0 ? [0, 4] : [6, 10];
  return emitOutwardBox(t, [kx, hy, kz], op.wall, [
    o.headerDepth + 0.5,
    o.headerDepth + 1.4,
    uStart,
    uEnd,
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
  const runs = emitRuns(-1, len + 1, ok, (u0, u1) => {
    const pos: V3 = [op.from[0] + u0 * tx, hy, op.from[2] + u0 * tz];
    const [rx0, rx1] = [u0 === -1 ? 12 : 0, (u1 - u0) * 16 + (u1 === len ? 4 : 16)];
    return emitHeaderCrown(t, op, pos, rx0, rx1, prof);
  });
  return runs + emitOpeningKeystone(t, op, hy, prof);
};

const emitWindowShutters = (t: TrimCtx, op: StructureOpeningMeta, prof: TrimProfile): number => {
  if (prof.family !== 'medieval') return 0;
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
    if (op.kind === 'window' || op.kind === 'bay_window') {
      count +=
        emitOpeningJambs(t, op, o.jambTile, o.jambDepth) +
        emitOpeningRecess(t, op, prof) +
        emitOpeningHeader(t, op, prof) +
        emitWindowExtras(t, op, prof) +
        (op.kind === 'window' ? emitWindowShutters(t, op, prof) : 0);
    } else if (op.kind === 'door' || op.kind === 'arch' || op.kind === 'arcade') {
      const tile = op.kind === 'door' ? o.jambTile : o.archTile;
      count +=
        emitOpeningJambs(t, op, tile, o.jambDepth) +
        (op.kind !== 'door' ? emitOpeningRecess(t, op, prof) : 0) +
        emitOpeningHeader(t, op, prof);
    }
  }
  return count;
};
