import { STRUCTURE_COORDINATE_LIMIT } from '../../../project/structure/bounds';
import {
  type CellSpan,
  type InteriorBounds,
  type OccupiedMap,
  type ReadonlyOccupiedMap,
  rectToFootprint,
  resolveMezzanineRect,
  resolveMezzanineYOffset,
  resolvePlatformRect,
  type StairMasks,
  type StructuralOccupancy,
  type ZoneFootprint,
} from './shellTypes';
import {
  boxCellRange16,
  orientedPropFootprint,
  propCellRect,
  propFootprintCoords,
  snapRotateFacing,
} from './propFootprint';
import { type CardinalFacing, type IntVec3 } from '../../../project/structure/contract';
import type { InteriorVolumeAst } from '../../../project/structure/interiorDef';
import {
  type ClearanceBox,
  type InteriorPropSpec,
  type InteriorRoomInput,
  type InteriorVolumeSpec,
  MIN_VANILLA_HEADROOM_BLOCKS,
  type PartitionVolumeSpec,
  type StructureOpeningMeta,
  type StructureRoomMeta,
  SUBVOXEL_UNITS_PER_BLOCK,
  type SubVoxelBoxIR,
} from '../contract';
import { MAX_STEP_HEIGHT, type GridOccupancyQuery } from '../meta/physics';
import { classifyFootprintCell, OPPOSITE, OUTWARD } from '../spatial';
import { packCellKey } from '../tiles';

export const STEP_TOLERANCE_B = MAX_STEP_HEIGHT + 1 / SUBVOXEL_UNITS_PER_BLOCK;

export const resolveZoneRect = (room: InteriorRoomInput, zoneId?: string): ZoneFootprint => {
  if (zoneId) {
    const vol: InteriorVolumeSpec | undefined = room.volumes.find((v) => v.id === zoneId);
    if (vol?.kind === 'platform' || vol?.kind === 'sunken')
      return rectToFootprint(resolvePlatformRect(room, vol));
    if (vol?.kind === 'mezzanine') return rectToFootprint(resolveMezzanineRect(room, vol));
  }
  return {
    x0: room.bounds_from[0] + 1,
    x1: room.bounds_to[0] - 1,
    z0: room.bounds_from[2] + 1,
    z1: room.bounds_to[2] - 1,
  };
};

export const resolvePartitionSpan = (
  room: Pick<InteriorRoomInput, 'bounds_from' | 'bounds_to'>,
  spec: Pick<PartitionVolumeSpec, 'axis' | 'at_pos' | 'span_from' | 'span_to'>,
): readonly [number, number] | null => {
  const ax = spec.axis === 'x';
  const minU = (ax ? room.bounds_from[0] : room.bounds_from[2]) + 1;
  const maxU = (ax ? room.bounds_to[0] : room.bounds_to[2]) - 1;
  const minF = (ax ? room.bounds_from[2] : room.bounds_from[0]) + 1;
  const maxF = (ax ? room.bounds_to[2] : room.bounds_to[0]) - 1;
  if (spec.at_pos < minF || spec.at_pos > maxF) return null;
  const lo = Math.max(minU, spec.span_from);
  const hi = Math.min(maxU, spec.span_to);
  return lo > hi || hi - lo + 1 > STRUCTURE_COORDINATE_LIMIT ? null : [lo, hi];
};

export const resolveLocalPartition = (
  room: Pick<InteriorRoomInput, 'bounds_from' | 'bounds_to'>,
  ast: Extract<InteriorVolumeAst, { kind: 'partition' }>,
): Omit<PartitionVolumeSpec, 'profile'> & { readonly style: string } => {
  const [u, f] = ast.axis === 'x' ? ([0, 2] as const) : ([2, 0] as const);
  const resolved = {
    ...ast,
    at_pos: ast.at_pos > 0 ? ast.at_pos : Math.floor((room.bounds_from[f] + room.bounds_to[f]) / 2),
    span_from: ast.span_from ?? room.bounds_from[u] + 1,
    span_to: ast.span_to ?? room.bounds_to[u] - 1,
  };
  const span = resolvePartitionSpan(room, resolved);
  const doorAt = ast.doorway_at ?? Math.floor((resolved.span_from + resolved.span_to) / 2);
  const authoredWidth = ast.doorway_width === 0 ? 0 : Math.max(2, ast.doorway_width ?? 2);
  const start = Math.max(span?.[0] ?? resolved.span_from, doorAt);
  const width = span ? Math.max(0, Math.min(span[1] + 1, doorAt + authoredWidth) - start) : 0;
  return {
    ...resolved,
    doorway_at: width > 0 ? start : resolved.span_from,
    doorway_width: width,
  };
};

