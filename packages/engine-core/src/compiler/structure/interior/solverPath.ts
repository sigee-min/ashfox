import type { IntVec3 } from '../../../project/structure/contract';
import {
  MIN_VANILLA_HEADROOM_BLOCKS,
  SUBVOXEL_UNITS_PER_BLOCK,
  type InteriorRoomInput,
  type PlayableInteriorHook,
  type SubVoxelBoxIR,
} from './contract';
import {
  MAX_STEP_OVER_16,
  isInsideBounds,
  isNonWalkObstacle,
  type InteriorBounds,
  type StructuralOccupancy,
} from './occupancy';
import { packCellKey } from '../tiles/voxelKey';
import { DIRS_4, boxCellRange16, openingInwardCell } from './zoneRect';

interface ClearPathReport {
  readonly clear_path_cells: readonly IntVec3[];
  readonly walkable_ratio: number;
  readonly min_headroom_b: number;
  readonly blocked_opening_count: number;
  readonly blocked_seat_count: number;
  readonly blocked_stair_count: number;
  readonly passed: boolean;
}

/**
 * Final walkability of one room: every emitted box rasterized once and flooded once.
 * Clearance validation, the circulation gates, and the semantic gates all read this snapshot.
 */
export interface CirculationSnapshot {
  readonly bounds: InteriorBounds;
  readonly partitionCells: ReadonlySet<number>;
  /** Row-major connected region id per interior cell; 0 is impassable. */
  readonly regions: Int32Array;
  /** Row-major free height in blocks above the floor per interior cell. */
  readonly headroom_b: Float64Array;
  /** Cells reachable from the room entry, ordered by z then x. */
  readonly clear_path_cells: readonly IntVec3[];
  readonly reachable: ReadonlySet<number>;
}

const boundsWidth = (b: InteriorBounds): number => Math.max(0, b.x1 - b.x0 + 1);
const boundsDepth = (b: InteriorBounds): number => Math.max(0, b.z1 - b.z0 + 1);
const cellIndex = (b: InteriorBounds, x: number, z: number): number =>
  (z - b.z0) * boundsWidth(b) + (x - b.x0);

/** Lowers headroom over each cell a box covers; a box inside standing height leaves none. */
const rasterizeBox = (box: SubVoxelBoxIR, b: InteriorBounds, headroom: Float64Array): void => {
  if (isNonWalkObstacle(box.semantic_tag ?? '')) return;
  const floor16 = b.floorY * SUBVOXEL_UNITS_PER_BLOCK;
  if (box.to_16[1] - floor16 <= MAX_STEP_OVER_16) return;
  const bottomB = (box.from_16[1] - floor16) / SUBVOXEL_UNITS_PER_BLOCK;
  const free = bottomB >= MIN_VANILLA_HEADROOM_BLOCKS ? bottomB : 0;
  const [bx0, bz0, bx1, bz1] = boxCellRange16(box);
  for (let z = Math.max(b.z0, bz0); z <= Math.min(b.z1, bz1); z += 1) {
    for (let x = Math.max(b.x0, bx0); x <= Math.min(b.x1, bx1); x += 1) {
      const i = cellIndex(b, x, z);
      headroom[i] = Math.min(headroom[i]!, free);
    }
  }
};

const rasterizeHeadroom = (
  structure: StructuralOccupancy,
  boxes: readonly SubVoxelBoxIR[],
): Float64Array => {
  const b = structure.bounds;
  const headroom = new Float64Array(boundsWidth(b) * boundsDepth(b)).fill(b.ceilY - b.floorY);
  for (const box of boxes) rasterizeBox(box, b, headroom);
  for (let z = b.z0; z <= b.z1; z += 1) {
    for (let x = b.x0; x <= b.x1; x += 1) {
      const k = packCellKey(x, z);
      if (structure.partitionCells.has(k) || structure.stairs.stepCells.has(k))
        headroom[cellIndex(b, x, z)] = 0;
    }
  }
  return headroom;
};

const floodRegion = (
  b: InteriorBounds,
  headroom: Float64Array,
  regions: Int32Array,
  start: number,
  id: number,
): void => {
  const w = boundsWidth(b);
  const queue = [start];
  regions[start] = id;
  for (let head = 0; head < queue.length; head += 1) {
    const cur = queue[head]!;
    const [x, z] = [b.x0 + (cur % w), b.z0 + Math.floor(cur / w)];
    for (const [dx, dz] of DIRS_4) {
      if (!isInsideBounds(b, x + dx, z + dz)) continue;
      const next = cellIndex(b, x + dx, z + dz);
      if (regions[next] !== 0 || headroom[next]! < MIN_VANILLA_HEADROOM_BLOCKS) continue;
      regions[next] = id;
      queue.push(next);
    }
  }
};

const labelRegions = (b: InteriorBounds, headroom: Float64Array): Int32Array => {
  const regions = new Int32Array(headroom.length);
  let nextId = 1;
  for (let i = 0; i < headroom.length; i += 1) {
    if (regions[i] !== 0 || headroom[i]! < MIN_VANILLA_HEADROOM_BLOCKS) continue;
    floodRegion(b, headroom, regions, i, nextId);
    nextId += 1;
  }
  return regions;
};

/** Connected region id of a cell; 0 when the cell is impassable or outside the room. */
export const regionAt = (
  grid: Pick<CirculationSnapshot, 'bounds' | 'regions'>,
  x: number,
  z: number,
): number => (isInsideBounds(grid.bounds, x, z) ? grid.regions[cellIndex(grid.bounds, x, z)]! : 0);

