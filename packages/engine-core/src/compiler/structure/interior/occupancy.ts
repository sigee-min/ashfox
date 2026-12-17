import type { CardinalFacing, IntVec3 } from '../../../project/structure/contract';
import type { StructureRoomMeta } from '../contract';
import type { GridOccupancyQuery } from '../meta/blockPhysics';
import { classifyFootprintCell } from '../ops/octagon';
import { packCellKey } from '../tiles/voxelKey';
import {
  MIN_VANILLA_HEADROOM_BLOCKS,
  SUBVOXEL_UNITS_PER_BLOCK,
  type ClearanceBox,
  type InteriorPropSpec,
  type InteriorRoomInput,
  type InteriorStairSpan,
  type PartitionVolumeSpec,
  type SubVoxelBoxIR,
} from './contract';
import { propCellRect, propFootprintCoords, snapRotateFacing } from './propFootprint';
import {
  addOccupied,
  boxCellRange16,
  collectDoorClearZones,
  collectWindowZones,
  isCellBlockedAt,
  propSpanY,
  resolveMezzanineYOffset,
  resolvePartitionSpan,
  type CellSpan,
  type OccupiedMap,
  type ReadonlyOccupiedMap,
  type ZoneFootprint,
} from './zoneRect';

/** Inclusive walkable cell bounds of a room plus its floor, slab, ceiling, and footprint shape. */
export interface InteriorBounds {
  readonly x0: number;
  readonly x1: number;
  readonly z0: number;
  readonly z1: number;
  readonly floorY: number;
  readonly slabY: number;
  readonly ceilY: number;
  readonly shape?: StructureRoomMeta['shape'];
}

interface StructuralOccupancyGrid {
  readonly physics: GridOccupancyQuery;
  readonly shape?: StructureRoomMeta['shape'];
}

interface StairMasks {
  /** Columns filled by staircase steps; never walkable on this floor. */
  readonly stepCells: ReadonlySet<number>;
  /** Step columns plus mezzanine stair feet; kept free of floor trim and corridors. */
  readonly shaftCells: ReadonlySet<number>;
  /** Columns whose ceiling stays open above a climbing staircase. */
  readonly headroomCells: ReadonlySet<number>;
  /** Floor-level entry and exit landings. */
  readonly landingCells: ReadonlySet<number>;
}

/**
 * Structural occupancy of one room (walls, openings, stairs, sculpted volumes), resolved once
 * before any trim, decor, corridor, or furniture that has to avoid it.
 */
export interface StructuralOccupancy {
  readonly bounds: InteriorBounds;
  readonly volumeBoxes: readonly SubVoxelBoxIR[];
  readonly shellBoxes: readonly SubVoxelBoxIR[];
  readonly stairs: StairMasks;
  readonly partitionCells: ReadonlySet<number>;
  readonly solids: ReadonlyOccupiedMap;
  /** Real voxel collision spans, distinct from the synthetic keep-clear and trim spans. */
  readonly gridSolids: ReadonlyOccupiedMap;
  readonly solidAt: GridOccupancyQuery['solidAt'];
  readonly unsupportedFloor: ReadonlySet<number>;
  readonly ceilingSupports: ReadonlySet<number>;
  readonly floorSupports: ReadonlyOccupiedMap;
  readonly doorClear: ReadonlyOccupiedMap;
  readonly windowClear: ReadonlyOccupiedMap;
  readonly stairClear: ReadonlyOccupiedMap;
}

/** Boxes whose top is at most this far above their base can be stepped over. */
export const MAX_STEP_OVER_16 = 3.5;

export const isPassable = (p: InteriorPropSpec): boolean =>
  p.profile?.collision === 'none' || p.profile?.collision === 'flat';

export const isClearanceObstacle = ({ collides, fixture }: ClearanceBox): boolean =>
  fixture === 'overhead' ||
  fixture === 'story' ||
  (collides && fixture !== 'platform' && fixture !== 'edge' && fixture !== 'rail');

export const isRaisedFloor = ({ fixture }: ClearanceBox): boolean =>
  fixture === 'deck' || fixture === 'platform';

const resolveInteriorBounds = (
  room: InteriorRoomInput,
  shape?: StructureRoomMeta['shape'],
): InteriorBounds => ({
  x0: room.bounds_from[0] + 1,
  x1: room.bounds_to[0] - 1,
  z0: room.bounds_from[2] + 1,
  z1: room.bounds_to[2] - 1,
  floorY: room.bounds_from[1] + 1,
  slabY: room.bounds_from[1],
  ceilY: room.bounds_to[1],
  ...(shape ? { shape } : {}),
});

