import { emitRuns } from '../mesh/batch';
import { isInteriorRoomAirCell } from '../spatial';
import { isTimberRoom } from '../mesh/subvoxel';
import type { CardinalFacing } from '../../../project/structure/contract';
import type { StructureRoomMeta } from '../contract';
import { openingSpan } from '../mesh/subvoxel';
import { CARDINALS, OPPOSITE, OUTWARD, isOpeningCell } from '../spatial';
import { packVoxelKey } from '../tiles';
import { resolveRoomTrimProfile, type PlinthFaces, type TrimCtx, type V3 } from './context';
import { DIR_BIT, emitOutwardBox, trimAir, trimSolid, trimVox } from './emit';
import type { TrimProfile } from './profile';

const isPlinthFace = (
  t: TrimCtx,
  x: number,
  y: number,
  z: number,
  ox: number,
  oz: number,
  seen: Set<number>,
): boolean =>
  !seen.has(packVoxelKey(x, y, z)) &&
  trimSolid(t, x, y, z) &&
  !isInteriorRoomAirCell(t.ctx.grid, x + ox, y, z + oz);

const cornerWrapExt = (
  t: TrimCtx,
  x: number,
  y: number,
  z: number,
  ox: number,
  dz: -1 | 1,
  depth: number,
): number => (trimVox(t, x, y, z + dz) <= 0 && trimVox(t, x + ox, y, z + dz) <= 0 ? depth : 0);

const emitPlinthUpperCourse = (
  t: TrimCtx,
  pos: V3,
  dir: CardinalFacing,
  uStart: number,
  uEnd: number,
  prof: TrimProfile,
  smp: V3,
): number => {
  const p = prof.slots.plinth;
  const backSkip = DIR_BIT[OPPOSITE[dir]];
  const isReveal = p.style === 'shadow_reveal';
  const capD = isReveal ? Math.max(0.8, p.depth - 0.5) : p.depth + 0.5;
  const capTile = isReveal ? (p.revealTile ?? p.capTile) : p.capTile;
  let count = emitOutwardBox(
    t,
    pos,
    dir,
    [0, capD, uStart, uEnd, p.height, p.height + p.capHeight, capTile, backSkip | DIR_BIT.down],
    smp,
  );
  if (p.style === 'armored_skirt' && p.revealTile) {
    const layer = prof.accentLayer;
    const strip: [number, number, number, number, number, number, string, number, typeof layer] = [
      p.depth,
      p.depth + 0.35,
      uStart,
      uEnd,
      p.height - 2.2,
      p.height - 1.0,
      p.revealTile,
      backSkip,
      layer,
    ];
    count += emitOutwardBox(t, pos, dir, strip, smp);
  }
  return count;
};

const emitPlinthSpan = (
  t: TrimCtx,
  pos: V3,
  dir: CardinalFacing,
  uStart: number,
  uEnd: number,
  prof: TrimProfile,
  smp: V3,
): number => {
  const p = prof.slots.plinth;
  const skip = DIR_BIT[OPPOSITE[dir]] | (pos[1] === 0 ? DIR_BIT.down : 0);
  const toe =
    p.style === 'stepped_masonry'
      ? emitOutwardBox(t, pos, dir, [0, p.depth + 0.85, uStart, uEnd, 0, 3.6, p.tile, skip], smp)
      : 0;
  return (
    toe +
    emitOutwardBox(t, pos, dir, [0, p.depth, uStart, uEnd, 0, p.height, p.tile, skip], smp) +
    emitPlinthUpperCourse(t, pos, dir, uStart, uEnd, prof, smp)
  );
};

const emitPlinthDirRow = (
  t: TrimCtx,
  dir: CardinalFacing,
  y: number,
  v: number,
  offsets: readonly number[],
  uMin: number,
  uMax: number,
  seen: Set<number>,
  prof: TrimProfile,
): number => {
  const ax = dir === 'north' || dir === 'south';
  const [ox, oz] = OUTWARD[dir];
  const at = (u: number): V3 => [ax ? u : v, y, ax ? v : u];
  const allowed = (u: number) => isPlinthFace(t, at(u)[0], y, at(u)[2], ox, oz, seen);
  return visitFaceRuns(offsets, uMin, uMax, allowed, (u0, u1) => {
    for (let u = u0; u <= u1; u += 1) {
      const c = at(u);
      seen.add(packVoxelKey(c[0], y, c[2]));
    }
    const p0 = at(u0);
    const p1 = at(u1);
    const mid = at(Math.floor((u0 + u1) / 2));
    const d = prof.slots.plinth.depth;
    const ext0 = ax ? 0 : cornerWrapExt(t, p0[0], y, p0[2], ox, -1, d);
    const ext1 = ax ? 0 : cornerWrapExt(t, p1[0], y, p1[2], ox, 1, d);
    return emitPlinthSpan(t, p0, dir, -ext0, (u1 - u0 + 1) * 16 + ext1, prof, [
      mid[0] + ox,
      y,
      mid[2] + oz,
    ]);
  });
};

