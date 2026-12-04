import type { CardinalFacing } from '../../../project/structure/contract';
import type { StructureOpeningMeta, StructureRoomMeta } from '../contract';
import { CARDINALS, OPPOSITE } from '../gridQuery';
import { isInteriorRoomAirCell } from '../interior/shell';
import { emitRuns } from '../mesh/greedyMask';
import { OUTWARD, openingSpan } from '../mesh/subvoxelTrim';
import { packVoxelKey } from '../tiles/voxelKey';
import { DIR_BIT, emitOutwardBox, trimSolid, trimVox, type TrimCtx, type V3 } from './trimEaves';
import { resolveRoomTrimProfile, resolveTrimProfileAt, type TrimProfile } from './trimProfile';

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

const emitDownspoutCol = (
  t: TrimCtx,
  cx: number,
  cz: number,
  dir: CardinalFacing,
  u0: number,
  u1: number,
  room: StructureRoomMeta,
  prof: TrimProfile,
): number => {
  const [ox, oz] = OUTWARD[dir];
  const yStart = room.from[1] + 1;
  const yEnd = Math.min(room.to[1], t.ctx.maxY - 1);
  if (yEnd - yStart < 1) return 0;
  const a = prof.slots.accent;
  const backSkip = DIR_BIT[OPPOSITE[dir]];
  return emitRuns(
    yStart,
    yEnd + 1,
    (y) =>
      trimSolid(t, cx, y, cz) &&
      trimVox(t, cx + ox, y, cz + oz) <= 0 &&
      !isInteriorRoomAirCell(t.ctx.grid.rooms, cx + ox, y, cz + oz) &&
      !isOpeningCell(t.ctx.grid.openings, cx, y, cz),
    (y0, y1) => {
      if (y1 - y0 < 1) return 0;
      const h16 = (y1 - y0 + 1) * 16;
      const pos: V3 = [cx, y0, cz];
      const smp: V3 = [cx + ox, Math.floor((y0 + y1) / 2), cz + oz];
      return (
        emitOutwardBox(t, pos, dir, [0, 1.5, u0, u1, 0, h16, a.pipeTile, backSkip], smp) +
        emitOutwardBox(
          t,
          pos,
          dir,
          [1.5, 2.4, u0 - 0.3, u1 + 0.3, h16 - 3, h16, a.pipeBracketTile, backSkip],
          smp,
        ) +
        emitOutwardBox(
          t,
          pos,
          dir,
          [1.5, 2.6, u0 - 0.2, u1 + 0.2, 0, 2.5, a.pipeBracketTile, backSkip],
          smp,
        )
      );
    },
  );
};

const emitCornerDownspouts = (t: TrimCtx): number => {
  const seen = new Set<number>();
  let count = 0;
  for (const r of t.ctx.grid.rooms) {
    if (!r.enclosed || r.shape === 'octagon') continue;
    const prof = resolveRoomTrimProfile(t.ctx.grid, r.name, t.profile);
    const corners: readonly [number, number, CardinalFacing, number, number][] = [
      [r.from[0], r.from[2], 'north', 5.8, 7.6],
      [r.to[0], r.to[2], 'south', 8.4, 10.2],
    ];
    for (const [cx, cz, dir, u0, u1] of corners) {
      const key = packVoxelKey(cx, r.from[1], cz);
      if (seen.has(key)) continue;
      seen.add(key);
      count += emitDownspoutCol(t, cx, cz, dir, u0, u1, r, prof);
    }
  }
  return count;
};