export const isInsideBounds = (b: InteriorBounds, x: number, z: number): boolean => {
  if (x < b.x0 || x > b.x1 || z < b.z0 || z > b.z1) return false;
  if (b.shape !== 'octagon') return true;
  return (
    classifyFootprintCell(
      x,
      z,
      [b.x0 - 1, b.slabY, b.z0 - 1],
      [b.x1 + 1, b.ceilY, b.z1 + 1],
      b.shape,
    ) === 'interior'
  );
};

const reachesSlabFromBelow = (b: InteriorBounds, y: number): boolean =>
  y <= b.slabY && y + 3 >= b.slabY;

const addStairSpanMasks = (
  st: InteriorStairSpan,
  b: InteriorBounds,
  step: Set<number>,
  headroom: Set<number>,
  landing: Set<number>,
): void => {
  for (const [x, y, z] of st.step_cells) {
    const k = packCellKey(x, z);
    const below = reachesSlabFromBelow(b, y);
    if ((y >= b.floorY && y <= b.floorY + 2) || below) step.add(k);
    if (isInsideBounds(b, x, z) && ((y >= b.slabY && y <= b.ceilY) || below)) headroom.add(k);
  }
  for (const [x, y, z] of [...st.entry_cells, ...st.exit_cells]) {
    if (y === b.floorY && isInsideBounds(b, x, z)) landing.add(packCellKey(x, z));
  }
};

const collectStairMasks = (room: InteriorRoomInput, b: InteriorBounds): StairMasks => {
  const stepCells = new Set<number>();
  const headroomCells = new Set<number>();
  const landingCells = new Set<number>();
  for (const st of room.stairs ?? [])
    addStairSpanMasks(st, b, stepCells, headroomCells, landingCells);
  const shaftCells = new Set(stepCells);
  for (const vol of room.volumes) {
    if (vol.kind === 'mezzanine' && vol.stair_at && isInsideBounds(b, ...vol.stair_at))
      shaftCells.add(packCellKey(...vol.stair_at));
  }
  return { stepCells, shaftCells, headroomCells, landingCells };
};

const collectStairClearZones = (
  room: InteriorRoomInput,
  b: InteriorBounds,
  stepCells: ReadonlySet<number>,
): OccupiedMap => {
  const out: OccupiedMap = new Map();
  for (const vol of room.volumes) {
    if (vol.kind !== 'mezzanine' || !vol.stair_at) continue;
    addOccupied(
      out,
      packCellKey(...vol.stair_at),
      b.floorY,
      b.floorY + resolveMezzanineYOffset(room, vol.y_offset_b),
    );
  }
  for (const k of stepCells) addOccupied(out, k, b.floorY, b.ceilY);
  const addLandings = (cells: readonly IntVec3[]): void => {
    for (const [x, y, z] of cells) {
      if (y === b.floorY) addOccupied(out, packCellKey(x, z), b.floorY, b.floorY + 2);
    }
  };
  for (const st of room.stairs ?? []) {
    addLandings(st.entry_cells);
    addLandings(st.exit_cells);
  }
  return out;
};

const partitionTopY = (vol: PartitionVolumeSpec, b: InteriorBounds): number => {
  if (vol.style === 'booth') return b.floorY + 18 / SUBVOXEL_UNITS_PER_BLOCK;
  return vol.style === 'screen' ? b.floorY + 24 / SUBVOXEL_UNITS_PER_BLOCK : b.ceilY;
};

const addPartitionCells = (
  room: InteriorRoomInput,
  vol: PartitionVolumeSpec,
  b: InteriorBounds,
  cells: Set<number>,
  solids: OccupiedMap,
): void => {
  const span = resolvePartitionSpan(room, vol);
  if (!span) return;
  const top = partitionTopY(vol, b);
  for (let u = span[0]; u <= span[1]; u += 1) {
    if (u >= vol.doorway_at && u < vol.doorway_at + vol.doorway_width) continue;
    if (vol.style === 'colonnade' && (u - vol.span_from) % 2 !== 0) continue;
    const k = vol.axis === 'x' ? packCellKey(u, vol.at_pos) : packCellKey(vol.at_pos, u);
    cells.add(k);
    addOccupied(solids, k, b.floorY, top);
  }
};

