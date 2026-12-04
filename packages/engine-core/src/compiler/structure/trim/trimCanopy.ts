import { OPPOSITE } from '../gridQuery';
import type { StructureOpeningMeta } from '../contract';
import { isInteriorRoomAirCell } from '../interior/shell';
import { OUTWARD, openingSpan } from '../mesh/subvoxelTrim';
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
      if (isInteriorRoomAirCell(t.ctx.grid.rooms, nx, cy, nz)) return false;
    }
  }
  return true;
};

const isFlankClear = (t: TrimCtx, op: StructureOpeningMeta, cx: number, hy: number, cz: number) => {
  const [ox, oz] = OUTWARD[op.wall];
  return (
    trimSolid(t, cx, hy, cz) &&
    trimVox(t, cx + ox, hy, cz + oz) <= 0 &&
    !isInteriorRoomAirCell(t.ctx.grid.rooms, cx + ox, hy, cz + oz)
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
  const o = prof.slots.opening;
  const backSkip = DIR_BIT[OPPOSITE[op.wall]];
  if (c.style === 'flat_cantilever') {
    const armD = Math.min(9, c.projection - 2);
    return emitOutwardBox(t, pos, op.wall, [
      0,
      armD,
      uA,
      uB,
      4.6,
      7.0,
      c.bracketTile,
      backSkip | DIR_BIT.up | DIR_BIT.down,
    ]);
  }
  const [dLo, dHi, ySplit] =
    o.headerStyle === 'timber_lintel'
      ? [o.headerDepth, o.headerDepth + 0.7, 4.2]
      : o.headerStyle === 'keystone_arch'
        ? [o.headerDepth, o.headerDepth + 0.5, 4.0]
        : [o.headerDepth, Math.max(1.2, o.headerDepth - 0.6), 4.0];
  const armD = Math.min(9.5, c.projection - 2);
  return (
    emitOutwardBox(t, pos, op.wall, [
      dHi,
      armD,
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
