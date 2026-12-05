import type { CardinalFacing } from '../../../project/structure/contract';
import type { StructureOpeningMeta, StructureRoomMeta } from '../contract';
import { CARDINALS, OPPOSITE } from '../gridQuery';
import { isInteriorRoomAirCell } from '../interior/shell';
import { emitRuns } from '../mesh/greedyMask';
import { OUTWARD } from '../mesh/subvoxelTrim';
import { packVoxelKey } from '../tiles/voxelKey';
import { DIR_BIT, emitOutwardBox, trimSolid, trimVox, type TrimCtx, type V3 } from './trimEaves';
import { roomWallSpan } from './trimFraming';
import { resolveRoomTrimProfile, type TrimProfile } from './trimProfile';

const hasOpeningInSpan = (
  openings: readonly StructureOpeningMeta[],
  ax: boolean,
  fixed: number,
  uMin: number,
  uMax: number,
  yMin: number,
): boolean =>
  openings.some((op) => {
    const opFixed = ax ? op.from[2] : op.from[0];
    const opU = ax ? op.from[0] : op.from[2];
    return opFixed === fixed && opU >= uMin && opU <= uMax && op.to[1] >= yMin;
  });

const hasClearGableFace = (
  t: TrimCtx,
  x: number,
  y: number,
  z: number,
  ox: number,
  oz: number,
): boolean =>
  trimSolid(t, x, y, z) &&
  trimVox(t, x + ox, y, z + oz) <= 0 &&
  !isInteriorRoomAirCell(t.ctx.grid.rooms, x + ox, y, z + oz);

const emitGablePaneAndMullions = (
  t: TrimCtx,
  pos: V3,
  dir: CardinalFacing,
  prof: TrimProfile,
  smp: V3,
): number => {
  const o = prof.slots.opening;
  const backSkip = DIR_BIT[OPPOSITE[dir]];
  const glowTile =
    prof.slots.accent.sconceGlowTile === 'soul_lantern' ? 'soul_lantern' : 'window_glow';
  const paneTile = prof.family === 'scifi' ? 'scifi_led_cyan' : glowTile;
  const glassLayer = prof.family === 'modern' ? 'opaque' : 'emissive';
  const mTile = o.mullionTile;
  return (
    emitOutwardBox(
      t,
      pos,
      dir,
      [0, 0.7, 2.8, 13.2, 2.5, 13.5, paneTile, backSkip, glassLayer],
      smp,
    ) +
    emitOutwardBox(t, pos, dir, [0.7, 1.5, 7.3, 8.7, 2.5, 13.5, mTile, backSkip], smp) +
    emitOutwardBox(t, pos, dir, [0.7, 1.5, 2.8, 13.2, 7.3, 8.7, mTile, backSkip], smp)
  );
};

const emitGableFrameAndSill = (
  t: TrimCtx,
  pos: V3,
  dir: CardinalFacing,
  prof: TrimProfile,
  smp: V3,
): number => {
  const o = prof.slots.opening;
  const backSkip = DIR_BIT[OPPOSITE[dir]];
  return (
    emitOutwardBox(t, pos, dir, [0, 2.1, 1.2, 3.0, 2.0, 14.2, o.jambTile, backSkip], smp) +
    emitOutwardBox(t, pos, dir, [0, 2.1, 13.0, 14.8, 2.0, 14.2, o.jambTile, backSkip], smp) +
    emitOutwardBox(t, pos, dir, [0, 2.6, 0.8, 15.2, 13.5, 15.8, o.headerTile, backSkip], smp) +
    emitOutwardBox(t, pos, dir, [0, 2.8, 0.8, 15.2, 0.5, 2.5, o.sillTile, backSkip], smp)
  );
};

const emitGableShutterWing = (
  t: TrimCtx,
  pos: V3,
  dir: CardinalFacing,
  u0: number,
  u1: number,
  prof: TrimProfile,
  smp: V3,
): number => {
  const eave = prof.slots.crown.eaveTile;
  const trim = prof.slots.opening.jambTile;
  const backSkip = DIR_BIT[OPPOSITE[dir]];
  return (
    emitOutwardBox(t, pos, dir, [0, 1.4, u0, u1, 2.2, 13.8, eave, backSkip], smp) +
    emitOutwardBox(t, pos, dir, [1.4, 2.0, u0 + 0.4, u1 - 0.4, 4.2, 5.4, trim, backSkip], smp) +
    emitOutwardBox(t, pos, dir, [1.4, 2.0, u0 + 0.4, u1 - 0.4, 10.6, 11.8, trim, backSkip], smp)
  );
};

