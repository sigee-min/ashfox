import { boxCellRange16 } from './propFootprint';
import { openingInwardCell } from './zoneMask';
import { SUBVOXEL_UNITS_PER_BLOCK } from '../contract';
import { type ReadonlyOccupiedMap, rectToFootprint, resolvePlatformRect } from './shellTypes';
import { walkingSurfaceY } from './propFootprint';
import { type InteriorBounds, type StructuralOccupancy } from './shellTypes';
import {
  boundsDepth,
  boundsWidth,
  cellIndex,
  collectBoxFloorSupports,
  collectElevatedLevel,
  hasSurfaceSupport,
  isWindowOpening,
  labelRegions,
  rasterizeLevelHeadroom,
  regionAt,
  STEP_TOLERANCE_B,
} from './circulation';
import {
  elevatedLevelKey,
  evaluateInteriorAccess,
  FacingIndex,
  type InteriorAccessReport,
  propAccessY,
  storyAccessSurface,
} from './facingSolver';
import { isInsideBounds, MAX_STEP_OVER_16 } from './occupancy';
import { mountBoxes } from './support';
import { type IntVec3 } from '../../../project/structure/contract';
import {
  type ClearanceBox,
  type CustomPropMount,
  type InteriorOpeningSpan,
  type InteriorRoomInput,
  MIN_VANILLA_HEADROOM_BLOCKS,
} from '../contract';
import { packCellKey } from '../tiles';

const buildElevatedReachable = (
  room: InteriorRoomInput,
  s: StructuralOccupancy,
  extra: ReadonlyOccupiedMap,
  boxes: readonly ClearanceBox[],
): ReadonlyMap<string, ReadonlySet<number>> => {
  const out = new Map<string, ReadonlySet<number>>();
  const visit = (y: number, zoneId?: string): void => {
    if (Math.abs(y - s.bounds.floorY) <= STEP_TOLERANCE_B) return;
    const key = elevatedLevelKey(y, zoneId);
    if (!out.has(key)) out.set(key, collectElevatedLevel(room, s, extra, boxes, y, zoneId));
  };
  for (const v of room.volumes) {
    if (v.kind !== 'mezzanine') continue;
    const y = walkingSurfaceY(room, v);
    visit(y, v.id);
    visit(y);
  }
  for (const p of room.props ?? []) {
    visit(p.at[1], p.zone_id);
    visit(propAccessY(room, p), p.zone_id);
  }
  for (const story of room.stories ?? []) {
    const { y, zoneId } = storyAccessSurface(room, story.on_target);
    visit(y, zoneId);
  }
  return out;
};

