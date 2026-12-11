import type { CardinalFacing, IntVec3 } from '../../../project/structure/contract';
import type { StructureRoomMeta } from '../contract';
import type { GridOccupancyQuery } from '../meta/blockPhysics';
import { classifyFootprintCell } from '../ops/octagon';
import { packCellKey } from '../tiles/voxelKey';
import { propCellRect, propFootprintCoords, snapRotateFacing } from './propFootprint';
import { bindPropBodySpans, type BodySpan } from './propBody';
import {
  MIN_VANILLA_HEADROOM_BLOCKS,
  type InteriorPropSpec,
  SUBVOXEL_UNITS_PER_BLOCK,
  type InteriorRoomInput,
  type InteriorStairSpan,
  type PartitionVolumeSpec,
  type SubVoxelBoxIR,
} from './contract';
import {
  addOccupied,
  boxCellRange16,
  isCellBlockedAt,
  collectDoorClearZones,
  collectWindowZones,
  resolveMezzanineYOffset,
  resolvePartitionSpan,
  type OccupiedMap,
  type ReadonlyOccupiedMap,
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
  readonly propBodySpan: (spec: InteriorPropSpec) => BodySpan;
  readonly doorClear: ReadonlyOccupiedMap;
  readonly windowClear: ReadonlyOccupiedMap;
  readonly stairClear: ReadonlyOccupiedMap;
}

/** Boxes whose top is at most this far above their base can be stepped over. */
export const MAX_STEP_OVER_16 = 3.5;

const NON_WALK_OBSTACLE_PREFIXES =
  'drapery:,clutter:,floor_,baseboard_,wainscot_,molding_,corner_post,wall_frame,wall_sconce,wall_shelf,rug,volume_platform,volume_step,volume_sunken,volume_mezzanine,window_pane_,partition_door,railing_,alcove_display,alcove_shrine,alcove_altar,alcove_tokonoma'.split(
    ',',
  );

export const isNonWalkObstacle = (tag: string): boolean =>
  NON_WALK_OBSTACLE_PREFIXES.some((p) => tag.startsWith(p));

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
    const top = b.floorY + resolveMezzanineYOffset(room, vol.y_offset_b);
    addOccupied(out, packCellKey(...vol.stair_at), b.floorY, top);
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
    const tag = box.semantic_tag ?? '';
    // A mezzanine deck never blocks walking below it, but furniture may not pass through it.
    const thin = box.to_16[1] - box.from_16[1] <= MAX_STEP_OVER_16;
    if (tag !== 'volume_mezzanine' && (isNonWalkObstacle(tag) || thin)) continue;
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
        addOccupied(floorSupports, k, top - 1e-3, top + 1e-3);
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

/** Index the load-bearing top of sculpted floor volumes, including their grate finish. */
const collectFloorSurfaces = (boxes: readonly SubVoxelBoxIR[]): OccupiedMap => {
  const surfaces: OccupiedMap = new Map();
  for (const box of boxes) {
    if (!['volume_platform', 'volume_sunken', 'volume_mezzanine'].includes(box.semantic_tag ?? ''))
      continue;
    const [x0, z0, x1, z1] = boxCellRange16(box);
    const top = box.to_16[1] / SUBVOXEL_UNITS_PER_BLOCK;
    for (let z = z0; z <= z1; z += 1) {
      for (let x = x0; x <= x1; x += 1)
        addOccupied(
          surfaces,
          packCellKey(x, z),
          top - 1 / SUBVOXEL_UNITS_PER_BLOCK,
          top + 1 / SUBVOXEL_UNITS_PER_BLOCK,
        );
    }
  }
  return surfaces;
};

const hasFloorSupport = (supports: ReadonlyOccupiedMap, x: number, y: number, z: number): boolean =>
  supports.get(packCellKey(x, z))?.some(({ y0, y1 }) => y >= y0 && y <= y1) ?? false;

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
  return (
    (y === bounds.floorY
      ? !unsupportedFloor.has(packCellKey(x, z))
      : hasFloorSupport(floorSupports, x, y, z)) &&
    !isCellBlockedAt(gridSolids, packCellKey(x, z), {
      y0: y,
      y1: y + MIN_VANILLA_HEADROOM_BLOCKS,
    })
  );
};

