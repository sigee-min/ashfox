import { MinHeap } from '../../../math/minHeap';
import type { Vec3 } from '../../../model/identity';
import {
  type CardinalFacing,
  type IntVec2,
  type IntVec3,
} from '../../../project/structure/contract';
import { clamp01 } from '@ashfox/internal-contracts';
import {
  type ClearanceBox,
  type InteriorOpeningSpan,
  type InteriorPropSpec,
  type InteriorRoomInput,
  type InteriorStairSpan,
  type InteriorSubVoxelIR,
  MIN_VANILLA_HEADROOM_BLOCKS,
  type PartitionVolumeSpec,
  type StructureLightingField,
  type StructureRoomMeta,
  type StyleDnaMood,
  SUBVOXEL_UNITS_PER_BLOCK,
  type SubVoxelBoxIR,
} from '../contract';
import {
  addOccupied,
  propCellRect,
  propFootprintCoords,
  snapRotateFacing,
  walkingSurfaceY,
  boxCellRange16,
  boxYawCosSin,
  type CellSpan,
  collectDoorClearZones,
  collectWindowZones,
  DIRS_4,
  isCellBlockedAt,
  type OccupiedMap,
  openingInwardCell,
  propSpanY,
  type ReadonlyOccupiedMap,
  rectToFootprint,
  resolveMezzanineRect,
  resolveMezzanineYOffset,
  resolvePartitionSpan,
  resolvePlatformRect,
  resolveZoneRect,
  rotateBoxCorner,
  rotatedBoxBounds16,
  WALL_INWARD,
  type ZoneFootprint,
} from './volume';
import { FACE_BASIS, FACE_CORNER_TABLE, sampleSkyVisibilitySmooth } from '../mesh/lighting';
import { type GridOccupancyQuery, MAX_STEP_HEIGHT } from '../meta';
import { classifyFootprintCell, DIRS6 } from '../spatial';
import { packCellKey, type StructureCatalog } from '../tiles';
import {
  type InteriorBounds,
  type StairMasks,
  type StructuralOccupancy,
  type StructuralOccupancyGrid,
} from './shell';
export type { InteriorBounds, StructuralOccupancy } from './shell';

/** Inclusive walkable cell bounds of a room plus its floor, slab, ceiling, and footprint shape. */
/** Boxes whose top is at most this far above their base can be stepped over. */
export const MAX_STEP_OVER_16 = 3.5;

export const isPassable = (p: InteriorPropSpec): boolean =>
  p.profile?.collision === 'none' || p.profile?.collision === 'flat';

const isClearanceObstacle = ({ collides, fixture }: ClearanceBox): boolean =>
  fixture === 'overhead' ||
  fixture === 'story' ||
  (collides && fixture !== 'platform' && fixture !== 'edge' && fixture !== 'rail');

const isRaisedFloor = ({ fixture }: ClearanceBox): boolean =>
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

const hasSpanSupport = (supports: ReadonlyOccupiedMap, key: number, y: number): boolean =>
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

const U = SUBVOXEL_UNITS_PER_BLOCK;

/** Reach of the unified ambient/contact occlusion field in 1/16 sub-voxel units (0.875 m). */
const OCCLUSION_RADIUS_16 = 14;

const OCCLUSION_RADIUS_SQ = OCCLUSION_RADIUS_16 * OCCLUSION_RADIUS_16;

const CONTACT_RADIUS_SQ = 20;

/** Mood-calibrated contact AO strength, used when `lighting { contact_ao_strength }` is absent. */
export const resolveContactAoStrength = (
  catalog: StructureCatalog,
  mood: StyleDnaMood,
  override?: number,
): number => override ?? catalog.mood(mood, mood).contact_ao;

interface CasterEntry {
  readonly box: SubVoxelBoxIR;
  readonly weight: number;
  readonly cos: number;
  readonly negSin: number;
  readonly minX: number;
  readonly minY: number;
  readonly minZ: number;
  readonly maxX: number;
  readonly maxY: number;
  readonly maxZ: number;
}

const buildCasterEntry = (box: SubVoxelBoxIR): CasterEntry => {
  const [cos, sin] = boxYawCosSin(box.rotation_y_deg);
  const [minX, minZ, maxX, maxZ] = rotatedBoxBounds16(box);
  return {
    box,
    weight: box.contact_ao ?? 0.55,
    cos,
    negSin: -sin,
    minX: minX - OCCLUSION_RADIUS_16,
    minY: box.from_16[1] - OCCLUSION_RADIUS_16,
    minZ: minZ - OCCLUSION_RADIUS_16,
    maxX: maxX + OCCLUSION_RADIUS_16,
    maxY: box.to_16[1] + OCCLUSION_RADIUS_16,
    maxZ: maxZ + OCCLUSION_RADIUS_16,
  };
};

