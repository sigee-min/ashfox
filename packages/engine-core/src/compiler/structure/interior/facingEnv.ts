import type { CardinalFacing } from '../../../project/structure/contract';
import { OPPOSITE } from '../gridQuery';
import type { InteriorPropKind, InteriorPropSpec, InteriorRoomInput } from './contract';
import { packCellKey } from '../tiles/voxelKey';
import { isInsideBounds, type StructuralOccupancy } from './occupancy';
import { propCellRect, snapRotateFacing } from './propFootprint';
import { resolveZoneRect, type ZoneFootprint } from './zoneRect';

export { propCellRect };
export type CellRect = ZoneFootprint;

export const FACING_DIR: Readonly<Record<CardinalFacing, readonly [number, number]>> = {
  north: [0, -1],
  south: [0, 1],
  east: [1, 0],
  west: [-1, 0],
};

type PropRole =
  | 'fixed_seat'
  | 'movable_seat'
  | 'focal'
  | 'wall_backed'
  | 'front_access'
  | 'perimeter_access'
  | 'station_hook'
  | 'hinge_hook'
  | 'ceiling_light_hook'
  | 'hearth_hooks'
  | 'tech_hooks'
  | 'casual_floor_jitter';

/** Exhaustive roles for lowered props, shared by placement, facing, audit and hook emission.
 * Access requirements are independent of station hooks. A dining set is a focal prop;
 * its generated chairs, not the table itself, provide sit hooks.
 */
const PROP_ROLE_PROFILE: Readonly<Record<InteriorPropKind, readonly PropRole[]>> = {
  table: ['focal', 'perimeter_access', 'station_hook'],
  l_counter: ['focal', 'front_access', 'station_hook'],
  sofa: ['fixed_seat'],
  shelving: ['wall_backed', 'front_access'],
  terminal: ['focal', 'front_access', 'station_hook', 'tech_hooks'],
  console_terminal: ['focal', 'front_access', 'station_hook', 'tech_hooks'],
  dining_set: ['focal', 'perimeter_access', 'station_hook'],
  hearth_lounge: [],
  study_nook: [],
  tavern_bar: [],
  bedroom_suite: [],
  low_table: ['focal', 'perimeter_access', 'station_hook'],
  cushion: ['movable_seat'],
  chair: ['movable_seat'],
  swivel_chair: ['movable_seat'],
  stool: ['movable_seat'],
  bed: ['wall_backed', 'perimeter_access', 'station_hook'],
  nightstand: ['wall_backed', 'front_access', 'station_hook'],
  wardrobe: ['wall_backed', 'front_access', 'hinge_hook'],
  fireplace: ['focal', 'wall_backed', 'front_access', 'hearth_hooks'],
  barrel_rack: ['front_access'],
  display_case: ['wall_backed', 'front_access', 'hinge_hook'],
  cabinet: ['wall_backed', 'front_access', 'hinge_hook'],
  holo_screen: ['focal', 'front_access', 'tech_hooks'],
  counter: ['focal', 'front_access', 'station_hook'],
  wall_shelf: ['wall_backed'],
  rug: [],
  pendant: ['ceiling_light_hook'],
  chandelier: ['ceiling_light_hook'],
  custom_prop: [],
  cooking_stove: ['focal', 'wall_backed', 'perimeter_access', 'station_hook', 'hearth_hooks'],
  pot_rack: [],
  washstand: ['wall_backed', 'perimeter_access', 'station_hook'],
  loom: ['perimeter_access', 'station_hook'],
  woodpile: ['casual_floor_jitter'],
  grain_sacks: ['casual_floor_jitter'],
  linen_basket: ['casual_floor_jitter'],
  spice_shelf: ['wall_backed'],
  tool_rack: ['wall_backed'],
  quench_trough: ['perimeter_access', 'station_hook'],
  anvil: ['perimeter_access', 'station_hook'],
  bench: ['fixed_seat', 'casual_floor_jitter'],
};

export const hasPropRole = (kind: InteriorPropKind, role: PropRole): boolean =>
  PROP_ROLE_PROFILE[kind].includes(role);

// The string membership keys also accept source AST kinds before aliases are lowered.
const kindsWithRole = (...roles: readonly PropRole[]): ReadonlySet<string> =>
  new Set(
    Object.entries(PROP_ROLE_PROFILE)
      .filter(([, profile]) => roles.some((role) => profile.includes(role)))
      .map(([kind]) => kind),
  );

export const SEAT_PROP_KINDS = kindsWithRole('fixed_seat', 'movable_seat');
export const FOCAL_PROP_KINDS = kindsWithRole('focal');
export const WALL_BACKED_KINDS = kindsWithRole('wall_backed');
export const STATION_ACCESS_KINDS = kindsWithRole('front_access', 'perimeter_access');
export const FRONT_ACCESS_KINDS = kindsWithRole('front_access');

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
export interface InteriorEnv extends Pick<
  StructuralOccupancy,
  'bounds' | 'partitionCells' | 'gridSolids' | 'unsupportedFloor' | 'floorSupports'
> {
  readonly room: InteriorRoomInput;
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
