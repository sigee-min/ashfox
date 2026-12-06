import type { CardinalFacing } from '../../../project/structure/contract';
import { OPPOSITE } from '../gridQuery';
import {
  SUBVOXEL_UNITS_PER_BLOCK,
  type InteriorPropKind,
  type InteriorPropSpec,
  type InteriorRoomInput,
  type SubVoxelBoxIR,
} from './contract';
import { packCellKey } from '../tiles/voxelKey';
import { addPartitionCells, collectStairCells, isNonWalkObstacle } from './solverPath';
import {
  addOccupied,
  boxCellRange16,
  collectDoorClearZones,
  resolveZoneRect,
  snapRotateFacing,
  type OccupiedMap,
} from './zoneRect';

export interface CellRect {
  readonly x0: number;
  readonly x1: number;
  readonly z0: number;
  readonly z1: number;
}

export const FACING_DIR: Readonly<Record<CardinalFacing, readonly [number, number]>> = {
  north: [0, -1],
  south: [0, 1],
  east: [1, 0],
  west: [-1, 0],
};

export const SEAT_PROP_KINDS: ReadonlySet<InteriorPropKind> = new Set([
  'chair',
  'swivel_chair',
  'stool',
  'sofa',
  'sofas',
  'cushion',
  'cushions',
]);

export const FOCAL_PROP_KINDS: ReadonlySet<InteriorPropKind> = new Set([
  'table',
  'tables',
  'dining_set',
  'low_table',
  'counter',
  'l_counter',
  'terminal',
  'terminals',
  'console_terminal',
  'fireplace',
  'holo_screen',
]);

export const WALL_BACKED_KINDS: ReadonlySet<InteriorPropKind> = new Set([
  'shelving',
  'cabinet',
  'wardrobe',
  'display_case',
  'fireplace',
  'wall_shelf',
  'bed',
  'nightstand',
]);

export const STATION_ACCESS_KINDS: ReadonlySet<InteriorPropKind> = new Set([
  'counter',
  'l_counter',
  'terminal',
  'terminals',
  'console_terminal',
  'holo_screen',
  'fireplace',
  'shelving',
  'cabinet',
  'wardrobe',
  'display_case',
  'barrel_rack',
  'bed',
  'nightstand',
  'table',
  'tables',
  'low_table',
  'dining_set',
]);

export const FRONT_ACCESS_KINDS: ReadonlySet<InteriorPropKind> = new Set([
  'counter',
  'l_counter',
  'terminal',
  'terminals',
  'console_terminal',
  'holo_screen',
  'fireplace',
  'shelving',
  'cabinet',
  'wardrobe',
  'display_case',
  'barrel_rack',
  'nightstand',
]);

export const effectiveFacingFor = (facing: CardinalFacing, rotationDeg?: number): CardinalFacing =>
  rotationDeg !== undefined ? snapRotateFacing(facing, rotationDeg).facing : facing;

export const effectivePropFacing = (spec: InteriorPropSpec): CardinalFacing =>
  effectiveFacingFor(spec.facing, spec.rotation_deg);

export const propCellRect = (
  spec: InteriorPropSpec,
  facingOverride: CardinalFacing = spec.facing,
): CellRect => {
  const [wB, dB] = spec.size ?? [1, 1];
  const [rw, rd] = facingOverride === 'east' || facingOverride === 'west' ? [dB, wB] : [wB, dB];
  const u = SUBVOXEL_UNITS_PER_BLOCK;
  const [x0, z0, x1, z1] = boxCellRange16({
    from_16: [spec.at[0] * u, 0, spec.at[2] * u],
    to_16: [(spec.at[0] + rw) * u, u, (spec.at[2] + rd) * u],
    pivot_16: [(spec.at[0] + rw / 2) * u, 0, (spec.at[2] + rd / 2) * u],
    rotation_y_deg: spec.rotation_deg ?? 0,
  });
  return { x0, x1, z0, z1 };
};

export const frontCellsOfRect = (
  rect: CellRect,
  facing: CardinalFacing,
): readonly (readonly [number, number])[] => {
  const out: [number, number][] = [];
  if (facing === 'north' || facing === 'south') {
    const z = facing === 'north' ? rect.z0 - 1 : rect.z1 + 1;
    for (let x = rect.x0; x <= rect.x1; x += 1) out.push([x, z]);
  } else {
    const x = facing === 'west' ? rect.x0 - 1 : rect.x1 + 1;
    for (let z = rect.z0; z <= rect.z1; z += 1) out.push([x, z]);
  }
  return out;
};

export const backCellsOfRect = (
  rect: CellRect,
  facing: CardinalFacing,
): readonly (readonly [number, number])[] => frontCellsOfRect(rect, OPPOSITE[facing]);

