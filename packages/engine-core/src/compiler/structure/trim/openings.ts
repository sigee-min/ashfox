import { emitRuns } from '../mesh/batch';
import { trimVox } from './emit';
import { resolveRoomTrimProfile, type V3 } from './context';
import { nativeVoxelAt, OPPOSITE } from '../spatial';
import { headerSection, resolveHeaderAccent } from './profile';
import type { StructureOpeningMeta } from '../contract';
import { openingSpan } from '../mesh/subvoxel';
import { OUTWARD } from '../spatial';
import { type TrimCtx } from './context';
import { DIR_BIT, emitOutwardBox, emitTrimStrip, trimSolid } from './emit';
import type { TrimProfile } from './profile';
import { emitWindowExtras } from './winSills';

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