/** Floor-level mounting bodies occupy the same vertical space as floor furniture. */
export const isLowMount = (structure: StructuralOccupancy, spec: InteriorPropSpec): boolean => {
  if (spec.mount_on !== 'wall' && spec.mount_on !== 'ceiling') return false;
  const body = structure.propBodySpan(spec);
  const floorY = structure.bounds.floorY;
  return body.y0 < floorY + 0.8 && body.y1 > floorY + MAX_STEP_OVER_16 / SUBVOXEL_UNITS_PER_BLOCK;
};

const wallSupportCell = (
  structure: StructuralOccupancy,
  x: number,
  z: number,
  facing: CardinalFacing,
  body: BodySpan,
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
  x: number,
  z: number,
  body: BodySpan,
): boolean => {
  const facing = snapRotateFacing(spec.facing, spec.rotation_deg ?? 0).facing;
  const rect = propCellRect(spec, spec.facing, x, z);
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
    if (wallSupportCell(structure, bx, bz, facing, body)) return true;
  }
  return false;
};

/** Open-truss chords replace the carved voxel ceiling with real attachment surfaces. */
const collectCeilingSupports = (
  bounds: InteriorBounds,
  volumeBoxes: readonly SubVoxelBoxIR[],
): ReadonlySet<number> => {
  const supports = new Set<number>();
  const ceiling16 = bounds.ceilY * SUBVOXEL_UNITS_PER_BLOCK;
  for (const box of volumeBoxes) {
    if (
      !box.semantic_tag?.startsWith('truss_') ||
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

const hasPropSupport = (
  structure: StructuralOccupancy,
  spec: InteriorPropSpec,
  cx: number,
  cz: number,
): boolean => {
  if (spec.mount_on === 'wall') return true; // Backing is checked once for the complete footprint.
  if (spec.mount_on === 'ceiling') {
    const body = structure.propBodySpan(spec);
    // A custom fixture's authored drop is its attachment contract; the marker box
    // is not a measurement of the externally mounted asset.
    const attachmentY =
      spec.kind === 'custom_prop' && spec.drop_b !== undefined ? spec.at[1] + spec.drop_b : body.y1;
    if (Math.abs(attachmentY - structure.bounds.ceilY) > 0.25) return false;
    return (
      structure.solidAt(cx, structure.bounds.ceilY, cz).some((box) => box.from[1] === 0) ||
      structure.ceilingSupports.has(packCellKey(cx, cz))
    );
  }
  return hasFloorSupport(structure.floorSupports, cx, spec.at[1], cz);
};

/** The physical footprint test shared by authored validation, candidate placement and facing. */
export const propGridConflict = (
  structure: StructuralOccupancy,
  spec: InteriorPropSpec,
  x = spec.at[0],
  z = spec.at[2],
): readonly [number, number, number] | undefined => {
  const { bounds, gridSolids } = structure;
  const mounted = spec.mount_on === 'wall' || spec.mount_on === 'ceiling';
  const span = structure.propBodySpan(spec);
  const body =
    mounted || spec.kind === 'rug'
      ? {
          y0: span.y0,
          y1: spec.mount_on === 'ceiling' ? Math.min(span.y1, bounds.ceilY) : span.y1,
        }
      : {
          y0: span.y0,
          y1: Math.max(span.y1, span.y0 + MIN_VANILLA_HEADROOM_BLOCKS),
        };
  if (spec.mount_on === 'wall' && !wallBackedAt(structure, spec, x, z, body))
    return [x, spec.at[1], z];
  for (const [cx, cz] of propFootprintCoords(spec, x, z)) {
    if (
      !isInsideBounds(bounds, cx, cz) ||
      !hasPropSupport(structure, spec, cx, cz) ||
      isCellBlockedAt(gridSolids, packCellKey(cx, cz), body)
    )
      return [cx, spec.at[1], cz];
  }
  return undefined;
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
    propBodySpan: bindPropBodySpans(room),
    doorClear,
    windowClear: collectWindowZones(room.openings),
    stairClear: collectStairClearZones(room, bounds, stairs.stepCells),
  };
};

/** Copies an occupancy map so a pass can extend it without touching its source. */
export const cloneOccupied = (source: ReadonlyOccupiedMap): OccupiedMap => {
  const out: OccupiedMap = new Map();
  for (const [k, spans] of source) out.set(k, [...spans]);
  return out;
};

/** Extends structural occupancy with the trim and decor placed against it. */
export const withShellSolids = (
  structure: StructuralOccupancy,
  shellBoxes: readonly SubVoxelBoxIR[],
): StructuralOccupancy => {
  const solids = cloneOccupied(structure.solids);
  addSolidBoxes(shellBoxes, solids);
  return { ...structure, solids, shellBoxes };
};
