import type { IntVec3 } from '../../../project/structure/contract';
import {
  MIN_VANILLA_HEADROOM_BLOCKS,
  SUBVOXEL_UNITS_PER_BLOCK,
  type InteriorOpeningSpan,
  type InteriorRoomInput,
  type SubVoxelBoxIR,
} from './contract';
import {
  MAX_STEP_OVER_16,
  isInsideBounds,
  isNonWalkObstacle,
  type InteriorBounds,
  type StructuralOccupancy,
} from './occupancy';
import { evaluateInteriorAccess, type InteriorAccessReport } from './facingAccess';
import { packCellKey } from '../tiles/voxelKey';
import { DIRS_4, boxCellRange16, openingInwardCell } from './zoneRect';

interface ClearPathReport extends InteriorAccessReport {
  readonly walkable_ratio: number;
  readonly min_headroom_b: number;
  readonly comfortable_headroom_ratio: number;
  readonly blocked_opening_count: number;
  readonly blocked_door_count: number;
  readonly blocked_door_ids: readonly string[];
  readonly blocked_seat_count: number;
  readonly blocked_stair_count: number;
  readonly passed: boolean;
}

interface CirculationGrid extends Pick<
  StructuralOccupancy,
  'bounds' | 'partitionCells' | 'gridSolids' | 'unsupportedFloor' | 'floorSupports'
> {
  /** Row-major connected region id per interior cell; 0 is impassable. */
  readonly regions: Int32Array;
  /** Row-major free height in blocks above the floor per interior cell. */
  readonly headroom_b: Float64Array;
  /** Cells reachable from the room entry, ordered by z then x. */
  readonly clear_path_cells: readonly IntVec3[];
  readonly reachable: ReadonlySet<number>;
}

/**
 * Final walkability and clearance verdict for one room, rasterized and validated together.
 * Readers cannot supply a different set of boxes when validating the finished layout.
 */
export interface CirculationSnapshot extends CirculationGrid, ClearPathReport {}

const boundsWidth = (b: InteriorBounds): number => Math.max(0, b.x1 - b.x0 + 1);
const boundsDepth = (b: InteriorBounds): number => Math.max(0, b.z1 - b.z0 + 1);
const cellIndex = (b: InteriorBounds, x: number, z: number): number =>
  (z - b.z0) * boundsWidth(b) + (x - b.x0);

/** Decorative trim is not a clearance obstacle; a raised deck's actual soffit is. */
const isClearanceObstacle = (box: SubVoxelBoxIR): boolean => {
  const tag = box.semantic_tag ?? '';
  return tag === 'volume_mezzanine' || !isNonWalkObstacle(tag);
};

/** Retains actual free height, including sub-threshold clearance of impassable cells. */
const rasterizeBox = (box: SubVoxelBoxIR, b: InteriorBounds, headroom: Float64Array): void => {
  if (!isClearanceObstacle(box)) return;
  const floor16 = b.floorY * SUBVOXEL_UNITS_PER_BLOCK;
  if (box.to_16[1] - floor16 <= MAX_STEP_OVER_16) return;
  const bottomB = (box.from_16[1] - floor16) / SUBVOXEL_UNITS_PER_BLOCK;
  const free = Math.max(0, bottomB);
  const [bx0, bz0, bx1, bz1] = boxCellRange16(box);
  for (let z = Math.max(b.z0, bz0); z <= Math.min(b.z1, bz1); z += 1) {
    for (let x = Math.max(b.x0, bx0); x <= Math.min(b.x1, bx1); x += 1) {
      const i = cellIndex(b, x, z);
      headroom[i] = Math.min(headroom[i]!, free);
    }
  }
};