const CASTER_CELL_SIZE = 16;

const CASTER_CELL_BIAS = 2048;

const CASTER_CELL_STRIDE = 4096;

const casterCellKey = (cx: number, cy: number, cz: number): number =>
  cx +
  CASTER_CELL_BIAS +
  (cy + CASTER_CELL_BIAS) * CASTER_CELL_STRIDE +
  (cz + CASTER_CELL_BIAS) * CASTER_CELL_STRIDE * CASTER_CELL_STRIDE;

const buildCasterGrid = (
  casters: readonly CasterEntry[],
): ReadonlyMap<number, readonly CasterEntry[]> => {
  const grid = new Map<number, CasterEntry[]>();
  for (const c of casters) {
    const x0 = Math.floor(c.minX / CASTER_CELL_SIZE);
    const x1 = Math.floor(c.maxX / CASTER_CELL_SIZE);
    const y0 = Math.floor(c.minY / CASTER_CELL_SIZE);
    const y1 = Math.floor(c.maxY / CASTER_CELL_SIZE);
    const z0 = Math.floor(c.minZ / CASTER_CELL_SIZE);
    const z1 = Math.floor(c.maxZ / CASTER_CELL_SIZE);
    insertCasterCells(grid, c, x0, x1, y0, y1, z0, z1);
  }
  return grid;
};

const insertCasterCells = (
  grid: Map<number, CasterEntry[]>,
  c: CasterEntry,
  x0: number,
  x1: number,
  y0: number,
  y1: number,
  z0: number,
  z1: number,
): void => {
  for (let cz = z0; cz <= z1; cz += 1) {
    for (let cy = y0; cy <= y1; cy += 1) {
      for (let cx = x0; cx <= x1; cx += 1) {
        const key = casterCellKey(cx, cy, cz);
        let bucket = grid.get(key);
        if (!bucket) {
          bucket = [];
          grid.set(key, bucket);
        }
        bucket.push(c);
      }
    }
  }
};

const casterDistSq16 = (c: CasterEntry, x16: number, y16: number, z16: number): number => {
  if (
    x16 < c.minX ||
    x16 > c.maxX ||
    y16 < c.minY ||
    y16 > c.maxY ||
    z16 < c.minZ ||
    z16 > c.maxZ
  ) {
    return Infinity;
  }
  let lx = x16;
  let lz = z16;
  if (c.box.pivot_16 && (c.negSin !== 0 || c.cos !== 1)) {
    const px = c.box.pivot_16[0];
    const pz = c.box.pivot_16[2];
    const rx = x16 - px;
    const rz = z16 - pz;
    lx = px + rx * c.cos - rz * c.negSin;
    lz = pz + rx * c.negSin + rz * c.cos;
  }
  const dx = Math.max(0, c.box.from_16[0] - lx, lx - c.box.to_16[0]);
  const dy = Math.max(0, c.box.from_16[1] - y16, y16 - c.box.to_16[1]);
  const dz = Math.max(0, c.box.from_16[2] - lz, lz - c.box.to_16[2]);
  return dx * dx + dy * dy + dz * dz;
};

const sampleOcclusionAtPoint = (
  grid: ReadonlyMap<number, readonly CasterEntry[]>,
  x: number,
  y: number,
  z: number,
  skipId: string,
): number => {
  const casters = grid.get(
    casterCellKey(
      Math.floor(x / CASTER_CELL_SIZE),
      Math.floor(y / CASTER_CELL_SIZE),
      Math.floor(z / CASTER_CELL_SIZE),
    ),
  );
  if (!casters) return 0;
  let nearOccl = 0;
  let midOccl = 0;
  for (let i = 0; i < casters.length; i += 1) {
    const c = casters[i]!;
    if (c.box.id === skipId) continue;
    const d2 = casterDistSq16(c, x, y, z);
    if (d2 >= OCCLUSION_RADIUS_SQ) continue;
    if (d2 <= CONTACT_RADIUS_SQ) {
      nearOccl = Math.min(1, nearOccl + c.weight * (1 - d2 / (CONTACT_RADIUS_SQ + 1)));
    } else {
      const falloff = 1 - Math.sqrt(d2) / OCCLUSION_RADIUS_16;
      midOccl = Math.min(0.65, midOccl + c.weight * 0.42 * falloff);
    }
  }
  return Math.min(1, nearOccl * 0.78 + midOccl * 0.52);
};