/** Region the player enters: first doorway, else first usable stair landing, else first cell. */
const resolveEntryRegion = (
  room: InteriorRoomInput,
  grid: Pick<CirculationSnapshot, 'bounds' | 'regions'>,
): number => {
  const entry = room.openings.find((o) => o.kind !== 'window' && o.kind !== 'bay_window');
  if (entry) {
    const [x, , z] = openingInwardCell(entry);
    return regionAt(grid, x, z);
  }
  for (const st of room.stairs ?? []) {
    for (const [x, y, z] of [...st.exit_cells, ...st.entry_cells]) {
      const region = y === grid.bounds.floorY ? regionAt(grid, x, z) : 0;
      if (region !== 0) return region;
    }
  }
  return grid.regions.find((id) => id !== 0) ?? 0;
};

const collectRegionCells = (
  b: InteriorBounds,
  regions: Int32Array,
  region: number,
): readonly IntVec3[] => {
  const cells: IntVec3[] = [];
  if (region === 0) return cells;
  const w = boundsWidth(b);
  regions.forEach((id, i) => {
    if (id === region) cells.push([b.x0 + (i % w), b.floorY, b.z0 + Math.floor(i / w)]);
  });
  return cells;
};

/** Rasterizes a room's final geometry and floods its reachable regions exactly once. */
export const buildCirculationSnapshot = (
  room: InteriorRoomInput,
  structure: StructuralOccupancy,
  finalBoxes: readonly SubVoxelBoxIR[],
): CirculationSnapshot => {
  const { bounds, partitionCells } = structure;
  const headroom_b = rasterizeHeadroom(structure, finalBoxes);
  const regions = labelRegions(bounds, headroom_b);
  const entryRegion = resolveEntryRegion(room, { bounds, regions });
  const clear_path_cells = collectRegionCells(bounds, regions, entryRegion);
  return {
    bounds,
    partitionCells,
    regions,
    headroom_b,
    clear_path_cells,
    reachable: new Set(clear_path_cells.map(([x, , z]) => packCellKey(x, z))),
  };
};

const countBlockedOpenings = (
  room: InteriorRoomInput,
  snapshot: CirculationSnapshot,
  boxes: readonly SubVoxelBoxIR[],
): number => {
  let blocked = 0;
  for (const op of room.openings) {
    const [ix, , iz] = openingInwardCell(op);
    if (op.kind === 'window' || op.kind === 'bay_window') {
      const sillY16 = op.from[1] * SUBVOXEL_UNITS_PER_BLOCK;
      const hit = boxes.some((b) => {
        if ((b.semantic_tag ?? '').startsWith('drapery:') || b.to_16[1] <= sillY16 + 6)
          return false;
        const [bx0, bz0, bx1, bz1] = boxCellRange16(b);
        return ix >= bx0 && ix <= bx1 && iz >= bz0 && iz <= bz1;
      });
      if (hit) blocked += 1;
    } else if (!snapshot.reachable.has(packCellKey(ix, iz))) {
      blocked += 1;
    }
  }
  return blocked;
};

const countBlockedSeats = (
  hooks: readonly PlayableInteriorHook[],
  reachable: ReadonlySet<number>,
): number => {
  let blocked = 0;
  for (const h of hooks) {
    if (h.kind !== 'sit' && h.kind !== 'station') continue;
    const sx = Math.floor(h.position[0]);
    const sz = Math.floor(h.position[2]);
    const ok =
      reachable.has(packCellKey(sx, sz)) ||
      DIRS_4.some(([dx, dz]) => reachable.has(packCellKey(sx + dx, sz + dz)));
    if (!ok) blocked += 1;
  }
  return blocked;
};

const minReachableHeadroom = (snapshot: CirculationSnapshot): number =>
  snapshot.clear_path_cells.length === 0
    ? 0
    : snapshot.clear_path_cells.reduce(
        (min, [x, , z]) => Math.min(min, snapshot.headroom_b[cellIndex(snapshot.bounds, x, z)]!),
        Number.POSITIVE_INFINITY,
      );

/** Validates clear_path connectivity, headroom >= 2, and zero blocked openings/stairs/seats. */
export const validateClearPath = (
  room: InteriorRoomInput,
  snapshot: CirculationSnapshot,
  finalBoxes: readonly SubVoxelBoxIR[],
  hooks: readonly PlayableInteriorHook[],
): ClearPathReport => {
  const { clear_path_cells, reachable } = snapshot;
  const blockedOpenings = countBlockedOpenings(room, snapshot, finalBoxes);
  const blockedStairs = room.volumes.filter(
    (v) =>
      v.kind === 'mezzanine' &&
      v.stair_at !== undefined &&
      !reachable.has(packCellKey(v.stair_at[0], v.stair_at[1])),
  ).length;
  const blockedSeats = countBlockedSeats(hooks, reachable);
  const finalHeadroom = minReachableHeadroom(snapshot);
  return {
    clear_path_cells,
    walkable_ratio: clear_path_cells.length / Math.max(1, snapshot.regions.length),
    min_headroom_b: finalHeadroom,
    blocked_opening_count: blockedOpenings,
    blocked_seat_count: blockedSeats,
    blocked_stair_count: blockedStairs,
    passed:
      blockedOpenings === 0 &&
      blockedSeats === 0 &&
      blockedStairs === 0 &&
      finalHeadroom >= MIN_VANILLA_HEADROOM_BLOCKS &&
      clear_path_cells.length > 0,
  };
};