const addSolidBoxes = (boxes: readonly SubVoxelBoxIR[], solids: OccupiedMap): void => {
  for (const box of boxes) {
    const thin = box.to_16[1] - box.from_16[1] <= MAX_STEP_OVER_16;
    if (box.fixture !== 'deck' && (!isClearanceObstacle(box) || thin)) continue;
    const [bx0, bz0, bx1, bz1] = boxCellRange16(box);
    const y0 = box.from_16[1] / SUBVOXEL_UNITS_PER_BLOCK;
    const y1 = box.to_16[1] / SUBVOXEL_UNITS_PER_BLOCK;
    for (let z = bz0; z <= bz1; z += 1) {
      for (let x = bx0; x <= bx1; x += 1) addOccupied(solids, packCellKey(x, z), y0, y1);
    }
  }
};

const addStairRailSolids = (
  room: InteriorRoomInput,
  b: InteriorBounds,
  landingCells: ReadonlySet<number>,
  doorClear: ReadonlyOccupiedMap,
  solids: OccupiedMap,
): void => {
  for (const st of room.stairs ?? []) {
    for (const [x, y, z] of st.rail_cells ?? []) {
      if (y !== b.floorY || !isInsideBounds(b, x, z)) continue;
      const k = packCellKey(x, z);
      if (landingCells.has(k) || doorClear.has(k)) continue;
      addOccupied(solids, k, b.floorY, b.floorY + 1.5);
    }
  }
};

const addGridCellCollisions = (
  physics: GridOccupancyQuery,
  b: InteriorBounds,
  x: number,
  z: number,
  k: number,
  solids: OccupiedMap,
  floorSupports: OccupiedMap,
): void => {
  for (let y = b.slabY; y <= b.ceilY; y += 1) {
    for (const box of physics.collisionAt(x, y, z)) {
      const y0 = Math.max(b.floorY, y + box.from[1] / SUBVOXEL_UNITS_PER_BLOCK);
      const y1 = y + box.to[1] / SUBVOXEL_UNITS_PER_BLOCK;
      if (y1 > y0) addOccupied(solids, k, y0, y1);
    }
    if (physics.isFloorSupported(x, y + 1, z)) {
      for (const box of physics.solidAt(x, y, z)) {
        const top = y + box.to[1] / SUBVOXEL_UNITS_PER_BLOCK;
        addOccupied(floorSupports, k, top, top);
      }
    }
  }
};

const collectGridOccupancy = (
  b: InteriorBounds,
  physics: GridOccupancyQuery,
  floorSupports: OccupiedMap,
): { gridSolids: OccupiedMap; unsupportedFloor: Set<number> } => {
  const gridSolids: OccupiedMap = new Map();
  const unsupportedFloor = new Set<number>();
  for (let z = b.z0; z <= b.z1; z += 1) {
    for (let x = b.x0; x <= b.x1; x += 1) {
      if (!isInsideBounds(b, x, z)) continue;
      const k = packCellKey(x, z);
      if (!physics.isFloorSupported(x, b.floorY, z)) unsupportedFloor.add(k);
      addGridCellCollisions(physics, b, x, z, k, gridSolids, floorSupports);
    }
  }
  return { gridSolids, unsupportedFloor };
};

const collectFloorSurfaces = (boxes: readonly SubVoxelBoxIR[]): OccupiedMap => {
  const surfaces: OccupiedMap = new Map();
  for (const box of boxes) {
    if (!isRaisedFloor(box) && box.fixture !== 'grate') continue;
    const [x0, z0, x1, z1] = boxCellRange16(box);
    const top = box.to_16[1] / SUBVOXEL_UNITS_PER_BLOCK;
    for (let z = z0; z <= z1; z += 1) {
      for (let x = x0; x <= x1; x += 1) addOccupied(surfaces, packCellKey(x, z), top, top);
    }
  }
  return surfaces;
};

const collectCeilingSupports = (
  bounds: InteriorBounds,
  volumeBoxes: readonly SubVoxelBoxIR[],
): ReadonlySet<number> => {
  const supports = new Set<number>();
  const ceiling16 = bounds.ceilY * SUBVOXEL_UNITS_PER_BLOCK;
  for (const box of volumeBoxes) {
    if (
      box.fixture !== 'truss' ||
      box.from_16[1] > ceiling16 ||
      box.to_16[1] < ceiling16 - SUBVOXEL_UNITS_PER_BLOCK / 4
    )
      continue;
    const [x0, z0, x1, z1] = boxCellRange16(box);
    for (let z = z0; z <= z1; z += 1) {
      for (let x = x0; x <= x1; x += 1) supports.add(packCellKey(x, z));
    }
  }
  return supports;
};