/**
 * Multi-sample 0.5–1.0 m ambient + contact occlusion combined with unified directional
 * sky visibility (matching the voxel shell's StructureLightingField).
 */
const sampleUnifiedOcclusion = (
  grid: ReadonlyMap<number, readonly CasterEntry[]>,
  aoStrength: number,
  pt: Vec3,
  nrm: Vec3,
  skipId: string,
  lighting?: StructureLightingField,
): number => {
  const [px, py, pz] = pt;
  const [nx, ny, nz] = nrm;
  const o0 = sampleOcclusionAtPoint(grid, px + nx * 0.6, py + ny * 0.6, pz + nz * 0.6, skipId);
  const o1 = sampleOcclusionAtPoint(grid, px + nx * 5.0, py + ny * 5.0, pz + nz * 5.0, skipId);
  const o2 = sampleOcclusionAtPoint(grid, px + nx * 10.0, py + ny * 10.0, pz + nz * 10.0, skipId);
  const occl = clamp01(o0 * 0.55 + o1 * 0.3 + o2 * 0.15);
  const aoFactor = clamp01(1 - occl * aoStrength);
  if (!lighting) return aoFactor;
  const sky = sampleSkyVisibilitySmooth(
    lighting,
    (px + nx * 4.0) / U,
    (py + ny * 4.0) / U,
    (pz + nz * 4.0) / U,
  );
  // Subtle directional sky-visibility blend (0.65..1.0) so interior furniture matches shell shading.
  const skyFactor = 0.65 + 0.35 * sky;
  return clamp01(aoFactor * skyFactor);
};

const bakeBoxContactAo = (
  box: SubVoxelBoxIR,
  grid: ReadonlyMap<number, readonly CasterEntry[]>,
  aoStrength: number,
  lighting?: StructureLightingField,
): Float32Array => {
  const ao = new Float32Array(24);
  if (box.lightSource) return ao.fill(1);
  const [cos, sin] = boxYawCosSin(box.rotation_y_deg);
  for (let f = 0; f < 6; f += 1) {
    const dir = DIRS6[f]!;
    const tbl = FACE_CORNER_TABLE[dir];
    const baseN = FACE_BASIS[dir].normal;
    const nrm = rotateBoxCorner(baseN[0], baseN[1], baseN[2], [0, 0, 0], cos, sin);
    for (let c = 0; c < 4; c += 1) {
      const k = c * 3;
      const vx = tbl[k]! ? box.to_16[0] : box.from_16[0];
      const vy = tbl[k + 1]! ? box.to_16[1] : box.from_16[1];
      const vz = tbl[k + 2]! ? box.to_16[2] : box.from_16[2];
      const pt = rotateBoxCorner(vx, vy, vz, box.pivot_16, cos, sin);
      ao[f * 4 + c] = sampleUnifiedOcclusion(grid, aoStrength, pt, nrm, box.id, lighting);
    }
  }
  return ao;
};

/**
 * Per-corner linear occlusion (6 faces x 4 corners per SubVoxelBoxIR) combining 0.5–1.0 m
 * multi-sample contact/ambient occlusion with unified directional sky visibility.
 */
export const bakeSubVoxelContactAo = (
  ir: InteriorSubVoxelIR,
  aoStrength: number,
  lighting?: StructureLightingField,
): ReadonlyMap<string, Float32Array> => {
  const grid = buildCasterGrid(
    ir.boxes
      .filter((box) => box.contactShade && !box.lightSource && box.layer !== 'translucent')
      .map(buildCasterEntry),
  );
  const result = new Map<string, Float32Array>();
  for (const box of ir.boxes) {
    result.set(box.id, bakeBoxContactAo(box, grid, aoStrength, lighting));
  }
  return result;
};

interface EmissiveLightSource {
  readonly cx: number;
  readonly cy: number;
  readonly cz: number;
  readonly strength: number;
}

const LIGHT_RADIUS_SQ = 84 * 84;

const collectEmissiveLights = (ir: InteriorSubVoxelIR): readonly EmissiveLightSource[] => {
  const out: EmissiveLightSource[] = [];
  for (const box of ir.boxes) {
    if (!box.lightSource) continue;
    const isHearth =
      Boolean(box.semantic_tag?.includes('hearth')) ||
      Boolean(box.semantic_tag?.startsWith('alcove_'));
    out.push({
      cx: (box.from_16[0] + box.to_16[0]) * 0.5,
      cy: (box.from_16[1] + box.to_16[1]) * 0.5,
      cz: (box.from_16[2] + box.to_16[2]) * 0.5,
      strength: isHearth ? 0.34 : 0.22,
    });
  }
  return out;
};