export const openingInwardCell = (op: StructureOpeningMeta): IntVec3 => {
  const [dx, dz] = OUTWARD[OPPOSITE[op.side]];
  return [
    Math.floor((op.from[0] + op.to[0]) / 2) + dx,
    op.from[1],
    Math.floor((op.from[2] + op.to[2]) / 2) + dz,
  ];
};

export const addOccupied = (map: OccupiedMap, k: number, y0: number, y1: number): void => {
  const list = map.get(k);
  if (list) list.push({ y0, y1 });
  else map.set(k, [{ y0, y1 }]);
};

export const isCellBlockedAt = (map: ReadonlyOccupiedMap, k: number, span: CellSpan): boolean =>
  map.get(k)?.some((s) => s.y0 < span.y1 - 1e-3 && span.y0 < s.y1 - 1e-3) ?? false;

export const propHeight = (profile: InteriorPropSpec['profile']) =>
  profile ? profile.bounds.max[1] - profile.bounds.min[1] : 1.5;

export const propSpanY = (spec: InteriorPropSpec): CellSpan => ({
  y0: spec.at[1],
  y1: spec.at[1] + propHeight(spec.profile),
});

export const isWindow = (op: StructureOpeningMeta) =>
  op.kind === 'window' || op.kind === 'bay_window';

const collectDoorClearZones = (
  openings: readonly StructureOpeningMeta[],
  bounds: InteriorBounds,
): OccupiedMap => {
  const zones: OccupiedMap = new Map();
  for (const op of openings) {
    if (isWindow(op)) continue;
    const [dx, dz] = OUTWARD[OPPOSITE[op.side]];
    const [y0, y1] = [op.from[1], op.to[1] + 1];
    for (let z = op.from[2]; z <= op.to[2]; z += 1) {
      for (let x = op.from[0]; x <= op.to[0]; x += 1) {
        for (const depth of [1, 2]) {
          const ix = x + dx * depth,
            iz = z + dz * depth;
          if (isInsideBounds(bounds, ix, iz)) addOccupied(zones, packCellKey(ix, iz), y0, y1);
        }
      }
    }
  }
  return zones;
};

const collectWindowZones = (openings: readonly StructureOpeningMeta[]): OccupiedMap => {
  const zones: OccupiedMap = new Map();
  for (const o of openings) {
    if (!isWindow(o)) continue;
    const [x, , z] = openingInwardCell(o);
    addOccupied(zones, packCellKey(x, z), o.from[1], o.to[1] + 1);
  }
  return zones;
};

/** Inclusive walkable cell bounds of a room plus its floor, slab, ceiling, and footprint shape. */
/** Boxes whose top is at most this far above their base can be stepped over. */
export const MAX_STEP_OVER_16 = 3.5;

export const openingBlocked = (
  op: StructureOpeningMeta,
  boxes: readonly ClearanceBox[],
): boolean => {
  const window = isWindow(op);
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
    return (
      window &&
      box.fixture !== 'overhead' &&
      box.fixture !== 'truss' &&
      ix >= bx0 &&
      ix <= bx1 &&
      iz >= bz0 &&
      iz <= bz1
    );
  });
};

export const isPassable = (p: InteriorPropSpec): boolean =>
  p.profile?.collision === 'none' || p.profile?.collision === 'flat';

export const isClearanceObstacle = ({ collides, fixture }: ClearanceBox): boolean =>
  fixture === 'overhead' ||
  fixture === 'story' ||
  (collides && fixture !== 'platform' && fixture !== 'edge' && fixture !== 'rail');

export const isRaisedFloor = ({ fixture }: ClearanceBox): boolean =>
  fixture === 'deck' || fixture === 'platform';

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

const collectStairMasks = (room: InteriorRoomInput, b: InteriorBounds): StairMasks => {
  const stepCells = new Set<number>();
  const headroomCells = new Set<number>();
  const landingCells = new Set<number>();
  for (const st of room.stairs ?? []) {
    for (const [x, y, z] of st.stepCells) {
      const k = packCellKey(x, z);
      const below = y <= b.slabY && y + 3 >= b.slabY;
      if ((y >= b.floorY && y <= b.floorY + 2) || below) stepCells.add(k);
      if (isInsideBounds(b, x, z) && ((y >= b.slabY && y <= b.ceilY) || below))
        headroomCells.add(k);
    }
    for (const [x, y, z] of [...st.entryCells, ...st.exitCells]) {
      if (y === b.floorY && isInsideBounds(b, x, z)) landingCells.add(packCellKey(x, z));
    }
  }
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
  for (const st of room.stairs ?? []) {
    for (const [x, y, z] of [...st.entryCells, ...st.exitCells]) {
      if (y === b.floorY) addOccupied(out, packCellKey(x, z), b.floorY, b.floorY + 2);
    }
  }
  return out;
};