/** Resolves the structural occupancy every later interior pass reads. */
export const resolveStructuralOccupancy = (
  room: InteriorRoomInput,
  volumeBoxes: readonly SubVoxelBoxIR[],
  grid: StructuralOccupancyGrid,
): StructuralOccupancy => {
  const bounds = resolveInteriorBounds(room, grid.shape);
  const stairs = collectStairMasks(room, bounds);
  const partitionCells = new Set<number>();
  const solids: OccupiedMap = new Map();
  const doorClear = collectDoorClearZones(room.openings);
  for (const vol of room.volumes) {
    if (vol.kind === 'partition') addPartitionCells(room, vol, bounds, partitionCells, solids);
  }
  addStairRailSolids(room, bounds, stairs.landingCells, doorClear, solids);
  addSolidBoxes(volumeBoxes, solids);
  const floorSupports = collectFloorSurfaces(volumeBoxes);
  const { gridSolids, unsupportedFloor } = collectGridOccupancy(
    bounds,
    grid.physics,
    floorSupports,
  );
  for (const [k, spans] of gridSolids) {
    for (const { y0, y1 } of spans) addOccupied(solids, k, y0, y1);
  }
  return {
    bounds,
    volumeBoxes,
    shellBoxes: [],
    stairs,
    partitionCells,
    solids,
    gridSolids,
    solidAt: grid.physics.solidAt,
    unsupportedFloor,
    ceilingSupports: collectCeilingSupports(bounds, volumeBoxes),
    floorSupports,
    doorClear,
    windowClear: collectWindowZones(room.openings),
    stairClear: collectStairClearZones(room, bounds, stairs.stepCells),
  };
};

/** Extends structural occupancy with the trim and decor placed against it. */
export const withShellSolids = (
  structure: StructuralOccupancy,
  shellBoxes: readonly SubVoxelBoxIR[],
): StructuralOccupancy => {
  const solids: OccupiedMap = new Map();
  for (const [k, spans] of structure.solids) solids.set(k, [...spans]);
  addSolidBoxes(shellBoxes, solids);
  return { ...structure, solids, shellBoxes };
};

export const hasSpanSupport = (supports: ReadonlyOccupiedMap, key: number, y: number): boolean =>
  supports.get(key)?.some(({ y0, y1 }) => y >= y0 && y <= y1) ?? false;

/** Physical access outside the structural or furniture reservation policy. */
export const isGridAccessCell = (
  structure: Pick<
    StructuralOccupancy,
    'bounds' | 'gridSolids' | 'unsupportedFloor' | 'floorSupports'
  >,
  x: number,
  z: number,
  y: number,
): boolean => {
  const { bounds, gridSolids, unsupportedFloor, floorSupports } = structure;
  if (!isInsideBounds(bounds, x, z)) return false;
  const k = packCellKey(x, z);
  return (
    (y === bounds.floorY ? !unsupportedFloor.has(k) : hasSpanSupport(floorSupports, k, y)) &&
    !isCellBlockedAt(gridSolids, k, { y0: y, y1: y + MIN_VANILLA_HEADROOM_BLOCKS })
  );
};

export const isMounted = ({ mount_on }: InteriorPropSpec): boolean =>
  mount_on === 'wall' || mount_on === 'ceiling';

export const mountIsBelowStepHeight = (
  structure: StructuralOccupancy,
  spec: InteriorPropSpec,
  span: CellSpan = propSpanY(spec),
): boolean =>
  isMounted(spec) &&
  span.y1 <= structure.bounds.floorY + MAX_STEP_OVER_16 / SUBVOXEL_UNITS_PER_BLOCK;

/** Doorway reservations block prop footprints above the step-over allowance. */
export const overlapsDoorway = (
  structure: StructuralOccupancy,
  spec: InteriorPropSpec,
  coords: readonly (readonly [number, number])[],
  span: CellSpan = propSpanY(spec),
): boolean =>
  structure.doorClear.size > 0 &&
  !mountIsBelowStepHeight(structure, spec, span) &&
  coords.some(([x, z]) => isCellBlockedAt(structure.doorClear, packCellKey(x, z), span));