const sampleWarmBoostAt = (lights: readonly EmissiveLightSource[], pt: Vec3, nrm: Vec3): number => {
  let boost = 0;
  for (const l of lights) {
    const dx = l.cx - pt[0];
    const dy = l.cy - pt[1];
    const dz = l.cz - pt[2];
    const d2 = dx * dx + dy * dy + dz * dz;
    if (d2 >= LIGHT_RADIUS_SQ || d2 < 0.01) continue;
    const invD = 1 / Math.sqrt(d2);
    const ndl = Math.max(0, (dx * nrm[0] + dy * nrm[1] + dz * nrm[2]) * invD);
    const atten = 1 / (1 + d2 / 360);
    boost += l.strength * atten * (0.42 + 0.58 * ndl);
    if (boost >= 0.42) return 0.42;
  }
  return boost;
};

const bakeBoxWarmLight = (
  box: SubVoxelBoxIR,
  lights: readonly EmissiveLightSource[],
): Float32Array => {
  const glow = new Float32Array(24);
  if (box.lightSource) return glow;
  const [cos, sin] = boxYawCosSin(box.rotation_y_deg);
  for (let f = 0; f < 6; f += 1) {
    const dir = DIRS6[f]!;
    const tbl = FACE_CORNER_TABLE[dir];
    const baseN = FACE_BASIS[dir].normal;
    const nrm = rotateBoxCorner(baseN[0], baseN[1], baseN[2], [0, 0, 0], cos, sin);
    for (let c = 0; c < 4; c += 1) {
      const k = c * 3;
      const pt = rotateBoxCorner(
        tbl[k]! ? box.to_16[0] : box.from_16[0],
        tbl[k + 1]! ? box.to_16[1] : box.from_16[1],
        tbl[k + 2]! ? box.to_16[2] : box.from_16[2],
        box.pivot_16,
        cos,
        sin,
      );
      glow[f * 4 + c] = sampleWarmBoostAt(lights, pt, nrm);
    }
  }
  return glow;
};

/** Computes per-corner warm directional radiance boost (24 floats per box) from room emissive lights. */
export const bakeSubVoxelWarmLight = (
  ir: InteriorSubVoxelIR,
): ReadonlyMap<string, Float32Array> => {
  const lights = collectEmissiveLights(ir);
  const result = new Map<string, Float32Array>();
  if (lights.length === 0) return result;
  for (const box of ir.boxes) {
    result.set(box.id, bakeBoxWarmLight(box, lights));
  }
  return result;
};

export const STEP_TOLERANCE_B = MAX_STEP_HEIGHT + 1 / U;

export const isWindowOpening = (op: InteriorOpeningSpan): boolean =>
  op.kind === 'window' || op.kind === 'bay_window';

export const boundsWidth = (b: InteriorBounds): number => Math.max(0, b.x1 - b.x0 + 1);

export const boundsDepth = (b: InteriorBounds): number => Math.max(0, b.z1 - b.z0 + 1);

export const cellIndex = (b: InteriorBounds, x: number, z: number): number =>
  (z - b.z0) * boundsWidth(b) + (x - b.x0);

const inZoneRect = (zr: ZoneFootprint, x: number, z: number): boolean =>
  x >= zr.x0 && x <= zr.x1 && z >= zr.z0 && z <= zr.z1;

/** Connected region id of a cell; 0 when the cell is impassable or outside the room. */
export const regionAt = (
  grid: { readonly bounds: InteriorBounds; readonly regions: Int32Array },
  x: number,
  z: number,
): number => (isInsideBounds(grid.bounds, x, z) ? grid.regions[cellIndex(grid.bounds, x, z)]! : 0);

/** Corridor cells reserved for walking before furniture is placed. */
export interface CirculationSpine {
  readonly spineCells: ReadonlySet<number>;
  readonly lockedMap: ReadonlyOccupiedMap;
}

/** Final walkability and clearance verdict for one room, rasterized and validated together. */

const addOpeningClear = (op: InteriorOpeningSpan, b: InteriorBounds, out: Set<number>): void => {
  if (isWindowOpening(op) || op.from[1] > b.floorY + 1) return;
  const [dx, dz] = WALL_INWARD[op.wall];
  for (let z = op.from[2]; z <= op.to[2]; z += 1) {
    for (let x = op.from[0]; x <= op.to[0]; x += 1) {
      for (const dist of [1, 2]) {
        if (isInsideBounds(b, x + dx * dist, z + dz * dist))
          out.add(packCellKey(x + dx * dist, z + dz * dist));
      }
    }
  }
};

