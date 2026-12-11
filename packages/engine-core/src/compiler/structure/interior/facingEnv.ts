import { MAX_STRUCTURE_DIM, type CardinalFacing } from '../../../project/structure/contract';
import { OPPOSITE } from '../gridQuery';
import type { InteriorPropKind, InteriorPropSpec, InteriorRoomInput } from './contract';
import { packCellKey } from '../tiles/voxelKey';
import { isInsideBounds, type StructuralOccupancy } from './occupancy';
import type { BodySpan } from './propBody';
import { diningChairPoses, propCellRect, snapRotateFacing } from './propFootprint';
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
  pendant: [],
  chandelier: [],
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

interface FacingFootprint {
  readonly rect: CellRect;
  readonly cells: ReadonlySet<number>;
  readonly hasBodyCells: boolean;
}

interface FacingEntry {
  readonly order: number;
  readonly y: number;
  readonly blocksRay: boolean;
  prop: InteriorPropSpec;
  footprint: FacingFootprint;
}

const containsCell = (r: CellRect, x: number, z: number): boolean =>
  x >= r.x0 && x <= r.x1 && z >= r.z0 && z <= r.z1;

const buildFootprint = (spec: InteriorPropSpec, rect: CellRect): FacingFootprint => {
  const cells = new Set<number>();
  const area = (rect.x1 - rect.x0 + 1) * (rect.z1 - rect.z0 + 1);
  const hasBodyCells =
    rect.x0 <= rect.x1 && rect.z0 <= rect.z1 && area <= MAX_STRUCTURE_DIM * MAX_STRUCTURE_DIM;
  for (let z = rect.z0; z <= rect.z1; z += 1) {
    for (let x = rect.x0; x <= rect.x1; x += 1) cells.add(packCellKey(x, z));
  }
  if (hasBodyCells) {
    for (const chair of diningChairPoses(spec)) {
      cells.add(packCellKey(Math.floor(chair.cx), Math.floor(chair.cz)));
    }
  }
  return { rect, cells, hasBodyCells };
};

const blocksFacingRay = (p: InteriorPropSpec): boolean =>
  p.kind !== 'rug' && p.kind !== 'wall_shelf' && p.mount_on !== 'ceiling';

export interface FacingOccupancy {
  readonly rectFor: (prop: InteriorPropSpec, facing?: CardinalFacing) => CellRect;
  readonly atCell: (
    x: number,
    z: number,
    y: number,
    selfId: string,
    onVisit?: () => void,
  ) => InteriorPropSpec | undefined;
  readonly hasBodyAt: (
    key: number,
    candidate: InteriorPropSpec,
    span: BodySpan,
    propBodySpan: (prop: InteriorPropSpec) => BodySpan,
  ) => boolean;
}

const isMounted = ({ mount_on }: InteriorPropSpec): boolean =>
  mount_on === 'wall' || mount_on === 'ceiling';

class FacingIndex implements FacingOccupancy {
  private readonly cells = new Map<number, FacingEntry[]>();
  private readonly rects = new WeakMap<InteriorPropSpec, Map<CardinalFacing, CellRect>>();
  private readonly entries: readonly FacingEntry[];

  constructor(props: readonly InteriorPropSpec[]) {
    this.entries = props.map((prop, order) => {
      const entry: FacingEntry = {
        order,
        y: prop.at[1],
        blocksRay: blocksFacingRay(prop),
        prop,
        footprint: buildFootprint(prop, this.rectFor(prop)),
      };
      for (const key of entry.footprint.cells) this.addCell(key, entry);
      return entry;
    });
  }

  rectFor(prop: InteriorPropSpec, facing: CardinalFacing = prop.facing): CellRect {
    let facings = this.rects.get(prop);
    if (!facings) {
      facings = new Map();
      this.rects.set(prop, facings);
    }
    const cached = facings.get(facing);
    if (cached) return cached;
    const rect = propCellRect(prop, facing);
    facings.set(facing, rect);
    return rect;
  }