const rasterizeCellSolids = (
  spans: readonly { readonly y0: number; readonly y1: number }[] | undefined,
  floorY: number,
  current: number,
): number => {
  if (!spans) return current;
  let free = current;
  for (const { y0, y1 } of spans) {
    if (y1 <= floorY) continue;
    free = Math.min(free, Math.max(0, y0 - floorY));
  }
  return free;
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
      const idx = cellIndex(b, x, z);
      const k = packCellKey(x, z);
      if (
        !isInsideBounds(b, x, z) ||
        structure.unsupportedFloor.has(k) ||
        structure.partitionCells.has(k) ||
        structure.stairs.stepCells.has(k)
      ) {
        headroom[idx] = 0;
        continue;
      }
      headroom[idx] = rasterizeCellSolids(structure.gridSolids.get(k), b.floorY, headroom[idx]!);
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
  const entry = room.openings.find((o) => !isWindow(o));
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

const isWindow = (op: InteriorOpeningSpan): boolean =>
  op.kind === 'window' || op.kind === 'bay_window';

// Opening fixtures and architectural trim are permitted to line an aperture. Do
// not use the walkability exemption here: a wall-mounted niche or rack can leave
// the floor walkable while blocking the opening itself.
const OPENING_TRIM_PREFIXES = ['floor_', 'baseboard_', 'wainscot_', 'molding_', 'corner_post'];

const isPermittedOpeningFixture = (box: SubVoxelBoxIR, window: boolean): boolean => {
  const tag = box.semantic_tag ?? '';
  if (OPENING_TRIM_PREFIXES.some((prefix) => tag.startsWith(prefix))) return true;
  if (tag === 'drapery:curtains' || tag === 'drapery:noren') return true;
  return window
    ? box.layer === 'translucent' || tag.startsWith('window_pane_')
    : tag.startsWith('partition_door');
};

const openingBlocked = (op: InteriorOpeningSpan, boxes: readonly SubVoxelBoxIR[]): boolean => {
  const window = isWindow(op);
  const [ix, , iz] = openingInwardCell(op);
  const bottomY16 = op.from[1] * SUBVOXEL_UNITS_PER_BLOCK + (window ? 6 : MAX_STEP_OVER_16);
  const topY16 = (op.to[1] + 1) * SUBVOXEL_UNITS_PER_BLOCK;
  return boxes.some((box) => {
    if (isPermittedOpeningFixture(box, window)) return false;
    if (box.to_16[1] <= bottomY16 || box.from_16[1] >= topY16) return false;
    const [bx0, bz0, bx1, bz1] = boxCellRange16(box);
    const crossesAperture =
      bx0 <= op.to[0] && bx1 >= op.from[0] && bz0 <= op.to[2] && bz1 >= op.from[2];
    if (crossesAperture) return true;
    // Non-window threshold clearance is evaluated by the headroom raster.
    // Likewise, architectural overhead obstructs a window only when it
    // actually enters the aperture, not when it lines the adjacent ceiling.
    const tag = box.semantic_tag ?? '';
    if (!window || tag.startsWith('ceiling_') || tag.startsWith('truss_')) return false;
    return ix >= bx0 && ix <= bx1 && iz >= bz0 && iz <= bz1;
  });
};

const countBlockedOpenings = (
  room: InteriorRoomInput,
  grid: CirculationGrid,
  boxes: readonly SubVoxelBoxIR[],
): { readonly doors: readonly string[]; readonly windows: number } => {
  const doors: string[] = [];
  let windows = 0;
  for (const op of room.openings) {
    const geometryBlocked = openingBlocked(op, boxes);
    if (isWindow(op)) {
      if (geometryBlocked) windows += 1;
    } else {
      const [x, , z] = openingInwardCell(op);
      if (geometryBlocked || !grid.reachable.has(packCellKey(x, z))) doors.push(op.id);
    }
  }
  return { doors, windows };
};

const requiredClearanceCells = (room: InteriorRoomInput, floorY: number): readonly IntVec3[] => [
  ...room.openings.filter((op) => !isWindow(op)).map(openingInwardCell),
  ...(room.stairs ?? []).flatMap((s) =>
    [...s.entry_cells, ...s.exit_cells].filter((p) => p[1] === floorY),
  ),
  ...room.volumes.flatMap((v): readonly IntVec3[] =>
    v.kind === 'mezzanine' && v.stair_at ? [[v.stair_at[0], floorY, v.stair_at[1]]] : [],
  ),
];

const clearanceHeadroom = (
  room: InteriorRoomInput,
  grid: CirculationGrid,
): Pick<ClearPathReport, 'min_headroom_b' | 'comfortable_headroom_ratio'> => {
  const { bounds, headroom_b, clear_path_cells } = grid;
  let min = Number.POSITIVE_INFINITY;
  let comfortable = 0;
  const heightAt = ([x, , z]: IntVec3): number =>
    isInsideBounds(bounds, x, z) ? headroom_b[cellIndex(bounds, x, z)]! : 0;
  for (const cell of clear_path_cells) {
    const height = heightAt(cell);
    min = Math.min(min, height);
    if (height >= 3) comfortable += 1;
  }
  // Required thresholds also affect the physical minimum, even when unreachable.
  for (const cell of requiredClearanceCells(room, bounds.floorY)) {
    min = Math.min(min, heightAt(cell));
  }
  return {
    min_headroom_b: Number.isFinite(min) ? min : 0,
    comfortable_headroom_ratio: comfortable / Math.max(1, clear_path_cells.length),
  };
};

const countInteriorCells = (b: InteriorBounds): number => {
  if (b.shape !== 'octagon') return boundsWidth(b) * boundsDepth(b);
  let count = 0;
  for (let z = b.z0; z <= b.z1; z += 1) {
    for (let x = b.x0; x <= b.x1; x += 1) {
      if (isInsideBounds(b, x, z)) count += 1;
    }
  }
  return count;
};

const validateClearPath = (
  room: InteriorRoomInput,
  grid: CirculationGrid,
  finalBoxes: readonly SubVoxelBoxIR[],
): ClearPathReport => {
  const { clear_path_cells, reachable } = grid;
  const blocked = countBlockedOpenings(room, grid, finalBoxes);
  const blockedOpenings = blocked.doors.length + blocked.windows;
  const blockedStairs = room.volumes.filter(
    (v) =>
      v.kind === 'mezzanine' &&
      v.stair_at !== undefined &&
      !reachable.has(packCellKey(v.stair_at[0], v.stair_at[1])),
  ).length;
  const access = evaluateInteriorAccess(room, grid);
  const blockedSeats =
    access.blocked_seat_ids.length +
    access.blocked_station_ids.length +
    access.blocked_story_ids.length;
  const headroom = clearanceHeadroom(room, grid);
  return {
    walkable_ratio: clear_path_cells.length / Math.max(1, countInteriorCells(grid.bounds)),
    ...headroom,
    blocked_opening_count: blockedOpenings,
    blocked_door_count: blocked.doors.length,
    blocked_door_ids: blocked.doors,
    ...access,
    blocked_seat_count: blockedSeats,
    blocked_stair_count: blockedStairs,
    passed:
      blockedOpenings === 0 &&
      blockedSeats === 0 &&
      blockedStairs === 0 &&
      headroom.min_headroom_b >= MIN_VANILLA_HEADROOM_BLOCKS &&
      clear_path_cells.length > 0,
  };
};

/** Rasterizes and floods the final geometry, then seals its clearance verdict with the grid. */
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
  const grid: CirculationGrid = {
    bounds,
    partitionCells,
    gridSolids: structure.gridSolids,
    unsupportedFloor: structure.unsupportedFloor,
    floorSupports: structure.floorSupports,
    regions,
    headroom_b,
    clear_path_cells,
    reachable: new Set(clear_path_cells.map(([x, , z]) => packCellKey(x, z))),
  };
  return { ...grid, ...validateClearPath(room, grid, finalBoxes) };
};