const addPartitionDoorClear = (
  vol: PartitionVolumeSpec,
  b: InteriorBounds,
  out: Set<number>,
): void => {
  for (let u = vol.doorway_at; u < vol.doorway_at + vol.doorway_width; u += 1) {
    for (const off of [-1, 0, 1]) {
      const x = vol.axis === 'x' ? u : vol.at_pos + off;
      const z = vol.axis === 'z' ? u : vol.at_pos + off;
      if (isInsideBounds(b, x, z)) out.add(packCellKey(x, z));
    }
  }
};

const isSpinePassable = (structure: StructuralOccupancy, x: number, z: number): boolean => {
  const { bounds: b, solids, unsupportedFloor, stairs } = structure;
  if (!isInsideBounds(b, x, z)) return false;
  const k = packCellKey(x, z);
  return (
    !stairs.shaftCells.has(k) &&
    !unsupportedFloor.has(k) &&
    !isCellBlockedAt(solids, k, { y0: b.floorY, y1: b.floorY + MIN_VANILLA_HEADROOM_BLOCKS })
  );
};

const nearestPassable = (
  structure: StructuralOccupancy,
  tx: number,
  tz: number,
): IntVec2 | null => {
  const b = structure.bounds;
  let best: IntVec2 | null = null;
  let bestDist = Infinity;
  for (let z = b.z0; z <= b.z1; z += 1) {
    for (let x = b.x0; x <= b.x1; x += 1) {
      if (!isSpinePassable(structure, x, z)) continue;
      const d = Math.abs(x - tx) + Math.abs(z - tz);
      if (d < bestDist) {
        bestDist = d;
        best = [x, z];
      }
    }
  }
  return best;
};

interface SpineDijkstraGrid {
  readonly b: InteriorBounds;
  readonly w: number;
  readonly h: number;
  readonly flags: Uint8Array;
  readonly dist: Float64Array;
  readonly prev: Int32Array;
  readonly heap: MinHeap;
}

const collectPlatformCells = (room: InteriorRoomInput): ReadonlySet<number> => {
  const platforms = new Set<number>();
  for (const vol of room.volumes) {
    if (vol.kind !== 'platform') continue;
    const r = resolvePlatformRect(room, vol);
    for (let z = r.oz; z < r.oz + r.d; z += 1)
      for (let x = r.ox; x < r.ox + r.w; x += 1) platforms.add(packCellKey(x, z));
  }
  return platforms;
};

const buildSpineGrid = (
  room: InteriorRoomInput,
  structure: StructuralOccupancy,
): SpineDijkstraGrid => {
  const b = structure.bounds;
  const platforms = collectPlatformCells(room);
  const [w, h] = [boundsWidth(b), boundsDepth(b)];
  const n = w * h;
  const flags = new Uint8Array(n);
  for (let z = b.z0; z <= b.z1; z += 1) {
    const row = (z - b.z0) * w;
    for (let x = b.x0; x <= b.x1; x += 1) {
      if (!isSpinePassable(structure, x, z)) continue;
      const wallBias = x === b.x0 || x === b.x1 || z === b.z0 || z === b.z1 ? 2 : 0;
      flags[row + (x - b.x0)] = 1 | wallBias | (platforms.has(packCellKey(x, z)) ? 4 : 0);
    }
  }
  return {
    b,
    w,
    h,
    flags,
    dist: new Float64Array(n),
    prev: new Int32Array(n),
    heap: new MinHeap(n),
  };
};

const relaxSpineNeighbors = (g: SpineDijkstraGrid, curIdx: number, curD: number): void => {
  const [cx, cz] = [curIdx % g.w, (curIdx / g.w) | 0];
  for (const [dx, dz] of DIRS_4) {
    const [nx, nz] = [cx + dx, cz + dz];
    if (nx < 0 || nx >= g.w || nz < 0 || nz >= g.h) continue;
    const nIdx = nz * g.w + nx;
    const f = g.flags[nIdx]!;
    if ((f & 1) === 0) continue;
    const nextD = curD + 10 + ((f >> 1) & 1) + (f & 4 ? 3 : 0);
    if (nextD < g.dist[nIdx]!) {
      g.dist[nIdx] = nextD;
      g.prev[nIdx] = curIdx;
      g.heap.push(nIdx, nextD);
    } else if (nextD === g.dist[nIdx]! && curIdx < g.prev[nIdx]!) {
      g.prev[nIdx] = curIdx;
    }
  }
};