  atCell(
    x: number,
    z: number,
    y: number,
    selfId: string,
    onVisit?: () => void,
  ): InteriorPropSpec | undefined {
    const bucket = this.cells.get(packCellKey(x, z));
    if (!bucket) return undefined;
    for (const entry of bucket) {
      onVisit?.();
      if (
        entry.blocksRay &&
        entry.prop.id !== selfId &&
        Math.abs(entry.y - y) <= 0.85 &&
        containsCell(entry.footprint.rect, x, z)
      ) {
        return entry.prop;
      }
    }
    return undefined;
  }

  hasBodyAt(
    key: number,
    candidate: InteriorPropSpec,
    span: BodySpan,
    propBodySpan: (prop: InteriorPropSpec) => BodySpan,
  ): boolean {
    const candidateMounted = isMounted(candidate);
    return (
      this.cells.get(key)?.some(({ prop, footprint }) => {
        if (!footprint.hasBodyCells || prop.id === candidate.id || prop.kind === 'rug')
          return false;
        if (!candidateMounted && !isMounted(prop)) return false;
        const other = propBodySpan(prop);
        return other.y0 < span.y1 - 1e-3 && span.y0 < other.y1 - 1e-3;
      }) ?? false
    );
  }

  private addCell(key: number, entry: FacingEntry): void {
    const bucket = this.cells.get(key);
    if (!bucket) {
      this.cells.set(key, [entry]);
      return;
    }
    // A rotated prop keeps its original source precedence in newly occupied cells.
    if (bucket[bucket.length - 1]!.order < entry.order) {
      bucket.push(entry);
      return;
    }
    const next = bucket.findIndex((other) => other.order > entry.order);
    bucket.splice(next, 0, entry);
  }

  resolve(order: number, facing: CardinalFacing): InteriorPropSpec {
    const entry = this.entries[order]!;
    const prev = entry.prop;
    if (facing === prev.facing) return prev;
    const prop = { ...prev, facing };
    const rect = this.rectFor(prev, facing);
    this.rects.set(prop, new Map([[facing, rect]]));
    const next = buildFootprint(prop, rect);
    const oldCells = entry.footprint.cells;
    for (const key of oldCells) {
      if (next.cells.has(key)) continue;
      const bucket = this.cells.get(key)!;
      bucket.splice(bucket.indexOf(entry), 1);
      if (bucket.length === 0) this.cells.delete(key);
    }
    for (const key of next.cells) {
      if (!oldCells.has(key)) this.addCell(key, entry);
    }
    entry.prop = prop;
    entry.footprint = next;
    return prop;
  }
}

// The final immutable prop list is shared by circulation and semantic audit.
const facingIndexes = new WeakMap<readonly InteriorPropSpec[], FacingOccupancy>();
const EMPTY_PROPS: readonly InteriorPropSpec[] = [];

export const facingOccupancyFor = (props = EMPTY_PROPS): FacingOccupancy => {
  const cached = facingIndexes.get(props);
  if (cached) return cached;
  const index = new FacingIndex(props);
  facingIndexes.set(props, index);
  return index;
};

export const resolveIndexedFacings = (
  props: readonly InteriorPropSpec[],
  pick: (prop: InteriorPropSpec, index: FacingOccupancy) => CardinalFacing,
): readonly InteriorPropSpec[] => {
  const index = new FacingIndex(props);
  const resolved = props.map((prop, order) => index.resolve(order, pick(prop, index)));
  facingIndexes.set(resolved, index);
  return resolved;
};

export const findFocalAlongRay = (
  rect: CellRect,
  facing: CardinalFacing,
  y: number,
  selfId: string,
  env: InteriorEnv,
  index: FacingOccupancy,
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
      const hit = index.atCell(cx, cz, y, selfId);
      if (hit && FOCAL_PROP_KINDS.has(hit.kind)) return { prop: hit, dist };
      // Only an empty cell lets this ray advance; wall and furniture hits end it.
      if (!hit) nextRays.push(ray);
    }
    openRays = nextRays;
  }
  return null;
};