const emitGableWindowAssembly = (
  t: TrimCtx,
  ax: boolean,
  fixed: number,
  gy: number,
  uMid: number,
  dir: CardinalFacing,
  withShutters: boolean,
  prof: TrimProfile,
): number => {
  const [ox, oz] = OUTWARD[dir];
  const at = (u: number): V3 => [ax ? u : fixed, gy, ax ? fixed : u];
  const pos = at(uMid);
  const smp: V3 = [pos[0] + ox, gy, pos[2] + oz];
  let count =
    emitGablePaneAndMullions(t, pos, dir, prof, smp) +
    emitGableFrameAndSill(t, pos, dir, prof, smp);
  if (!withShutters || prof.family !== 'medieval') return count;
  const left = at(uMid - 1);
  const right = at(uMid + 1);
  if (hasClearGableFace(t, left[0], gy, left[2], ox, oz)) {
    count += emitGableShutterWing(t, left, dir, 9.5, 15.8, prof, [left[0] + ox, gy, left[2] + oz]);
  }
  if (hasClearGableFace(t, right[0], gy, right[2], ox, oz)) {
    count += emitGableShutterWing(t, right, dir, 0.2, 6.5, prof, [
      right[0] + ox,
      gy,
      right[2] + oz,
    ]);
  }
  return count;
};

interface GableRun {
  readonly y: number;
  readonly u0: number;
  readonly u1: number;
}

const findGableRowRun = (
  t: TrimCtx,
  ax: boolean,
  fixed: number,
  uMin: number,
  uMax: number,
  y: number,
  dir: CardinalFacing,
): GableRun | null => {
  const [ox, oz] = OUTWARD[dir];
  let bestRow: GableRun | null = null;
  emitRuns(
    uMin,
    uMax + 1,
    (u) => hasClearGableFace(t, ax ? u : fixed, y, ax ? fixed : u, ox, oz),
    (u0, u1) => {
      if (u1 - u0 + 1 >= 3 && !bestRow) bestRow = { y, u0, u1 };
      return 0;
    },
  );
  return bestRow;
};

const findBestGableRun = (
  t: TrimCtx,
  r: StructureRoomMeta,
  dir: CardinalFacing,
): GableRun | null => {
  const { ax, fixed, uMin, uMax } = roomWallSpan(r, dir);
  if (hasOpeningInSpan(t.ctx.grid.openings, ax, fixed, uMin, uMax, r.to[1] + 1)) return null;
  let fallback: GableRun | null = null;
  for (let y = r.to[1] + 2; y < t.ctx.maxY - 1; y += 1) {
    const found = findGableRowRun(t, ax, fixed, uMin, uMax, y, dir);
    if (!found) continue;
    if (found.u1 - found.u0 + 1 >= 5) return found;
    if (!fallback) fallback = found;
  }
  return fallback;
};

const emitRoomGableDir = (
  t: TrimCtx,
  r: StructureRoomMeta,
  dir: CardinalFacing,
  prof: TrimProfile,
  seen: Set<number>,
): number => {
  const run = findBestGableRun(t, r, dir);
  if (!run) return 0;
  const { ax, fixed } = roomWallSpan(r, dir);
  const uMid = Math.floor((run.u0 + run.u1) / 2);
  const key = packVoxelKey(ax ? uMid : fixed, run.y, ax ? fixed : uMid);
  if (seen.has(key)) return 0;
  seen.add(key);
  return emitGableWindowAssembly(t, ax, fixed, run.y, uMid, dir, run.u1 - run.u0 + 1 >= 5, prof);
};

/** Emit multi-pane recessed & shuttered gable windows centered on unwindowed gable ends. */
export const emitGableWindows = (t: TrimCtx): number => {
  const seen = new Set<number>();
  let count = 0;
  for (const r of t.ctx.grid.rooms) {
    if (!r.enclosed || r.shape === 'octagon') continue;
    const prof = resolveRoomTrimProfile(t.ctx.grid, r.name, t.profile);
    for (const dir of CARDINALS) count += emitRoomGableDir(t, r, dir, prof, seen);
  }
  return count;
};