const traceShortestSpinePath = (
  g: SpineDijkstraGrid,
  from: IntVec2,
  to: IntVec2,
): readonly IntVec2[] => {
  if (g.w <= 0 || g.h <= 0) return [];
  const startIdx = cellIndex(g.b, from[0], from[1]);
  const goalIdx = cellIndex(g.b, to[0], to[1]);
  g.dist.fill(Infinity);
  g.prev.fill(-1);
  g.heap.clear();
  g.dist[startIdx] = 0;
  g.heap.push(startIdx, 0);
  while (g.heap.size > 0) {
    const curIdx = g.heap.popIndex();
    const curD = g.heap.lastPriority;
    if (curIdx === goalIdx) break;
    if (curD <= g.dist[curIdx]!) relaxSpineNeighbors(g, curIdx, curD);
  }
  if (g.prev[goalIdx] === -1 && startIdx !== goalIdx) return [];
  const path: IntVec2[] = [];
  for (let cur = goalIdx; cur !== -1; cur = g.prev[cur]!) {
    path.push([g.b.x0 + (cur % g.w), g.b.z0 + ((cur / g.w) | 0)]);
  }
  return path.reverse();
};

const firstPassable = (structure: StructuralOccupancy): IntVec2 | null => {
  const b = structure.bounds;
  for (let z = b.z0; z <= b.z1; z += 1)
    for (let x = b.x0; x <= b.x1; x += 1) if (isSpinePassable(structure, x, z)) return [x, z];
  return null;
};

const stairAnchor = (cells: readonly IntVec3[], b: InteriorBounds): IntVec2 | null => {
  const hit = cells.find((c) => c[1] === b.floorY && isInsideBounds(b, c[0], c[2]));
  return hit ? [hit[0], hit[2]] : null;
};

const collectSpineAnchors = (
  room: InteriorRoomInput,
  structure: StructuralOccupancy,
): { readonly center: IntVec2 | null; readonly terminals: readonly IntVec2[] } => {
  const b = structure.bounds;
  const center = nearestPassable(
    structure,
    Math.floor((b.x0 + b.x1) / 2),
    Math.floor((b.z0 + b.z1) / 2),
  );
  const terminals: IntVec2[] = [];
  const seen = new Set<number>();
  const push = (pt: IntVec2 | null): void => {
    if (!pt) return;
    const k = packCellKey(pt[0], pt[1]);
    if (seen.has(k)) return;
    seen.add(k);
    terminals.push(pt);
  };
  for (const op of room.openings) {
    if (isWindowOpening(op) || op.from[1] > b.floorY + 1) continue;
    const [ix, , iz] = openingInwardCell(op);
    push(isSpinePassable(structure, ix, iz) ? [ix, iz] : nearestPassable(structure, ix, iz));
  }
  for (const st of room.stairs ?? []) {
    push(stairAnchor(st.entry_cells, b));
    push(stairAnchor(st.exit_cells, b));
  }
  if (terminals.length === 0) push(firstPassable(structure));
  return { center, terminals };
};

const collectDoorwayClear = (
  room: InteriorRoomInput,
  b: InteriorBounds,
  out: Set<number>,
): void => {
  for (const op of room.openings) addOpeningClear(op, b, out);
  for (const vol of room.volumes) {
    if (vol.kind === 'partition') addPartitionDoorClear(vol, b, out);
  }
};

/** Reserves weighted corridors between doorways, stair landings, and the room center. */
export const buildCirculationSpine = (
  room: InteriorRoomInput,
  structure: StructuralOccupancy,
): CirculationSpine => {
  const b = structure.bounds;
  const { shaftCells, landingCells } = structure.stairs;
  const { center, terminals } = collectSpineAnchors(room, structure);
  const singleDeadEnd = terminals.length === 1 && (room.stairs ?? []).length === 0;
  const spineCells = new Set<number>(landingCells);
  collectDoorwayClear(room, b, spineCells);
  const grid = buildSpineGrid(room, structure);
  const addPath = (path: readonly IntVec2[]): void => {
    for (const [px, pz] of path) spineCells.add(packCellKey(px, pz));
  };
  if (center) {
    for (const t of terminals) {
      const path = traceShortestSpinePath(grid, center, t);
      addPath(singleDeadEnd ? path.slice(1) : path);
    }
  }
  for (let i = 0; i + 1 < terminals.length; i += 1) {
    addPath(traceShortestSpinePath(grid, terminals[i]!, terminals[i + 1]!));
  }
  const lockedMap: OccupiedMap = new Map();
  for (const k of spineCells) addOccupied(lockedMap, k, b.floorY, b.floorY + 2);
  for (const k of shaftCells) addOccupied(lockedMap, k, b.floorY, b.ceilY);
  return { spineCells, lockedMap };
};