const emitSingleSconce = (
  t: TrimCtx,
  fx: number,
  y: number,
  fz: number,
  wall: CardinalFacing,
  prof: TrimProfile,
): number => {
  const [ox, oz] = OUTWARD[wall];
  if (!trimSolid(t, fx, y, fz) || trimVox(t, fx + ox, y, fz + oz) > 0) return 0;
  if (isInteriorRoomAirCell(t.ctx.grid.rooms, fx + ox, y, fz + oz)) return 0;
  if (isOpeningCell(t.ctx.grid.openings, fx, y, fz)) return 0;
  const a = prof.slots.accent;
  const pos: V3 = [fx, y, fz];
  const backSkip = DIR_BIT[OPPOSITE[wall]];
  return (
    emitOutwardBox(t, pos, wall, [0, 0.8, 6.5, 9.5, 6.0, 11.0, a.sconceFrameTile, backSkip]) +
    emitOutwardBox(t, pos, wall, [0.8, 3.2, 7.4, 8.6, 9.2, 10.6, a.sconceFrameTile, backSkip]) +
    emitOutwardBox(t, pos, wall, [2.0, 5.0, 6.4, 9.6, 10.6, 12.0, a.sconceFrameTile]) +
    emitOutwardBox(t, pos, wall, [2.0, 5.0, 6.4, 9.6, 4.6, 5.8, a.sconceFrameTile]) +
    emitOutwardBox(t, pos, wall, [
      2.3,
      4.7,
      6.8,
      9.2,
      5.8,
      10.6,
      a.sconceGlowTile,
      DIR_BIT.up | DIR_BIT.down,
      'emissive',
    ])
  );
};

const emitEntrySconces = (t: TrimCtx): number => {
  let count = 0;
  for (const op of t.ctx.grid.openings) {
    if (op.kind !== 'door') continue;
    const y = op.to[1];
    if (y < 0 || y >= t.ctx.maxY) continue;
    const prof = resolveRoomTrimProfile(t.ctx.grid, op.room, t.profile);
    const { tx, tz } = openingSpan(op);
    count += emitSingleSconce(t, op.from[0] - tx, y, op.from[2] - tz, op.wall, prof);
    count += emitSingleSconce(t, op.to[0] + tx, y, op.to[2] + tz, op.wall, prof);
  }
  return count;
};

const emitVentGrille = (
  t: TrimCtx,
  pos: V3,
  dir: CardinalFacing,
  dBase: number,
  prof: TrimProfile,
): number => {
  const a = prof.slots.accent;
  const backSkip = DIR_BIT[OPPOSITE[dir]];
  return (
    emitOutwardBox(t, pos, dir, [
      dBase,
      dBase + 0.7,
      4.5,
      11.5,
      2.2,
      6.2,
      a.ventFrameTile,
      backSkip,
    ]) +
    emitOutwardBox(t, pos, dir, [
      dBase + 0.7,
      dBase + 1.0,
      5.2,
      10.8,
      2.9,
      3.7,
      a.ventGrilleTile,
      backSkip,
    ]) +
    emitOutwardBox(t, pos, dir, [
      dBase + 0.7,
      dBase + 1.0,
      5.2,
      10.8,
      4.5,
      5.3,
      a.ventGrilleTile,
      backSkip,
    ])
  );
};

const canPlaceFoundationVent = (
  t: TrimCtx,
  cx: number,
  y: number,
  cz: number,
  ox: number,
  oz: number,
  seen: Set<number>,
): boolean => {
  const key = packVoxelKey(cx, y, cz);
  if (seen.has(key)) return false;
  if (!trimSolid(t, cx, y, cz) || trimVox(t, cx + ox, y, cz + oz) > 0) return false;
  if (isInteriorRoomAirCell(t.ctx.grid.rooms, cx + ox, y, cz + oz)) return false;
  return !isOpeningCell(t.ctx.grid.openings, cx, y + 1, cz);
};

