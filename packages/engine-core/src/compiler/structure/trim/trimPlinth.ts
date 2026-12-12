import type { CardinalFacing } from '../../../project/structure/contract';
import type { StructureRoomMeta } from '../contract';
import { exposedBaseRows, isInteriorRoomAirCell } from '../interior/roomMask';
import { CARDINALS, OPPOSITE } from '../gridQuery';
import { orderedRows } from './trimCandidates';
import { emitRuns } from '../mesh/greedyMask';
import { OUTWARD } from '../mesh/subvoxelTrim';
import { packVoxelKey } from '../tiles/voxelKey';
import { DIR_BIT, emitOutwardBox, trimSolid, trimVox, type TrimCtx, type V3 } from './trimEaves';
import { resolveRoomTrimProfile, type TrimProfile } from './trimProfile';

const isPlinthFace = (
  t: TrimCtx,
  x: number,
  y: number,
  z: number,
  dirIdx: number,
  ox: number,
  oz: number,
  seen: Set<number>,
): boolean =>
  !seen.has(packVoxelKey(x, y, z) * 4 + dirIdx) &&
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
    const layer = p.revealTile.startsWith('scifi_led') ? 'emissive' : 'opaque';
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
  dirIdx: number,
  y: number,
  v: number,
  offsets: readonly number[],
  seen: Set<number>,
  prof: TrimProfile,
): number => {
  const ax = dir === 'north' || dir === 'south';
  const [ox, oz] = OUTWARD[dir];
  const at = (u: number): V3 => [ax ? u : v, y, ax ? v : u];
  return emitRuns(
    0,
    offsets.length,
    (i) => isPlinthFace(t, at(offsets[i]!)[0], y, at(offsets[i]!)[2], dirIdx, ox, oz, seen),
    (start, end) => {
      let count = 0;
      for (let i = start; i <= end; i++) {
        const u0 = offsets[i]!;
        while (i < end && offsets[i + 1] === offsets[i]! + 1) i++;
        const u1 = offsets[i]!;
        for (let u = u0; u <= u1; u += 1) {
          const c = at(u);
          seen.add(packVoxelKey(c[0], y, c[2]) * 4 + dirIdx);
        }
        const p0 = at(u0);
        const p1 = at(u1);
        const mid = at(Math.floor((u0 + u1) / 2));
        const d = prof.slots.plinth.depth;
        const ext0 = ax ? 0 : cornerWrapExt(t, p0[0], y, p0[2], ox, -1, d);
        const ext1 = ax ? 0 : cornerWrapExt(t, p1[0], y, p1[2], ox, 1, d);
        count += emitPlinthSpan(t, p0, dir, -ext0, (u1 - u0 + 1) * 16 + ext1, prof, [
          mid[0] + ox,
          y,
          mid[2] + oz,
        ]);
      }
      return count;
    },
  );
};

const emitRoomPlinth = (t: TrimCtx, room: StructureRoomMeta, seen: Set<number>): number => {
  const y = room.from[1];
  if (!room.enclosed || y < 0 || y >= t.ctx.maxY) return 0;
  const prof = resolveRoomTrimProfile(t.ctx.grid, room.name, t.profile);
  let count = 0;
  for (let dirIdx = 0; dirIdx < CARDINALS.length; dirIdx += 1) {
    const dir = CARDINALS[dirIdx]!;
    const rows = exposedBaseRows(t.ctx.grid, room, dir);
    for (const [v, offsets] of orderedRows(rows)) {
      count += emitPlinthDirRow(
        t,
        dir,
        dirIdx,
        y,
        v,
        [...offsets].sort((a, b) => a - b),
        seen,
        prof,
      );
    }
  }
  return count;
};

/** Emit ground-level perimeter foundation plinth courses around enclosed rooms. */
export const emitPlinthCourses = (t: TrimCtx): number => {
  const seen = new Set<number>();
  let count = 0;
  for (const room of t.ctx.grid.rooms) {
    count += emitRoomPlinth(t, room, seen);
  }
  return count;
};