export const collectBoxFloorSupports = (
  boxes: readonly ClearanceBox[],
  b: InteriorBounds,
): OccupiedMap => {
  const out: OccupiedMap = new Map();
  for (const box of boxes) {
    if (!isRaisedFloor(box)) continue;
    const [bx0, bz0, bx1, bz1] = boxCellRange16(box);
    const top = box.to_16[1] / U;
    for (let z = Math.max(b.z0, bz0); z <= Math.min(b.z1, bz1); z += 1)
      for (let x = Math.max(b.x0, bx0); x <= Math.min(b.x1, bx1); x += 1)
        addOccupied(out, packCellKey(x, z), top - 1 / U, top + 1 / U);
  }
  return out;
};

export const hasSurfaceSupport = (
  s: StructuralOccupancy,
  extra: ReadonlyOccupiedMap,
  x: number,
  y: number,
  z: number,
): boolean => {
  const k = packCellKey(x, z);
  return Math.abs(y - s.bounds.floorY) <= 1e-3
    ? !s.unsupportedFloor.has(k)
    : hasSpanSupport(s.floorSupports, k, y) || hasSpanSupport(extra, k, y);
};

const rasterizeCellSolids = (
  spans: readonly { readonly y0: number; readonly y1: number }[] | undefined,
  surfaceY: number,
  current: number,
): number =>
  spans
    ? spans.reduce(
        (free, { y0, y1 }) => (y1 > surfaceY ? Math.min(free, Math.max(0, y0 - surfaceY)) : free),
        current,
      )
    : current;

const rasterizeBoxesInto = (
  boxes: readonly ClearanceBox[],
  b: InteriorBounds,
  headroom: Float64Array,
  surfaceAt: (idx: number) => number,
  clip: ZoneFootprint,
): void => {
  for (const box of boxes) {
    if (!isClearanceObstacle(box)) continue;
    const [bx0, bz0, bx1, bz1] = boxCellRange16(box);
    for (let z = Math.max(clip.z0, bz0); z <= Math.min(clip.z1, bz1); z += 1)
      for (let x = Math.max(clip.x0, bx0); x <= Math.min(clip.x1, bx1); x += 1) {
        const i = cellIndex(b, x, z);
        const surface16 = surfaceAt(i) * U;
        if (box.to_16[1] - surface16 <= MAX_STEP_OVER_16) continue;
        headroom[i] = Math.min(headroom[i]!, Math.max(0, (box.from_16[1] - surface16) / U));
      }
  }
};

export const rasterizeLevelHeadroom = (
  s: StructuralOccupancy,
  extra: ReadonlyOccupiedMap,
  boxes: readonly ClearanceBox[],
  clip: ZoneFootprint,
  surfaceAt: (idx: number) => number,
  groundLevel: boolean,
): Float64Array => {
  const b = s.bounds;
  const headroom = new Float64Array(boundsWidth(b) * boundsDepth(b));
  for (let z = clip.z0; z <= clip.z1; z += 1)
    for (let x = clip.x0; x <= clip.x1; x += 1) {
      const [idx, k] = [cellIndex(b, x, z), packCellKey(x, z)];
      const surfY = surfaceAt(idx);
      const blocked =
        !isInsideBounds(b, x, z) ||
        !hasSurfaceSupport(s, extra, x, surfY, z) ||
        (groundLevel && (s.partitionCells.has(k) || s.stairs.stepCells.has(k)));
      headroom[idx] = blocked
        ? 0
        : rasterizeCellSolids(s.gridSolids.get(k), surfY, Math.max(0, b.ceilY - surfY));
    }
  rasterizeBoxesInto(boxes, b, headroom, surfaceAt, clip);
  return headroom;
};

const floodRegion = (
  b: InteriorBounds,
  headroom: Float64Array,
  regions: Int32Array,
  start: number,
  id: number,
  surfaces?: Float64Array,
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
      if (surfaces && Math.abs(surfaces[next]! - surfaces[cur]!) > STEP_TOLERANCE_B) continue;
      regions[next] = id;
      queue.push(next);
    }
  }
};

