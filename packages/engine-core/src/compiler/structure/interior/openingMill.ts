import type { IntVec3 } from '../../../project/structure/contract';
import {
  SUBVOXEL_UNITS_PER_BLOCK,
  type InteriorOpeningSpan,
  type InteriorRoomInput,
  type InteriorStairSpan,
  type SubVoxelBoxIR,
} from './contract';
import { hashSeed01 } from './propsGeo';
import { classifyRoomFinishRole, type RoomFinishRole } from './roomProfile';
import {
  subvoxelBox as box,
  wallStripBox as strip,
  type TileTuple,
  type WallSpan,
} from './shellTrim';
import { packCellKey } from '../tiles/voxelKey';

const U = SUBVOXEL_UNITS_PER_BLOCK;

const emitWindowSillProps = (
  op: InteriorOpeningSpan,
  wc: WallSpan,
  u0: number,
  u1: number,
  sillTop: number,
  seed: number,
  out: SubVoxelBoxIR[],
): void => {
  if (u1 - u0 < 14) return;
  const pick = hashSeed01(seed, `sill:${op.id}`);
  const [px, tag] = [u0 + 3.2, 'molding_window_sill'];
  const add = (
    suf: string,
    s: readonly [number, number, number, number, number, number?],
    tile: string,
    layer: SubVoxelBoxIR['layer'] = 'opaque',
    tint?: string,
  ) => out.push(strip(`op_${op.id}_${suf}`, wc, s, tile, tag, layer, tint));
  if (pick < 0.45) {
    add('pot', [px, px + 2.4, sillTop, sillTop + 2.2, 2.6, 0.3], 'terracotta');
    add('hrb', [px + 0.3, px + 2.1, sillTop + 2.2, sillTop + 4.0, 2.4, 0.5], 'leaves');
  } else if (pick < 0.8) {
    add('cd', [px, px + 1.6, sillTop, sillTop + 2.0, 2.2, 0.4], 'plaster_cream');
    add(
      'fl',
      [px + 0.4, px + 1.2, sillTop + 2.0, sillTop + 3.1, 2.0, 0.6],
      'hearth_ember',
      'emissive',
      '#ffe680',
    );
  } else {
    add('mg', [px, px + 2.0, sillTop, sillTop + 2.4, 2.3, 0.4], 'terracotta');
  }
};

const emitWindowMillwork = (
  op: InteriorOpeningSpan,
  wc: WallSpan,
  p: TileTuple,
  role: RoomFinishRole,
  seed: number,
  out: SubVoxelBoxIR[],
): void => {
  const [u0, u1] = wc.alongX
    ? [op.from[0] * U, (op.to[0] + 1) * U]
    : [op.from[2] * U, (op.to[2] + 1) * U];
  const [y0, y1] = [op.from[1] * U, (op.to[1] + 1) * U];
  const trimTile = role === 'smithy' ? p[4] : p[2];
  // Deep projecting window sill ledge
  out.push(
    strip(
      `op_${op.id}_sill`,
      wc,
      [u0 - 1.4, u1 + 1.4, y0 - 1.6, y0 + 0.6, 2.8],
      trimTile,
      'molding_window',
    ),
    strip(
      `op_${op.id}_apron`,
      wc,
      [u0 - 0.8, u1 + 0.8, y0 - 2.8, y0 - 1.6, 1.4],
      p[2],
      'molding_window',
    ),
    // Side casing jambs & projecting header lintel
    strip(`op_${op.id}_jl`, wc, [u0 - 1.5, u0 + 0.3, y0, y1, 1.8], trimTile, 'molding_window'),
    strip(`op_${op.id}_jr`, wc, [u1 - 0.3, u1 + 1.5, y0, y1, 1.8], trimTile, 'molding_window'),
    strip(
      `op_${op.id}_hd`,
      wc,
      [u0 - 1.8, u1 + 1.8, y1 - 0.3, y1 + 1.8, 2.2],
      trimTile,
      'molding_window',
    ),
  );
  if (role !== 'barn' && role !== 'smithy' && role !== 'tent') {
    emitWindowSillProps(op, wc, u0, u1, y0 + 0.6, seed, out);
  }
};

const emitDoorMillwork = (
  op: InteriorOpeningSpan,
  wc: WallSpan,
  fy: number,
  p: TileTuple,
  role: RoomFinishRole,
  out: SubVoxelBoxIR[],
): void => {
  const [u0, u1] = wc.alongX
    ? [op.from[0] * U, (op.to[0] + 1) * U]
    : [op.from[2] * U, (op.to[2] + 1) * U];
  const [y0, y1] = [Math.max(fy, op.from[1] * U), (op.to[1] + 1) * U];
  const trimTile = role === 'smithy' ? p[4] : p[2];
  out.push(
    strip(`op_${op.id}_jl`, wc, [u0 - 1.8, u0 + 0.4, y0, y1, 1.9], trimTile, 'molding_door'),
    strip(`op_${op.id}_jr`, wc, [u1 - 0.4, u1 + 1.8, y0, y1, 1.9], trimTile, 'molding_door'),
    strip(
      `op_${op.id}_hd`,
      wc,
      [u0 - 2.2, u1 + 2.2, y1 - 0.2, y1 + 2.2, 2.4],
      trimTile,
      'molding_door',
    ),
  );
  if (op.kind === 'door') {
    // Raised threshold strip & subtle iron hinge straps
    out.push(strip(`op_${op.id}_thr`, wc, [u0, u1, fy, fy + 0.7, 2.6], p[4], 'molding_door'));
    const hingeU = op.hinge === 'right' ? u1 - 2.4 : u0 + 0.4;
    for (const [idx, hy] of [y0 + 6.0, y1 - 8.0].entries()) {
      out.push(
        strip(
          `op_${op.id}_hg${idx}`,
          wc,
          [hingeU, hingeU + 2.0, hy, hy + 1.0, 2.1, 1.5],
          'iron_flue',
          'molding_door',
        ),
      );
    }
  }
};

