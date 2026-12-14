import { scale3 } from '../../../math/vec3';
import type { CustomPropMount } from './types';
import type { IntVec3 } from '../../../project/structure/contract';
import {
  MIN_VANILLA_HEADROOM_BLOCKS,
  SUBVOXEL_UNITS_PER_BLOCK,
  type InteriorOpeningSpan,
  type InteriorRoomInput,
  type ClearanceBox,
} from './contract';
import {
  MAX_STEP_OVER_16,
  isInsideBounds,
  type InteriorBounds,
  type StructuralOccupancy,
} from './occupancy';
import {
  elevatedLevelKey,
  evaluateInteriorAccess,
  walkingSurfaceY,
  type InteriorAccessReport,
} from './facingAccess';
import { packCellKey } from '../tiles/voxelKey';
import { boxCellRange16, openingInwardCell } from './zoneRect';
import {
  boundsDepth,
  boundsWidth,
  buildElevatedReachable,
  cellIndex,
  collectBoxFloorSupports,
  labelRegions,
  rasterizeHeadroom,
  regionAt,
  resolveGroundSurfaces,
} from './solverPathLevel';

export { regionAt } from './solverPathLevel';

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
  /** Row-major walking surface height in blocks for ground, platform, and sunken cells. */
  readonly surface_y_b: Float64Array;
  /** Cells reachable from the room entry, ordered by z then x. */
  readonly clear_path_cells: readonly IntVec3[];
  readonly reachable: ReadonlySet<number>;
  /** Final-geometry reachable cell sets for elevated levels keyed by quantized y and zone. */
  readonly elevated_reachable: ReadonlyMap<string, ReadonlySet<number>>;
}

/**
 * Final walkability and clearance verdict for one room, rasterized and validated together.
 * Readers cannot supply a different set of boxes when validating the finished layout.
 */
export interface CirculationSnapshot extends CirculationGrid, ClearPathReport {}

const isWindow = (op: InteriorOpeningSpan): boolean =>
  op.kind === 'window' || op.kind === 'bay_window';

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

// Opening fixtures and architectural trim are permitted to line an aperture. Do
// not use the walkability exemption here: a wall-mounted niche or rack can leave
// the floor walkable while blocking the opening itself.
const isPermittedOpeningFixture = ({ fixture, layer }: ClearanceBox, window: boolean): boolean =>
  fixture === 'trim' ||
  fixture === 'grate' ||
  fixture === 'curtain' ||
  (window ? layer === 'translucent' || fixture === 'pane' : fixture === 'door');

const openingBlocked = (op: InteriorOpeningSpan, boxes: readonly ClearanceBox[]): boolean => {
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
    if (!window || box.fixture === 'overhead' || box.fixture === 'truss') return false;
    return ix >= bx0 && ix <= bx1 && iz >= bz0 && iz <= bz1;
  });
};

const countBlockedOpenings = (
  room: InteriorRoomInput,
  grid: CirculationGrid,
  boxes: readonly ClearanceBox[],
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
  finalBoxes: readonly ClearanceBox[],
): ClearPathReport => {
  const { clear_path_cells, elevated_reachable, reachable } = grid;
  const blocked = countBlockedOpenings(room, grid, finalBoxes);
  const blockedOpenings = blocked.doors.length + blocked.windows;
  const blockedStairs = room.volumes.filter(
    (v) =>
      v.kind === 'mezzanine' &&
      v.stair_at !== undefined &&
      (!reachable.has(packCellKey(...v.stair_at)) ||
        !elevated_reachable.get(elevatedLevelKey(walkingSurfaceY(room, v), v.id))?.size),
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
  boxes: readonly ClearanceBox[],
  mounts: readonly CustomPropMount[] = [],
): CirculationSnapshot => {
  const finalBoxes = mounts.length
    ? boxes.concat(
        mounts.flatMap((m) =>
          m.colliders.map((c) => ({
            from_16: scale3(c.from, SUBVOXEL_UNITS_PER_BLOCK),
            to_16: scale3(c.to, SUBVOXEL_UNITS_PER_BLOCK),
            collides: true,
          })),
        ),
      )
    : boxes;
  const { bounds, partitionCells } = structure;
  const extraSupports = collectBoxFloorSupports(finalBoxes, bounds);
  const surface_y_b = resolveGroundSurfaces(room, structure, extraSupports);
  const headroom_b = rasterizeHeadroom(structure, extraSupports, finalBoxes, surface_y_b);
  const regions = labelRegions(bounds, headroom_b, surface_y_b);
  const entryRegion = resolveEntryRegion(room, { bounds, regions });
  const clear_path_cells = collectRegionCells(bounds, regions, entryRegion);
  const reachable = new Set(clear_path_cells.map(([x, , z]) => packCellKey(x, z)));
  const grid: CirculationGrid = {
    bounds,
    partitionCells,
    gridSolids: structure.gridSolids,
    unsupportedFloor: structure.unsupportedFloor,
    floorSupports: structure.floorSupports,
    regions,
    headroom_b,
    surface_y_b,
    clear_path_cells,
    reachable,
    elevated_reachable: buildElevatedReachable(room, structure, extraSupports, finalBoxes),
  };
  return { ...grid, ...validateClearPath(room, grid, finalBoxes) };
};
