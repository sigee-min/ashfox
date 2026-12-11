import type { CardinalFacing } from '../../../project/structure/contract';
import { OPPOSITE } from '../gridQuery';
import type { InteriorPropKind, InteriorPropSpec, InteriorRoomInput } from './contract';
import { packCellKey } from '../tiles/voxelKey';
import { isInsideBounds, type InteriorBounds } from './occupancy';
import { propCellRect, resolveZoneRect, snapRotateFacing, type ZoneFootprint } from './zoneRect';

export { propCellRect };
export type CellRect = ZoneFootprint;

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
  'cushion',
  'bench',
]);

export const FOCAL_PROP_KINDS: ReadonlySet<InteriorPropKind> = new Set([
  'table',
  'dining_set',
  'low_table',
  'counter',
  'l_counter',
  'terminal',
  'console_terminal',
  'fireplace',
  'cooking_stove',
  'holo_screen',
]);

export const WALL_BACKED_KINDS: ReadonlySet<InteriorPropKind> = new Set([
  'shelving',
  'cabinet',
  'wardrobe',
  'display_case',
  'fireplace',
  'cooking_stove',
  'wall_shelf',
  'spice_shelf',
  'tool_rack',
  'washstand',
  'bed',
  'nightstand',
]);

export const STATION_ACCESS_KINDS: ReadonlySet<InteriorPropKind> = new Set([
  'counter',
  'l_counter',
  'terminal',
  'console_terminal',
  'holo_screen',
  'fireplace',
  'cooking_stove',
  'shelving',
  'cabinet',
  'wardrobe',
  'display_case',
  'barrel_rack',
  'bed',
  'nightstand',
  'table',
  'low_table',
  'dining_set',
  'washstand',
  'loom',
  'anvil',
  'quench_trough',
]);

export const FRONT_ACCESS_KINDS: ReadonlySet<InteriorPropKind> = new Set([
  'counter',
  'l_counter',
  'terminal',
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

/** Walls and floor partitions a prop can face into or back onto. */
export interface InteriorEnv {
  readonly room: InteriorRoomInput;
  readonly bounds: InteriorBounds;
  readonly partitionCells: ReadonlySet<number>;
}

export const isWallOrPartitionCell = (
  env: InteriorEnv,
  x: number,
  z: number,
  y: number,
  zoneId?: string,
): boolean => {
  if (!isInsideBounds(env.bounds, x, z)) return true;
  const onFloor = y <= env.bounds.floorY + 0.8;
  if (onFloor && env.partitionCells.has(packCellKey(x, z))) return true;
  if (zoneId && !onFloor) {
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
  let openRays = frontCellsOfRect(rect, facing);
  for (let dist = 1; dist <= maxDist && openRays.length > 0; dist += 1) {
    const step = dist - 1;
    const nextRays: (readonly [number, number])[] = [];
    for (const ray of openRays) {
      const [bx, bz] = ray;
      const [cx, cz] = [bx + dx * step, bz + dz * step];
      if (isWallOrPartitionCell(env, cx, cz, y)) continue;
      const hit = findPropAtCell(cx, cz, y, selfId, props);
      if (hit && FOCAL_PROP_KINDS.has(hit.kind)) return { prop: hit, dist };
      // Only an empty cell lets this ray advance; wall and furniture hits end it.
      if (!hit) nextRays.push(ray);
    }
    openRays = nextRays;
  }
  return null;
};