const isOpeningSkipped = (
  op: InteriorOpeningSpan,
  wc: WallSpan,
  wallSkipCells: ReadonlySet<number>,
): boolean => {
  const midU = wc.alongX
    ? Math.floor((op.from[0] + op.to[0]) * 0.5)
    : Math.floor((op.from[2] + op.to[2]) * 0.5);
  const fixedCell = wc.inward > 0 ? Math.floor(wc.fixed / U) : Math.floor(wc.fixed / U) - 1;
  return wallSkipCells.has(wc.alongX ? packCellKey(midU, fixedCell) : packCellKey(fixedCell, midU));
};

/** Emits deep interior window alcoves, sills, sill micro-props, and full doorway jambs/lintels/thresholds. */
export const emitOpeningMillwork = (
  walls: readonly WallSpan[],
  input: InteriorRoomInput,
  p: TileTuple,
  wallSkipCells: ReadonlySet<number>,
): readonly SubVoxelBoxIR[] => {
  const wallMap = new Map(walls.map((w) => [w.wall, w]));
  const [from, to] = [input.bounds_from, input.bounds_to];
  const area = Math.max(1, (to[0] - from[0] - 1) * (to[2] - from[2] - 1));
  const role = classifyRoomFinishRole(input.kind, input.room_id, input.room_palette, area);
  const fy = (from[1] + 1) * U;
  const out: SubVoxelBoxIR[] = [];
  for (const op of input.openings) {
    const wc = wallMap.get(op.wall);
    if (!wc || isOpeningSkipped(op, wc, wallSkipCells)) continue;
    if (op.kind === 'window' || op.kind === 'bay_window') {
      emitWindowMillwork(op, wc, p, role, input.seed, out);
    } else if (op.kind === 'door' || op.kind === 'arch') {
      emitDoorMillwork(op, wc, fy, p, role, out);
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
    const [x0, y0, z0] = [rx * U, ry * U, rz * U];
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

const emitUnderStairStorage = (
  stair: InteriorStairSpan,
  floorY: number,
  from: IntVec3,
  to: IntVec3,
  p: TileTuple,
  out: SubVoxelBoxIR[],
): void => {
  const blocked = new Set<number>();
  for (const c of [...stair.entry_cells, ...stair.exit_cells]) {
    blocked.add(packCellKey(c[0], c[2]));
  }
  const seen = new Set<number>();
  let placed = 0;
  for (const [sx, sy, sz] of stair.step_cells) {
    if (placed >= 2 || sy - floorY < 2) continue;
    if (sx <= from[0] || sx >= to[0] || sz <= from[2] || sz >= to[2]) continue;
    const key = packCellKey(sx, sz);
    if (blocked.has(key) || seen.has(key)) continue;
    seen.add(key);
    const [x0, y0, z0] = [sx * U, floorY * U, sz * U];
    if (placed === 0) {
      // Banded storage barrel & crate tucked cleanly under upper stair steps
      out.push(
        box(
          `st_st_${stair.id}_cr`,
          [x0 + 2.0, y0, z0 + 2.0, x0 + 13.5, y0 + 11.0, z0 + 13.5],
          p[1],
          'molding_stair_storage',
        ),
        box(
          `st_st_${stair.id}_bd`,
          [x0 + 1.8, y0 + 4.5, z0 + 1.8, x0 + 13.7, y0 + 5.6, z0 + 13.7],
          'iron_flue',
          'molding_stair_storage',
        ),
      );
    } else {
      // Neat stacked firewood logs under stair
      out.push(
        box(
          `st_st_${stair.id}_lg1`,
          [x0 + 2.5, y0, z0 + 2.5, x0 + 13.5, y0 + 5.0, z0 + 13.5],
          p[2],
          'molding_stair_storage',
        ),
        box(
          `st_st_${stair.id}_lg2`,
          [x0 + 3.5, y0 + 5.0, z0 + 3.5, x0 + 12.5, y0 + 9.2, z0 + 12.5],
          p[0],
          'molding_stair_storage',
        ),
      );
    }
    placed += 1;
  }
};

/** Emits interior staircase newel posts, balusters, handrail caps, and under-stair storage nooks. */
export const emitStaircaseMillwork = (
  input: InteriorRoomInput,
  p: TileTuple,
): readonly SubVoxelBoxIR[] => {
  const stairs = input.stairs ?? [];
  if (stairs.length === 0) return [];
  const floorY = input.bounds_from[1] + 1;
  const out: SubVoxelBoxIR[] = [];
  for (const stair of stairs) {
    emitStairNewelAndRail(stair, p, out);
    emitUnderStairStorage(stair, floorY, input.bounds_from, input.bounds_to, p, out);
  }
  return out;
};