const emitDirFoundationVents = (
  t: TrimCtx,
  r: StructureRoomMeta,
  dir: CardinalFacing,
  dBase: number,
  prof: TrimProfile,
  seen: Set<number>,
): number => {
  const y = r.from[1];
  const ax = dir === 'north' || dir === 'south';
  const [ox, oz] = OUTWARD[dir];
  const fixed =
    dir === 'north' ? r.from[2] : dir === 'south' ? r.to[2] : dir === 'west' ? r.from[0] : r.to[0];
  const [uMin, uMax] = ax ? [r.from[0], r.to[0]] : [r.from[2], r.to[2]];
  let count = 0;
  for (let u = uMin + 2; u <= uMax - 2; u += 4) {
    const [cx, cz] = [ax ? u : fixed, ax ? fixed : u];
    if (!canPlaceFoundationVent(t, cx, y, cz, ox, oz, seen)) continue;
    seen.add(packVoxelKey(cx, y, cz));
    count += emitVentGrille(t, [cx, y, cz], dir, dBase, prof);
  }
  return count;
};

const emitRoomFoundationVents = (t: TrimCtx, r: StructureRoomMeta, seen: Set<number>): number => {
  const y = r.from[1];
  if (!r.enclosed || r.shape === 'octagon' || y < 0 || y >= t.ctx.maxY) return 0;
  const prof = resolveRoomTrimProfile(t.ctx.grid, r.name, t.profile);
  const dBase = prof.slots.plinth.depth;
  let count = 0;
  for (const dir of CARDINALS) {
    count += emitDirFoundationVents(t, r, dir, dBase, prof, seen);
  }
  return count;
};

const isGableCenterCell = (
  t: TrimCtx,
  x: number,
  y: number,
  z: number,
  dir: CardinalFacing,
): boolean => {
  const ax = dir === 'north' || dir === 'south';
  const [tx, tz] = [ax ? 1 : 0, ax ? 0 : 1];
  const [ox, oz] = OUTWARD[dir];
  if (!trimSolid(t, x, y, z) || !trimSolid(t, x, y + 1, z)) return false;
  if (!trimSolid(t, x - tx, y, z - tz) || !trimSolid(t, x + tx, y, z + tz)) return false;
  if (trimVox(t, x + ox, y, z + oz) > 0) return false;
  if (isInteriorRoomAirCell(t.ctx.grid.rooms, x + ox, y, z + oz)) return false;
  if (isOpeningCell(t.ctx.grid.openings, x, y, z)) return false;
  const aboveRoom = t.ctx.grid.rooms.some(
    (r) =>
      r.enclosed && x >= r.from[0] && x <= r.to[0] && z >= r.from[2] && z <= r.to[2] && y > r.to[1],
  );
  if (!aboveRoom) return false;
  const vTop = trimVox(t, x, y + 2, z);
  return vTop > 0 && t.ctx.descriptors[vTop]!.shape === 'slab';
};

const emitGableVentCell = (t: TrimCtx, x: number, y: number, z: number): number => {
  let count = 0;
  for (const dir of CARDINALS) {
    if (!isGableCenterCell(t, x, y, z, dir)) continue;
    const prof = resolveTrimProfileAt(t.ctx.grid, x, y, z, t.profile);
    count += emitVentGrille(t, [x, y, z], dir, 0, prof);
  }
  return count;
};

const emitGableVentsAtY = (t: TrimCtx, y: number, w: number, d: number): number => {
  let count = 0;
  for (let z = 1; z < d - 1; z += 1) {
    for (let x = 1; x < w - 1; x += 1) {
      count += emitGableVentCell(t, x, y, z);
    }
  }
  return count;
};

/** Emit corner downspouts/conduit pipes, door-flanking sconces, and foundation/gable vents. */
export const emitFacadeAccents = (t: TrimCtx): number => {
  const [w, _h, d] = t.ctx.grid.size;
  const ventSeen = new Set<number>();
  let count = emitCornerDownspouts(t) + emitEntrySconces(t);
  for (const r of t.ctx.grid.rooms) {
    count += emitRoomFoundationVents(t, r, ventSeen);
  }
  for (let y = 3; y < t.ctx.maxY - 2; y += 1) {
    count += emitGableVentsAtY(t, y, w, d);
  }
  return count;
};