export const labelRegions = (
  b: InteriorBounds,
  headroom: Float64Array,
  surfaces?: Float64Array,
): Int32Array => {
  const regions = new Int32Array(headroom.length);
  let nextId = 1;
  for (let start = 0; start < headroom.length; start += 1) {
    if (regions[start] !== 0 || headroom[start]! < MIN_VANILLA_HEADROOM_BLOCKS) continue;
    floodRegion(b, headroom, regions, start, nextId++, surfaces);
  }
  return regions;
};

const resolveElevatedDoorRegion = (
  room: InteriorRoomInput,
  g: { readonly bounds: InteriorBounds; readonly regions: Int32Array },
  y: number,
  zr: ZoneFootprint,
): number | undefined => {
  let blocked: 0 | undefined;
  for (const door of room.openings) {
    if (isWindowOpening(door) || Math.abs(door.from[1] - y) > 0.5) continue;
    const [x, , z] = openingInwardCell(door);
    if (!inZoneRect(zr, x, z)) continue;
    const r = regionAt(g, x, z);
    if (r !== 0) return r;
    blocked = 0;
  }
  return blocked;
};

const resolveMezzanineStairRegion = (
  room: InteriorRoomInput,
  g: { readonly bounds: InteriorBounds; readonly regions: Int32Array },
  y: number,
  zoneId?: string,
): number | undefined => {
  const mez = room.volumes.find(
    (v) =>
      v.kind === 'mezzanine' &&
      (zoneId ? v.id === zoneId : Math.abs(walkingSurfaceY(room, v) - y) <= 0.5),
  );
  if (mez?.kind !== 'mezzanine' || !mez.stair_at) return undefined;
  const deck = rectToFootprint(resolveMezzanineRect(room, mez));
  const [sx, sz] = mez.stair_at;
  if (inZoneRect(deck, sx, sz)) return regionAt(g, sx, sz);
  for (const [dx, dz] of DIRS_4) {
    if (!inZoneRect(deck, sx + dx, sz + dz)) continue;
    const r = regionAt(g, sx + dx, sz + dz);
    if (r !== 0) return r;
  }
  return 0;
};

const largestRegionId = (regions: Int32Array): number => {
  const counts = new Map<number, number>();
  let [bestId, bestCount] = [0, 0];
  for (const id of regions) {
    if (id === 0) continue;
    const next = (counts.get(id) ?? 0) + 1;
    counts.set(id, next);
    if (next > bestCount || (next === bestCount && id < bestId)) [bestId, bestCount] = [id, next];
  }
  return bestId;
};

const resolveElevatedEntryRegion = (
  room: InteriorRoomInput,
  g: { readonly bounds: InteriorBounds; readonly regions: Int32Array },
  y: number,
  zr: ZoneFootprint,
  zoneId?: string,
): number => {
  const doorRegion = resolveElevatedDoorRegion(room, g, y, zr);
  if (doorRegion) return doorRegion;
  const landings = (room.stairs ?? [])
    .flatMap((st) => [...st.exit_cells, ...st.entry_cells])
    .filter(([cx, cy, cz]) => Math.abs(cy - y) <= 0.5 && inZoneRect(zr, cx, cz));
  const stairRegion =
    landings.length > 0
      ? (landings.map(([cx, , cz]) => regionAt(g, cx, cz)).find((id) => id !== 0) ?? 0)
      : undefined;
  if (stairRegion) return stairRegion;
  return (
    resolveMezzanineStairRegion(room, g, y, zoneId) ??
    doorRegion ??
    stairRegion ??
    largestRegionId(g.regions)
  );
};

export const collectElevatedLevel = (
  room: InteriorRoomInput,
  s: StructuralOccupancy,
  extra: ReadonlyOccupiedMap,
  boxes: readonly ClearanceBox[],
  y: number,
  zoneId?: string,
): ReadonlySet<number> => {
  const b = s.bounds;
  const raw = zoneId ? resolveZoneRect(room, zoneId) : b;
  const zr = {
    x0: Math.max(b.x0, raw.x0),
    x1: Math.min(b.x1, raw.x1),
    z0: Math.max(b.z0, raw.z0),
    z1: Math.min(b.z1, raw.z1),
  };
  const regions = labelRegions(
    b,
    rasterizeLevelHeadroom(s, extra, boxes, zr, () => y, false),
  );
  const entry = resolveElevatedEntryRegion(room, { bounds: b, regions }, y, zr, zoneId);
  const keys = new Set<number>();
  if (entry === 0) return keys;
  for (let z = zr.z0; z <= zr.z1; z += 1)
    for (let x = zr.x0; x <= zr.x1; x += 1)
      if (regions[cellIndex(b, x, z)] === entry) keys.add(packCellKey(x, z));
  return keys;
};
