import { SUBVOXEL_UNITS_PER_BLOCK } from '../contract';
import { box, type ClippedOpening, strip, type TileTuple, type WallSpan } from './shellTypes';
import {
  collectUnreservedWallRuns,
  isOpeningAt,
  isWallCellReserved,
  isWallSpanUnreserved,
  openingVerticalSpan,
  openingWallCellSpan,
  wallCellKey,
} from './shellTrim';
import type { CardinalFacing, IntVec3 } from '../../../project/structure/contract';
import {
  type InteriorStairSpan,
  type InteriorVolumeSpec,
  type InteriorOpeningSpan,
  type InteriorRoomInput,
  type SubVoxelBoxIR,
} from '../contract';

const resolveClippedOpening = (
  op: InteriorOpeningSpan,
  wc: WallSpan,
  wallSkipCells: ReadonlySet<number>,
): ClippedOpening | null => {
  const [opU0, opU1] = openingWallCellSpan(op, wc.alongX);
  const runs = collectUnreservedWallRuns(wc, opU0, opU1, wallSkipCells);
  if (runs.length === 0) return null;
  return {
    opU0,
    opU1,
    runs,
    leftOverhangClear: !isWallCellReserved(wc, opU0 - 1, wallSkipCells),
    rightOverhangClear: !isWallCellReserved(wc, opU1 + 1, wallSkipCells),
  };
};

const emitRunStrips = (
  baseId: string,
  wc: WallSpan,
  clipped: ClippedOpening,
  overhang: number,
  y0: number,
  y1: number,
  depth: number,
  tile: string,
  tag: string,
  out: SubVoxelBoxIR[],
): void => {
  const { opU0, opU1, runs, leftOverhangClear, rightOverhangClear } = clipped;
  for (const [idx, [r0, r1]] of runs.entries()) {
    const a = r0 * SUBVOXEL_UNITS_PER_BLOCK - (r0 === opU0 && leftOverhangClear ? overhang : 0);
    const b =
      (r1 + 1) * SUBVOXEL_UNITS_PER_BLOCK + (r1 === opU1 && rightOverhangClear ? overhang : 0);
    const id = runs.length === 1 ? baseId : `${baseId}_${idx}`;
    out.push(strip(id, wc, [a, b, y0, y1, depth], tile, tag));
  }
};

const emitOpeningJambs = (
  op: InteriorOpeningSpan,
  wc: WallSpan,
  clipped: ClippedOpening,
  outer: number,
  inner: number,
  y0: number,
  y1: number,
  depth: number,
  tile: string,
  tag: string,
  out: SubVoxelBoxIR[],
): void => {
  const { opU0, opU1, runs, leftOverhangClear, rightOverhangClear } = clipped;
  const first = runs[0];
  if (first && first[0] === opU0) {
    const u0 = opU0 * SUBVOXEL_UNITS_PER_BLOCK;
    const a = leftOverhangClear ? u0 - outer : u0;
    out.push(strip(`op_${op.id}_jl`, wc, [a, u0 + inner, y0, y1, depth], tile, tag));
  }
  const last = runs[runs.length - 1];
  if (last && last[1] === opU1) {
    const u1 = (opU1 + 1) * SUBVOXEL_UNITS_PER_BLOCK;
    const b = rightOverhangClear ? u1 + outer : u1;
    out.push(strip(`op_${op.id}_jr`, wc, [u1 - inner, b, y0, y1, depth], tile, tag));
  }
};

const emitWindowMillwork = (
  op: InteriorOpeningSpan,
  wc: WallSpan,
  clipped: ClippedOpening,
  p: TileTuple,
  finish: NonNullable<InteriorRoomInput['program']>['finish'],
  out: SubVoxelBoxIR[],
): void => {
  const [y0, y1] = openingVerticalSpan(op);
  const trimTile = finish?.plinth_trim ? p[4] : p[2];
  // Deep projecting window sill ledge & apron
  emitRunStrips(
    `op_${op.id}_sill`,
    wc,
    clipped,
    1.4,
    y0 - 1.6,
    y0 + 0.6,
    2.8,
    trimTile,
    'molding_window',
    out,
  );
  emitRunStrips(
    `op_${op.id}_apron`,
    wc,
    clipped,
    0.8,
    y0 - 2.8,
    y0 - 1.6,
    1.4,
    p[2],
    'molding_window',
    out,
  );
  // Side casing jambs & projecting header lintel
  emitOpeningJambs(op, wc, clipped, 1.5, 0.3, y0, y1, 1.8, trimTile, 'molding_window', out);
  emitRunStrips(
    `op_${op.id}_hd`,
    wc,
    clipped,
    1.8,
    y1 - 0.3,
    y1 + 1.8,
    2.2,
    trimTile,
    'molding_window',
    out,
  );
};