const resolveEntryRegion = (
  room: InteriorRoomInput,
  grid: { readonly bounds: InteriorBounds; readonly regions: Int32Array },
): number => {
  const entry = room.openings.find((o) => !isWindowOpening(o));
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

const openingBlocked = (op: InteriorOpeningSpan, boxes: readonly ClearanceBox[]): boolean => {
  const window = isWindowOpening(op);
  const [ix, , iz] = openingInwardCell(op);
  const bottomY16 = op.from[1] * SUBVOXEL_UNITS_PER_BLOCK + (window ? 6 : MAX_STEP_OVER_16);
  const topY16 = (op.to[1] + 1) * SUBVOXEL_UNITS_PER_BLOCK;
  return boxes.some((box) => {
    const permitted =
      box.fixture === 'trim' ||
      box.fixture === 'grate' ||
      box.fixture === 'curtain' ||
      (window ? box.layer === 'translucent' || box.fixture === 'pane' : box.fixture === 'door');
    if (permitted || box.to_16[1] <= bottomY16 || box.from_16[1] >= topY16) return false;
    const [bx0, bz0, bx1, bz1] = boxCellRange16(box);
    if (bx0 <= op.to[0] && bx1 >= op.from[0] && bz0 <= op.to[2] && bz1 >= op.from[2]) return true;
    if (!window || box.fixture === 'overhead' || box.fixture === 'truss') return false;
    return ix >= bx0 && ix <= bx1 && iz >= bz0 && iz <= bz1;
  });
};

const countBlockedOpenings = (
  room: InteriorRoomInput,
  reachable: ReadonlySet<number>,
  finalBoxes: readonly ClearanceBox[],
) => {
  const doors: string[] = [];
  let windows = 0;
  for (const op of room.openings) {
    const geometryBlocked = openingBlocked(op, finalBoxes);
    if (isWindowOpening(op)) {
      if (geometryBlocked) windows += 1;
    } else {
      const [x, , z] = openingInwardCell(op);
      if (geometryBlocked || !reachable.has(packCellKey(x, z))) doors.push(op.id);
    }
  }
  return { doors, windows };
};

const computeClearanceHeadroom = (room: InteriorRoomInput, grid: CirculationGrid) => {
  const { bounds: b, headroom_b, clear_path_cells } = grid;
  const heightAt = ([x, , z]: IntVec3): number =>
    isInsideBounds(b, x, z) ? headroom_b[cellIndex(b, x, z)]! : 0;
  let min = Number.POSITIVE_INFINITY;
  let comfortable = 0;
  for (const cell of clear_path_cells) {
    const h = heightAt(cell);
    min = Math.min(min, h);
    if (h >= 3) comfortable += 1;
  }
  const required: IntVec3[] = [
    ...room.openings.filter((op) => !isWindowOpening(op)).map(openingInwardCell),
    ...(room.stairs ?? []).flatMap((s) =>
      [...s.entry_cells, ...s.exit_cells].filter((p) => p[1] === b.floorY),
    ),
    ...room.volumes.flatMap((v): readonly IntVec3[] =>
      v.kind === 'mezzanine' && v.stair_at ? [[v.stair_at[0], b.floorY, v.stair_at[1]]] : [],
    ),
  ];
  for (const cell of required) min = Math.min(min, heightAt(cell));
  return {
    min_headroom_b: Number.isFinite(min) ? min : 0,
    comfortable_headroom_ratio: comfortable / Math.max(1, clear_path_cells.length),
  };
};

const countInteriorCells = (b: InteriorBounds): number => {
  if (b.shape !== 'octagon') return boundsWidth(b) * boundsDepth(b);
  let count = 0;
  for (let z = b.z0; z <= b.z1; z += 1)
    for (let x = b.x0; x <= b.x1; x += 1) if (isInsideBounds(b, x, z)) count += 1;
  return count;
};

const validateClearPath = (
  room: InteriorRoomInput,
  grid: CirculationGrid,
  finalBoxes: readonly ClearanceBox[],
): ClearPathReport => {
  const { clear_path_cells, elevated_reachable, reachable } = grid;
  const { doors, windows } = countBlockedOpenings(room, reachable, finalBoxes);
  const blockedOpenings = doors.length + windows;
  const blockedStairs = room.volumes.filter(
    (v) =>
      v.kind === 'mezzanine' &&
      v.stair_at !== undefined &&
      (!reachable.has(packCellKey(...v.stair_at)) ||
        !elevated_reachable.get(elevatedLevelKey(walkingSurfaceY(room, v), v.id))?.size),
  ).length;
  const access = evaluateInteriorAccess({
    env: { room, ...grid },
    props: room.props ?? [],
    index: grid.propIndex,
    reachable,
    surface_y_b: grid.surface_y_b,
    elevated_reachable,
  });
  const blockedSeats =
    access.blocked_seat_ids.length +
    access.blocked_station_ids.length +
    access.blocked_story_ids.length;
  const headroom = computeClearanceHeadroom(room, grid);
  return {
    walkable_ratio: clear_path_cells.length / Math.max(1, countInteriorCells(grid.bounds)),
    ...headroom,
    blocked_opening_count: blockedOpenings,
    blocked_door_count: doors.length,
    blocked_door_ids: doors,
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

const resolveGroundSurfaces = (
  room: InteriorRoomInput,
  s: StructuralOccupancy,
  extra: ReadonlyOccupiedMap,
): Float64Array => {
  const b = s.bounds;
  const surfaces = new Float64Array(boundsWidth(b) * boundsDepth(b)).fill(b.floorY);
  for (const vol of room.volumes) {
    if (vol.kind !== 'platform' && vol.kind !== 'sunken') continue;
    const rect = rectToFootprint(resolvePlatformRect(room, vol));
    const volY = walkingSurfaceY(room, vol);
    for (let z = Math.max(b.z0, rect.z0); z <= Math.min(b.z1, rect.z1); z += 1)
      for (let x = Math.max(b.x0, rect.x0); x <= Math.min(b.x1, rect.x1); x += 1)
        if (hasSurfaceSupport(s, extra, x, volY, z)) surfaces[cellIndex(b, x, z)] = volY;
  }
  return surfaces;
};

/** Rasterizes and floods the final geometry, then seals its clearance verdict with the grid. */
export const buildCirculationSnapshot = (
  room: InteriorRoomInput,
  structure: StructuralOccupancy,
  boxes: readonly ClearanceBox[],
  mounts: readonly CustomPropMount[] = [],
): CirculationSnapshot => {
  const finalBoxes = mounts.length ? boxes.concat(mountBoxes(mounts)) : boxes;
  const { bounds: b, partitionCells } = structure;
  const extraSupports = collectBoxFloorSupports(finalBoxes, b);
  const surface_y_b = resolveGroundSurfaces(room, structure, extraSupports);
  const headroom_b = rasterizeLevelHeadroom(
    structure,
    extraSupports,
    finalBoxes,
    b,
    (i) => surface_y_b[i]!,
    true,
  );
  const regions = labelRegions(b, headroom_b, surface_y_b);
  const entryRegion = resolveEntryRegion(room, { bounds: b, regions });
  const w = boundsWidth(b);
  const clear_path_cells: IntVec3[] = [];
  if (entryRegion !== 0) {
    regions.forEach((id, i) => {
      if (id === entryRegion)
        clear_path_cells.push([b.x0 + (i % w), b.floorY, b.z0 + Math.floor(i / w)]);
    });
  }
  const reachable = new Set(clear_path_cells.map(([x, , z]) => packCellKey(x, z)));
  const grid: CirculationGrid = {
    bounds: b,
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
    propIndex: new FacingIndex(room.props),
  };
  return { ...grid, ...validateClearPath(room, grid, finalBoxes) };
};

export interface ClearPathReport extends InteriorAccessReport {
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

export interface CirculationGrid extends Pick<
  StructuralOccupancy,
  'bounds' | 'partitionCells' | 'gridSolids' | 'unsupportedFloor' | 'floorSupports'
> {
  readonly regions: Int32Array;
  readonly headroom_b: Float64Array;
  readonly surface_y_b: Float64Array;
  readonly clear_path_cells: readonly IntVec3[];
  readonly reachable: ReadonlySet<number>;
  readonly elevated_reachable: ReadonlyMap<string, ReadonlySet<number>>;
  readonly propIndex: FacingIndex;
}

export interface CirculationSnapshot extends CirculationGrid, ClearPathReport {}