function visitFaceRuns(
  offsets: readonly number[],
  uMin: number,
  uMax: number,
  allowed: (u: number) => boolean,
  emit: (u0: number, u1: number) => number,
) {
  let count = 0;
  for (let i = firstOffset(offsets, uMin); i < offsets.length; i++) {
    const u0 = offsets[i]!;
    if (u0 > uMax) break;
    if (!allowed(u0)) continue;
    let u1 = u0;
    while (u1 < uMax && offsets[i + 1] === u1 + 1 && allowed(u1 + 1)) {
      i++;
      u1++;
    }
    count += emit(u0, u1);
  }
  return count;
}

function firstOffset(offsets: readonly number[], u: number) {
  let lo = 0,
    hi = offsets.length;
  while (lo < hi) {
    const mid = (lo + hi) >>> 1;
    if (offsets[mid]! < u) lo = mid + 1;
    else hi = mid;
  }
  return lo;
}

const emitRoomPlinth = (
  t: TrimCtx,
  room: StructureRoomMeta,
  faces: PlinthFaces,
  seen: readonly Set<number>[],
): number => {
  const y = room.from[1];
  if (!room.enclosed || y < 0 || y >= t.ctx.maxY) return 0;
  const prof = resolveRoomTrimProfile(t.ctx.grid, room.name, t.profile);
  let count = 0;
  for (let dirIdx = 0; dirIdx < CARDINALS.length; dirIdx += 1) {
    const dir = CARDINALS[dirIdx]!;
    const ax = dir === 'north' || dir === 'south';
    const [vMin, vMax] = ax ? [room.from[2], room.to[2]] : [room.from[0], room.to[0]];
    const [uMin, uMax] = ax ? [room.from[0], room.to[0]] : [room.from[2], room.to[2]];
    const rows = faces.get(y)?.get(dir);
    if (!rows) continue;
    for (let v = vMin; v <= vMax; v += 1) {
      const offsets = rows.get(v);
      if (offsets)
        count += emitPlinthDirRow(t, dir, y, v, offsets, uMin, uMax, seen[dirIdx]!, prof);
    }
  }
  return count;
};

/** Emit ground-level perimeter foundation plinth courses around enclosed rooms. */
export const emitPlinthCourses = (t: TrimCtx, faces: PlinthFaces): number => {
  const seen = CARDINALS.map(() => new Set<number>());
  let count = 0;
  for (const room of t.ctx.grid.rooms) {
    count += emitRoomPlinth(t, room, faces, seen);
  }
  return count;
};

export const isExposedWall = (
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
  !isInteriorRoomAirCell(t.ctx.grid, x + ox, y, z + oz) &&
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
  const a = prof.slots.details;
  const backSkip = DIR_BIT[OPPOSITE[dir]];
  return emitRuns(
    yStart,
    yEnd + 1,
    (y) =>
      trimSolid(t, cx, y, cz) &&
      trimVox(t, cx + ox, y, cz + oz) <= 0 &&
      !isInteriorRoomAirCell(t.ctx.grid, cx + ox, y, cz + oz) &&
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
  if (isInteriorRoomAirCell(t.ctx.grid, fx + ox, y, fz + oz)) return 0;
  if (isOpeningCell(t.ctx.grid.openings, fx, y, fz)) return 0;
  const a = prof.slots.details;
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
  const a = prof.slots.details;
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
  if (isInteriorRoomAirCell(t.ctx.grid, cx + ox, y, cz + oz)) return false;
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

/** Emit corner downspouts/conduit pipes, door-flanking sconces, and foundation vents. */
export const emitFacadeAccents = (t: TrimCtx): number => {
  const ventSeen = new Set<number>();
  let count = emitCornerDownspouts(t) + emitEntrySconces(t);
  for (const r of t.ctx.grid.rooms) {
    count += emitRoomFoundationVents(t, r, ventSeen);
  }
  return count;
};