export const sideCellsOfRect = (
  rect: CellRect,
  facing: CardinalFacing,
): readonly (readonly [number, number])[] => {
  const out: [number, number][] = [];
  if (facing === 'north' || facing === 'south') {
    for (let z = rect.z0; z <= rect.z1; z += 1) {
      out.push([rect.x0 - 1, z], [rect.x1 + 1, z]);
    }
  } else {
    for (let x = rect.x0; x <= rect.x1; x += 1) {
      out.push([x, rect.z0 - 1], [x, rect.z1 + 1]);
    }
  }
  return out;
};

export interface InteriorEnv {
  readonly room: InteriorRoomInput;
  readonly floorY: number;
  readonly ix0: number;
  readonly ix1: number;
  readonly iz0: number;
  readonly iz1: number;
  readonly partitionWall: ReadonlySet<number>;
  readonly structBlocked: OccupiedMap;
  readonly doorClear: OccupiedMap;
  readonly stairCells: OccupiedMap;
}

const collectPartitionWalls = (room: InteriorRoomInput, floorY: number): ReadonlySet<number> => {
  const partitionWall = new Set<number>();
  for (const vol of room.volumes) {
    if (vol.kind !== 'partition') continue;
    addPartitionCells(room, vol, (k, y0) => {
      if (y0 < floorY + 2) partitionWall.add(k);
    });
  }
  return partitionWall;
};

const collectStructBlocked = (structuralBoxes: readonly SubVoxelBoxIR[]): OccupiedMap => {
  const structBlocked: OccupiedMap = new Map();
  const u = SUBVOXEL_UNITS_PER_BLOCK;
  for (const box of structuralBoxes) {
    const tag = box.semantic_tag ?? '';
    if (isNonWalkObstacle(tag) || box.to_16[1] - box.from_16[1] <= 3.5) continue;
    const [bx0, bz0, bx1, bz1] = boxCellRange16(box);
    for (let z = bz0; z <= bz1; z += 1) {
      for (let x = bx0; x <= bx1; x += 1) {
        addOccupied(structBlocked, packCellKey(x, z), box.from_16[1] / u, box.to_16[1] / u);
      }
    }
  }
  return structBlocked;
};

export const buildInteriorEnv = (
  room: InteriorRoomInput,
  structuralBoxes: readonly SubVoxelBoxIR[] = [],
): InteriorEnv => {
  const floorY = room.bounds_from[1] + 1;
  return {
    room,
    floorY,
    ix0: room.bounds_from[0] + 1,
    ix1: room.bounds_to[0] - 1,
    iz0: room.bounds_from[2] + 1,
    iz1: room.bounds_to[2] - 1,
    partitionWall: collectPartitionWalls(room, floorY),
    structBlocked: collectStructBlocked(structuralBoxes),
    doorClear: collectDoorClearZones(room.openings),
    stairCells: collectStairCells(room),
  };
};

export const isWallOrPartitionCell = (
  env: InteriorEnv,
  x: number,
  z: number,
  y: number,
  zoneId?: string,
): boolean => {
  if (x < env.ix0 || x > env.ix1 || z < env.iz0 || z > env.iz1) return true;
  if (y <= env.floorY + 0.8 && env.partitionWall.has(packCellKey(x, z))) return true;
  if (zoneId && y > env.floorY + 0.8) {
    const zr = resolveZoneRect(env.room, zoneId);
    return x < zr.x0 || x > zr.x1 || z < zr.z0 || z > zr.z1;
  }
  return false;
};

export const findPropAtCell = (
  x: number,
  z: number,
  y: number,
  selfId: string,
  props: readonly InteriorPropSpec[],
): InteriorPropSpec | undefined =>
  props.find((other) => {
    if (other.id === selfId || other.kind === 'rug' || other.kind === 'wall_shelf') return false;
    if (other.mount_on === 'ceiling') return false;
    if (Math.abs(other.at[1] - y) > 0.85) return false;
    const r = propCellRect(other);
    return x >= r.x0 && x <= r.x1 && z >= r.z0 && z <= r.z1;
  });

export const findFocalAlongRay = (
  rect: CellRect,
  facing: CardinalFacing,
  y: number,
  selfId: string,
  env: InteriorEnv,
  props: readonly InteriorPropSpec[],
  maxDist = 2,
): { readonly prop: InteriorPropSpec; readonly dist: number } | null => {
  const [dx, dz] = FACING_DIR[facing];
  const baseFront = frontCellsOfRect(rect, facing);
  for (let dist = 1; dist <= maxDist; dist += 1) {
    const step = dist - 1;
    for (const [bx, bz] of baseFront) {
      const [cx, cz] = [bx + dx * step, bz + dz * step];
      if (isWallOrPartitionCell(env, cx, cz, y)) continue;
      const hit = findPropAtCell(cx, cz, y, selfId, props);
      if (hit && FOCAL_PROP_KINDS.has(hit.kind)) return { prop: hit, dist };
    }
  }
  return null;
};