/** Floor-level mounting bodies occupy the same vertical space as floor furniture. */
export const isLowMount = (structure: StructuralOccupancy, spec: InteriorPropSpec): boolean => {
  if (!isMounted(spec)) return false;
  const body = propSpanY(spec);
  const floorY = structure.bounds.floorY;
  return body.y0 < floorY + 0.8 && body.y1 > floorY + MAX_STEP_OVER_16 / SUBVOXEL_UNITS_PER_BLOCK;
};

const wallSupportCell = (
  structure: StructuralOccupancy,
  x: number,
  z: number,
  facing: CardinalFacing,
  body: CellSpan,
): boolean => {
  const u = SUBVOXEL_UNITS_PER_BLOCK;
  const axis = facing === 'east' || facing === 'west' ? 0 : 2;
  const positive = facing === 'east' || facing === 'south';
  for (let y = Math.floor(Math.max(body.y0, structure.bounds.floorY)); y < body.y1; y += 1) {
    const backed = structure
      .solidAt(x, y, z)
      .some(
        (box) =>
          (positive ? box.to[axis] === u : box.from[axis] === 0) &&
          y + box.from[1] / u < body.y1 &&
          body.y0 < y + box.to[1] / u,
      );
    if (backed) return true;
  }
  return false;
};

const wallBackedAt = (
  structure: StructuralOccupancy,
  spec: InteriorPropSpec,
  body: CellSpan,
  rect: ZoneFootprint,
): boolean => {
  const facing = snapRotateFacing(spec.facing, spec.rotation_deg ?? 0).facing;
  const alongX = facing === 'north' || facing === 'south';
  const [lo, hi] = alongX ? [rect.x0, rect.x1] : [rect.z0, rect.z1];
  const fixed =
    facing === 'north'
      ? rect.z1 + 1
      : facing === 'south'
        ? rect.z0 - 1
        : facing === 'west'
          ? rect.x1 + 1
          : rect.x0 - 1;
  for (let a = lo; a <= hi; a += 1) {
    const [bx, bz] = alongX ? [a, fixed] : [fixed, a];
    if (!wallSupportCell(structure, bx, bz, facing, body)) return false;
  }
  return true;
};

const hasPropSupport = (
  structure: StructuralOccupancy,
  spec: InteriorPropSpec,
  cx: number,
  cz: number,
  span: CellSpan,
): boolean => {
  if (spec.group_support)
    return span.y0 >= structure.bounds.floorY && span.y1 <= structure.bounds.ceilY;
  if (spec.mount_on === 'wall') return true;
  if (spec.mount_on === 'ceiling') {
    if (Math.abs(span.y1 - structure.bounds.ceilY) > 1e-8) return false;
    return (
      structure.solidAt(cx, structure.bounds.ceilY, cz).some((box) => box.from[1] === 0) ||
      structure.ceilingSupports.has(packCellKey(cx, cz))
    );
  }
  return hasSpanSupport(structure.floorSupports, packCellKey(cx, cz), spec.at[1]);
};

interface ResolvedFootprint {
  readonly rect: ZoneFootprint;
  readonly coords: readonly (readonly [number, number])[];
}

/** The physical footprint test shared by authored validation, candidate placement and facing. */
export const propGridConflict = (
  structure: StructuralOccupancy,
  spec: InteriorPropSpec,
  x = spec.at[0],
  z = spec.at[2],
  footprint?: ResolvedFootprint,
): readonly [number, number, number] | undefined => {
  const { bounds, gridSolids } = structure;
  const span = propSpanY(spec);
  const body =
    isMounted(spec) || isPassable(spec) || spec.group_support
      ? {
          y0: span.y0,
          y1: spec.mount_on === 'ceiling' ? Math.min(span.y1, bounds.ceilY) : span.y1,
        }
      : {
          y0: span.y0,
          y1: Math.max(span.y1, span.y0 + MIN_VANILLA_HEADROOM_BLOCKS),
        };
  const rect = footprint?.rect ?? propCellRect(spec, spec.facing, x, z);
  if (
    (spec.against === 'wall' || spec.mount_on === 'wall') &&
    !wallBackedAt(structure, spec, body, rect)
  )
    return [x, spec.at[1], z];
  const coords = footprint?.coords ?? propFootprintCoords(spec, x, z, undefined, rect);
  for (const [cx, cz] of coords) {
    if (
      !isInsideBounds(bounds, cx, cz) ||
      !hasPropSupport(structure, spec, cx, cz, span) ||
      isCellBlockedAt(gridSolids, packCellKey(cx, cz), body)
    )
      return [cx, spec.at[1], cz];
  }
  return undefined;
};