const emitDoorMillwork = (
  op: InteriorOpeningSpan,
  wc: WallSpan,
  clipped: ClippedOpening,
  fy: number,
  p: TileTuple,
  metalTile: string,
  finish: NonNullable<InteriorRoomInput['program']>['finish'],
  wallSkipCells: ReadonlySet<number>,
  out: SubVoxelBoxIR[],
): void => {
  const [y0, y1] = openingVerticalSpan(op, fy);
  const trimTile = finish?.plinth_trim ? p[4] : p[2];
  emitOpeningJambs(op, wc, clipped, 1.8, 0.4, y0, y1, 1.9, trimTile, 'molding_door', out);
  emitRunStrips(
    `op_${op.id}_hd`,
    wc,
    clipped,
    2.2,
    y1 - 0.2,
    y1 + 2.2,
    2.4,
    trimTile,
    'molding_door',
    out,
  );
  if (op.kind === 'door') {
    // Raised threshold strip & hinge hardware
    emitRunStrips(`op_${op.id}_thr`, wc, clipped, 0, fy, fy + 0.7, 2.6, p[4], 'molding_door', out);
    const u0 = clipped.opU0 * SUBVOXEL_UNITS_PER_BLOCK;
    const u1 = (clipped.opU1 + 1) * SUBVOXEL_UNITS_PER_BLOCK;
    const hingeU = op.hinge === 'right' ? u1 - 2.4 : u0 + 0.4;
    if (isWallSpanUnreserved(wc, hingeU, hingeU + 2.0, wallSkipCells)) {
      for (const [idx, hy] of [y0 + 6.0, y1 - 8.0].entries()) {
        out.push(
          strip(
            `op_${op.id}_hg${idx}`,
            wc,
            [hingeU, hingeU + 2.0, hy, hy + 1.0, 2.1, 1.5],
            metalTile,
            'molding_door',
          ),
        );
      }
    }
  }
};

/** Emits interior window sills/jambs/headers and doorway jambs/lintels/thresholds/hinges. */
export const emitOpeningMillwork = (
  walls: readonly WallSpan[],
  input: InteriorRoomInput,
  p: TileTuple,
  metalTile: string,
  wallSkipCells: ReadonlySet<number>,
): readonly SubVoxelBoxIR[] => {
  const wallMap = new Map(walls.map((w) => [w.wall, w]));
  const finish = input.program?.finish;
  const fy = (input.bounds_from[1] + 1) * SUBVOXEL_UNITS_PER_BLOCK;
  const out: SubVoxelBoxIR[] = [];
  for (const op of input.openings) {
    const wc = wallMap.get(op.wall);
    if (!wc) continue;
    const clipped = resolveClippedOpening(op, wc, wallSkipCells);
    if (!clipped) continue;
    if (op.kind === 'window' || op.kind === 'bay_window') {
      emitWindowMillwork(op, wc, clipped, p, finish, out);
    } else if (op.kind === 'door' || op.kind === 'arch') {
      emitDoorMillwork(op, wc, clipped, fy, p, metalTile, finish, wallSkipCells, out);
    }
  }
  return out;
};

const emitStairNewelAndRail = (
  stair: InteriorStairSpan,
  p: TileTuple,
  out: SubVoxelBoxIR[],
): void => {
  const rails = stair.rail_cells ?? [];
  if (rails.length === 0) return;
  for (let i = 0; i < rails.length; i += 1) {
    const [rx, ry, rz] = rails[i]!;
    const [x0, y0, z0] = [
      rx * SUBVOXEL_UNITS_PER_BLOCK,
      ry * SUBVOXEL_UNITS_PER_BLOCK,
      rz * SUBVOXEL_UNITS_PER_BLOCK,
    ];
    const isEnd = i === 0 || i === rails.length - 1;
    if (isEnd) {
      // Turned timber newel post with chamfered finial cap
      out.push(
        box(
          `st_nw_${stair.id}_${i}`,
          [x0 + 6.2, y0, z0 + 6.2, x0 + 9.8, y0 + 15.5, z0 + 9.8],
          p[2],
          'molding_stair',
        ),
        box(
          `st_nc_${stair.id}_${i}`,
          [x0 + 5.6, y0 + 15.5, z0 + 5.6, x0 + 10.4, y0 + 17.2, z0 + 10.4],
          p[2],
          'molding_stair',
        ),
      );
    } else {
      // Slatted balusters & handrail cap
      out.push(
        box(
          `st_bl_${stair.id}_${i}`,
          [x0 + 7.0, y0, z0 + 7.0, x0 + 9.0, y0 + 13.5, z0 + 9.0],
          p[0],
          'molding_stair',
        ),
        box(
          `st_hr_${stair.id}_${i}`,
          [x0 + 5.8, y0 + 13.5, z0 + 5.8, x0 + 10.2, y0 + 15.0, z0 + 10.2],
          p[2],
          'molding_stair',
        ),
      );
    }
  }
};

/** Emits interior staircase newel posts, balusters, and handrail caps. */
export const emitStaircaseMillwork = (
  input: InteriorRoomInput,
  p: TileTuple,
): readonly SubVoxelBoxIR[] => {
  const stairs = input.stairs ?? [];
  if (stairs.length === 0) return [];
  const out: SubVoxelBoxIR[] = [];
  for (const stair of stairs) emitStairNewelAndRail(stair, p, out);
  return out;
};

const isVolumeBlockedWallCell = (
  volumes: readonly InteriorVolumeSpec[],
  from: IntVec3,
  wall: CardinalFacing,
  u: number,
): boolean => {
  const ax = wall === 'north' || wall === 'south';
  const baseU = (ax ? from[0] : from[2]) + 1;
  return volumes.some((v) => {
    if (v.kind === 'alcove' && v.wall === wall) {
      return u >= baseU + v.at_u && u < baseU + v.at_u + v.width_b;
    }
    return v.kind === 'mezzanine' && v.on === wall;
  });
};

export const isWallCellFree = (
  wc: WallSpan,
  u: number,
  input: InteriorRoomInput,
  wallSkipCells: ReadonlySet<number>,
  used: ReadonlySet<number>,
): boolean => {
  if (u < wc.uMin + 1 || u > wc.uMax - 1 || used.has(u)) return false;
  if (wallSkipCells.has(wallCellKey(wc, u))) return false;
  if (isOpeningAt(input.openings, wc.wall, u, input.bounds_from[1] + 1, input.bounds_to[1] - 1)) {
    return false;
  }
  return !isVolumeBlockedWallCell(input.volumes, input.bounds_from, wc.wall, u);
};