/** Block columns a partition stands in, read from the boxes its profile emitted. */
const partitionColumns = (boxes: readonly SubVoxelBoxIR[]): ReadonlySet<number> => {
  const cells = new Set<number>();
  for (const box of boxes) {
    if (box.fixture !== 'divider') continue;
    const [x0, z0, x1, z1] = boxCellRange16(box);
    for (let z = z0; z <= z1; z += 1)
      for (let x = x0; x <= x1; x += 1) cells.add(packCellKey(x, z));
  }
  return cells;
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
      for (let y = b.slabY; y <= b.ceilY; y += 1) {
        for (const box of physics.collisionAt(x, y, z)) {
          const y0 = Math.max(b.floorY, y + box.from[1] / SUBVOXEL_UNITS_PER_BLOCK);
          const y1 = y + box.to[1] / SUBVOXEL_UNITS_PER_BLOCK;
          if (y1 > y0) addOccupied(gridSolids, k, y0, y1);
        }
        if (physics.isFloorSupported(x, y + 1, z)) {
          for (const box of physics.solidAt(x, y, z)) {
            const top = y + box.to[1] / SUBVOXEL_UNITS_PER_BLOCK;
            addOccupied(floorSupports, k, top, top);
          }
        }
      }
    }
  }
  return { gridSolids, unsupportedFloor };
};

const collectVolumeSupports = (bounds: InteriorBounds, volumeBoxes: readonly SubVoxelBoxIR[]) => {
  const floorSupports: OccupiedMap = new Map();
  const ceilingSupports = new Set<number>();
  const ceiling16 = bounds.ceilY * SUBVOXEL_UNITS_PER_BLOCK;
  for (const box of volumeBoxes) {
    const [x0, z0, x1, z1] = boxCellRange16(box);
    if (isRaisedFloor(box) || box.fixture === 'grate') {
      const top = box.to_16[1] / SUBVOXEL_UNITS_PER_BLOCK;
      for (let z = z0; z <= z1; z += 1)
        for (let x = x0; x <= x1; x += 1) addOccupied(floorSupports, packCellKey(x, z), top, top);
    }
    if (
      box.fixture === 'truss' &&
      box.from_16[1] <= ceiling16 &&
      box.to_16[1] >= ceiling16 - SUBVOXEL_UNITS_PER_BLOCK / 4
    ) {
      for (let z = z0; z <= z1; z += 1)
        for (let x = x0; x <= x1; x += 1) ceilingSupports.add(packCellKey(x, z));
    }
  }
  return { floorSupports, ceilingSupports };
};

const shellLayout = (room: InteriorRoomInput, shape?: StructureRoomMeta['shape']) => {
  const bounds: InteriorBounds = {
    x0: room.bounds_from[0] + 1,
    x1: room.bounds_to[0] - 1,
    z0: room.bounds_from[2] + 1,
    z1: room.bounds_to[2] - 1,
    floorY: room.bounds_from[1] + 1,
    slabY: room.bounds_from[1],
    ceilY: room.bounds_to[1],
    ...(shape ? { shape } : {}),
  };
  const stairs = collectStairMasks(room, bounds);
  return { bounds, stairs };
};

/** Resolves the structural occupancy every later interior pass reads. */
export const resolveStructuralOccupancy = (
  room: InteriorRoomInput,
  volumeBoxes: readonly SubVoxelBoxIR[],
  physics: GridOccupancyQuery,
  shape?: StructureRoomMeta['shape'],
): StructuralOccupancy => {
  const { bounds, stairs } = shellLayout(room, shape);
  const partitionCells = partitionColumns(volumeBoxes);
  const solids: OccupiedMap = new Map();
  const doorClear = collectDoorClearZones(room.openings, bounds);
  for (const st of room.stairs ?? []) {
    for (const [x, y, z] of st.railCells ?? []) {
      if (y !== bounds.floorY || !isInsideBounds(bounds, x, z)) continue;
      const k = packCellKey(x, z);
      if (!stairs.landingCells.has(k) && !doorClear.has(k)) {
        addOccupied(solids, k, bounds.floorY, bounds.floorY + 1.5);
      }
    }
  }
  addSolidBoxes(volumeBoxes, solids);
  const { floorSupports, ceilingSupports } = collectVolumeSupports(bounds, volumeBoxes);
  const { gridSolids, unsupportedFloor } = collectGridOccupancy(bounds, physics, floorSupports);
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
    solidAt: physics.solidAt,
    unsupportedFloor,
    ceilingSupports,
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
  if (spec.profile) {
    const [left, back, right, front] = orientedPropFootprint(
      spec,
      spec.size ?? [1, 1],
      spec.facing,
      x,
      z,
    ).bounds;
    if (left < bounds.x0 || back < bounds.z0 || right > bounds.x1 + 1 || front > bounds.z1 + 1)
      return [x, spec.at[1], z];
  }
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
