import { CLOCKWISE_FACING } from '../../../project/structure/facings';
import type { CardinalFacing } from '../../../project/structure/contract';
import { MAX_STEP_HEIGHT } from '../meta/blockPhysics';
import { OPPOSITE } from '../gridQuery';
import { packCellKey } from '../tiles/voxelKey';
import {
  SUBVOXEL_UNITS_PER_BLOCK,
  type InteriorPropSpec,
  type InteriorRoomInput,
  type InteriorVolumeSpec,
} from './contract';
import {
  isGridAccessCell,
  isInsideBounds,
  isPassable,
  type StructuralOccupancy,
} from './occupancy';
import {
  effectiveFacingFor,
  effectivePropFacing,
  propCellRect,
  propFootprintCoords,
} from './propFootprint';
import {
  DIRS_4,
  isCellBlockedAt,
  resolveMezzanineYOffset,
  resolveZoneRect,
  type ZoneFootprint,
} from './zoneRect';

export type CellRect = ZoneFootprint;

const FACING_DIR: Readonly<Record<CardinalFacing, readonly [number, number]>> = {
  north: [0, -1],
  south: [0, 1],
  east: [1, 0],
  west: [-1, 0],
};

const STEP_TOLERANCE_B = MAX_STEP_HEIGHT + 1 / SUBVOXEL_UNITS_PER_BLOCK;

export const isSeat = (spec: InteriorPropSpec): boolean =>
  Boolean(spec.profile?.sockets.some((s) => s.schema === 'std.sit'));

export const isFocalProp = (spec: InteriorPropSpec): boolean =>
  Boolean(spec.profile?.sockets.some((s) => s.schema === 'std.station'));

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

const backCellsOfRect = (
  rect: CellRect,
  facing: CardinalFacing,
): readonly (readonly [number, number])[] => frontCellsOfRect(rect, OPPOSITE[facing]);

const sideCellsOfRect = (
  rect: CellRect,
  facing: CardinalFacing,
): readonly (readonly [number, number])[] => {
  const out: [number, number][] = [];
  if (facing === 'north' || facing === 'south') {
    for (let z = rect.z0; z <= rect.z1; z += 1) out.push([rect.x0 - 1, z], [rect.x1 + 1, z]);
  } else {
    for (let x = rect.x0; x <= rect.x1; x += 1) out.push([x, rect.z0 - 1], [x, rect.z1 + 1]);
  }
  return out;
};

export const profileAccessSides = (
  spec: InteriorPropSpec,
  rect: CellRect,
  facing = effectivePropFacing(spec),
) => {
  const turns = CLOCKWISE_FACING.indexOf(facing);
  return (spec.profile?.access ?? []).map((side) =>
    frontCellsOfRect(rect, CLOCKWISE_FACING[(CLOCKWISE_FACING.indexOf(side) + turns) % 4]!),
  );
};

/** Each declared approach side needs a reachable cell, including on a wide front. */
export const blockedAccessSides = (
  spec: InteriorPropSpec,
  rect: CellRect,
  open: (x: number, z: number) => boolean,
  facing = effectivePropFacing(spec),
): number =>
  profileAccessSides(spec, rect, facing).filter((side) => !side.some(([x, z]) => open(x, z)))
    .length;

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

interface FacingEntry {
  readonly order: number;
  readonly y: number;
  readonly blocksRay: boolean;
  prop: InteriorPropSpec;
  rect: CellRect;
  cells: ReadonlySet<number>;
}

const propFootprintKeySet = (prop: InteriorPropSpec, rect: CellRect): ReadonlySet<number> =>
  new Set(
    propFootprintCoords(prop, prop.at[0], prop.at[2], undefined, rect).map(([x, z]) =>
      packCellKey(x, z),
    ),
  );

export class FacingIndex {
  private readonly cells = new Map<number, FacingEntry[]>();
  private readonly entries: readonly FacingEntry[];

  constructor(props: readonly InteriorPropSpec[] = []) {
    this.entries = props.map((prop, order) => {
      const rect = propCellRect(prop);
      const entry: FacingEntry = {
        order,
        y: prop.at[1],
        blocksRay: !isPassable(prop) && prop.mount_on !== 'ceiling',
        prop,
        rect,
        cells: propFootprintKeySet(prop, rect),
      };
      for (const key of entry.cells) this.addCell(key, entry);
      return entry;
    });
  }

  rectFor(prop: InteriorPropSpec, facing: CardinalFacing = prop.facing): CellRect {
    return propCellRect(prop, facing);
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
        x >= entry.rect.x0 &&
        x <= entry.rect.x1 &&
        z >= entry.rect.z0 &&
        z <= entry.rect.z1
      ) {
        return entry.prop;
      }
    }
    return undefined;
  }

  private addCell(key: number, entry: FacingEntry): void {
    const bucket = this.cells.get(key);
    if (!bucket) {
      this.cells.set(key, [entry]);
      return;
    }
    if (bucket[bucket.length - 1]!.order < entry.order) {
      bucket.push(entry);
      return;
    }
    bucket.splice(
      bucket.findIndex((other) => other.order > entry.order),
      0,
      entry,
    );
  }

  replace(order: number, prop: InteriorPropSpec): void {
    const entry = this.entries[order]!;
    if (entry.prop === prop) return;
    const rect = propCellRect(prop);
    const nextCells = propFootprintKeySet(prop, rect);
    for (const key of entry.cells) {
      if (nextCells.has(key)) continue;
      const bucket = this.cells.get(key)!;
      bucket.splice(bucket.indexOf(entry), 1);
      if (bucket.length === 0) this.cells.delete(key);
    }
    for (const key of nextCells) {
      if (!entry.cells.has(key)) this.addCell(key, entry);
    }
    entry.prop = prop;
    entry.rect = rect;
    entry.cells = nextCells;
  }
}

export const findFocalAlongRay = (
  rect: CellRect,
  facing: CardinalFacing,
  y: number,
  selfId: string,
  env: InteriorEnv,
  index: FacingIndex,
  maxDist = 2,
): { readonly prop: InteriorPropSpec; readonly dist: number } | null => {
  const [dx, dz] = FACING_DIR[facing];
  let openRays = frontCellsOfRect(rect, facing);
  for (let dist = 1; dist <= maxDist && openRays.length > 0; dist += 1) {
    const step = dist - 1;
    const nextRays: (readonly [number, number])[] = [];
    for (const ray of openRays) {
      const [cx, cz] = [ray[0] + dx * step, ray[1] + dz * step];
      if (isWallOrPartitionCell(env, cx, cz, y)) continue;
      const hit = index.atCell(cx, cz, y, selfId);
      if (hit && isFocalProp(hit)) return { prop: hit, dist };
      if (!hit) nextRays.push(ray);
    }
    openRays = nextRays;
  }
  return null;
};

interface ReachabilityView {
  readonly bounds: StructuralOccupancy['bounds'];
  readonly reachable: ReadonlySet<number>;
  readonly surface_y_b?: Float64Array;
  readonly elevated_reachable?: ReadonlyMap<string, ReadonlySet<number>>;
}

export interface InteriorAccessContext {
  readonly env: InteriorEnv;
  readonly props: readonly InteriorPropSpec[];
  readonly index: FacingIndex;
  readonly reachable: ReadonlySet<number>;
  readonly surface_y_b?: Float64Array;
  readonly elevated_reachable?: ReadonlyMap<string, ReadonlySet<number>>;
}

export interface InteriorAccessReport {
  readonly blocked_seat_ids: readonly string[];
  readonly blocked_station_ids: readonly string[];
  readonly blocked_story_ids: readonly string[];
}

export const elevatedLevelKey = (y: number, zoneId?: string): string =>
  `${Math.round(y * SUBVOXEL_UNITS_PER_BLOCK)}:${zoneId ?? ''}`;

export const walkingSurfaceY = (room: InteriorRoomInput, zone?: InteriorVolumeSpec): number => {
  const floorY = room.bounds_from[1] + 1;
  if (zone?.kind === 'platform' || zone?.kind === 'sunken') {
    return floorY + zone.height_16 / SUBVOXEL_UNITS_PER_BLOCK;
  }
  if (zone?.kind === 'mezzanine') return floorY + resolveMezzanineYOffset(room, zone.y_offset_b);
  return floorY;
};

export const storyAccessSurface = (room: InteriorRoomInput, target: string) => {
  const zone = room.volumes.find((v) => v.id === target);
  return { y: walkingSurfaceY(room, zone), zoneId: zone?.id };
};

/** Mounted stations are approached from their zone's walking surface, not their anchor height. */
export const propAccessY = (room: InteriorRoomInput, spec: InteriorPropSpec): number => {
  if (spec.mount_on !== 'wall' && spec.mount_on !== 'ceiling') return spec.at[1];
  return walkingSurfaceY(
    room,
    room.volumes.find((v) => v.id === spec.zone_id),
  );
};

const isCellReachable = (
  grid: ReachabilityView,
  x: number,
  z: number,
  y: number,
  zoneId?: string,
): boolean => {
  const b = grid.bounds;
  if (!isInsideBounds(b, x, z)) return false;
  const key = packCellKey(x, z);
  if (Math.abs(y - b.floorY) <= STEP_TOLERANCE_B) {
    if (!grid.reachable.has(key)) return false;
    if (!grid.surface_y_b) return true;
    const idx = (z - b.z0) * Math.max(0, b.x1 - b.x0 + 1) + (x - b.x0);
    return Math.abs(grid.surface_y_b[idx]! - y) <= STEP_TOLERANCE_B;
  }
  const elevated =
    grid.elevated_reachable?.get(elevatedLevelKey(y, zoneId)) ??
    (zoneId ? grid.elevated_reachable?.get(elevatedLevelKey(y)) : undefined);
  return elevated?.has(key) ?? false;
};

export const isWalkableForAccess = (
  ctx: InteriorAccessContext,
  x: number,
  z: number,
  y: number,
  zoneId?: string,
): boolean => {
  if (isWallOrPartitionCell(ctx.env, x, z, y, zoneId)) return false;
  return isCellReachable(
    {
      bounds: ctx.env.bounds,
      reachable: ctx.reachable,
      ...(ctx.surface_y_b ? { surface_y_b: ctx.surface_y_b } : {}),
      ...(ctx.elevated_reachable ? { elevated_reachable: ctx.elevated_reachable } : {}),
    },
    x,
    z,
    y,
    zoneId,
  );
};

/** Pure seat entry-eligibility policy shared by facingSolver and final access audit. */
const hasSeatEntryAccess = (
  rect: CellRect,
  facing: CardinalFacing,
  hasAdjacentFocal: boolean,
  isCellOpen: (x: number, z: number) => boolean,
): boolean =>
  (hasAdjacentFocal
    ? [...backCellsOfRect(rect, facing), ...sideCellsOfRect(rect, facing)]
    : frontCellsOfRect(rect, facing)
  ).some(([x, z]) => isCellOpen(x, z));

/** Pure wall-backed orientation policy shared by facingSolver and backwards_wall_furniture audit. */
export const isWallBackedFrontBlockedWithOpenBack = (
  spec: InteriorPropSpec,
  rect: CellRect,
  facing: CardinalFacing,
  isCellOpen: (x: number, z: number) => boolean,
): boolean =>
  spec.against === 'wall' &&
  spec.mount_on !== 'wall' &&
  frontCellsOfRect(rect, facing).every(([x, z]) => !isCellOpen(x, z)) &&
  backCellsOfRect(rect, facing).some(([x, z]) => isCellOpen(x, z));

const isStoryBlocked = (
  ctx: InteriorAccessContext,
  stationAccess: ReadonlyMap<string, boolean>,
  story: NonNullable<InteriorRoomInput['stories']>[number],
): boolean => {
  const accessible = stationAccess.get(story.on_target);
  if (accessible !== undefined) return !accessible;
  const x = Math.floor(story.center_xz_16[0] / SUBVOXEL_UNITS_PER_BLOCK);
  const z = Math.floor(story.center_xz_16[1] / SUBVOXEL_UNITS_PER_BLOCK);
  const { y, zoneId } = storyAccessSurface(ctx.env.room, story.on_target);
  const open = (cx: number, cz: number): boolean => isWalkableForAccess(ctx, cx, cz, y, zoneId);
  return !open(x, z) && !DIRS_4.some(([dx, dz]) => open(x + dx, z + dz));
};

/** Seating uses the full resolved footprint; tabletop interactions inherit their support's access. */
export const evaluateInteriorAccess = (ctx: InteriorAccessContext): InteriorAccessReport => {
  const stationAccess = new Map<string, boolean>();
  const blocked_station_ids: string[] = [];
  const blocked_seat_ids: string[] = [];
  const storySupports = new Set((ctx.env.room.stories ?? []).map((s) => s.on_target));
  for (const p of ctx.props) {
    const f = effectivePropFacing(p);
    const rect = propCellRect(p);
    if (isSeat(p)) {
      const hasAdjacentFocal =
        findFocalAlongRay(rect, f, p.at[1], p.id, ctx.env, ctx.index, 1) !== null;
      if (
        !hasSeatEntryAccess(rect, f, hasAdjacentFocal, (x, z) =>
          isWalkableForAccess(ctx, x, z, p.at[1], p.zone_id),
        )
      ) {
        blocked_seat_ids.push(p.id);
      }
    }
    const station = Boolean(p.profile?.access.length);
    if (!station && !storySupports.has(p.id)) continue;
    const accessible = !blockedAccessSides(
      p,
      rect,
      (x, z) => isWalkableForAccess(ctx, x, z, propAccessY(ctx.env.room, p), p.zone_id),
      f,
    );
    stationAccess.set(p.id, accessible);
    if (station && !accessible) blocked_station_ids.push(p.id);
  }
  const blocked_story_ids = (ctx.env.room.stories ?? [])
    .filter((story) => isStoryBlocked(ctx, stationAccess, story))
    .map((story) => story.id);
  return { blocked_seat_ids, blocked_station_ids, blocked_story_ids };
};

interface FacingSolveEnv extends InteriorEnv, StructuralOccupancy {
  readonly reachable: ReadonlySet<number>;
  readonly surface_y_b: Float64Array;
  readonly elevated_reachable: ReadonlyMap<string, ReadonlySet<number>>;
}

const isCellOpenForFacing = (
  env: FacingSolveEnv,
  x: number,
  z: number,
  y: number,
  selfId: string,
  index: FacingIndex,
  zoneId?: string,
): boolean => {
  if (isWallOrPartitionCell(env, x, z, y, zoneId) || !isGridAccessCell(env, x, z, y)) return false;
  if (index.atCell(x, z, y, selfId) || !isCellReachable(env, x, z, y, zoneId)) return false;
  if (y <= env.bounds.floorY + 0.8) {
    const k = packCellKey(x, z);
    const span = { y0: y, y1: y + 1.5 };
    if (isCellBlockedAt(env.solids, k, span) || isCellBlockedAt(env.stairClear, k, span)) {
      return false;
    }
  }
  return true;
};

const roomCenterDot = (rect: CellRect, facing: CardinalFacing, env: FacingSolveEnv): number => {
  const [dx, dz] = FACING_DIR[facing];
  return (
    (env.bounds.x0 + env.bounds.x1 - (rect.x0 + rect.x1)) * 0.5 * dx +
    (env.bounds.z0 + env.bounds.z1 - (rect.z0 + rect.z1)) * 0.5 * dz
  );
};

const scoreSeatFacing = (
  spec: InteriorPropSpec,
  facing: CardinalFacing,
  rect: CellRect,
  env: FacingSolveEnv,
  index: FacingIndex,
): number => {
  const effFacing = effectiveFacingFor(facing, spec.rotation_deg);
  const wallHits = frontCellsOfRect(rect, effFacing).filter(([x, z]) =>
    isWallOrPartitionCell(env, x, z, spec.at[1], spec.zone_id),
  ).length;
  if (wallHits > 0) return -1000 * wallHits;
  const base =
    (roomCenterDot(rect, effFacing, env) > 0 ? 10 : 0) + (facing === spec.facing ? 4 : 0);
  const focal = findFocalAlongRay(rect, effFacing, spec.at[1], spec.id, env, index, 2);
  const open = (x: number, z: number): boolean =>
    isCellOpenForFacing(env, x, z, propAccessY(env.room, spec), spec.id, index, spec.zone_id);
  const access = hasSeatEntryAccess(rect, effFacing, focal?.dist === 1, open) ? 40 : -500;
  const sameGroup = Boolean(focal && spec.group_id && focal.prop.group_id === spec.group_id);
  const focalScore = !focal ? 0 : focal.dist === 1 ? (sameGroup ? 200 : 140) : sameGroup ? 130 : 90;
  return base + focalScore + access;
};

const scoreAnchoredFacing = (
  spec: InteriorPropSpec,
  facing: CardinalFacing,
  rect: CellRect,
  env: FacingSolveEnv,
  index: FacingIndex,
): number => {
  const effFacing = effectiveFacingFor(facing, spec.rotation_deg);
  const wallHits = frontCellsOfRect(rect, effFacing).filter(([x, z]) =>
    isWallOrPartitionCell(env, x, z, spec.at[1], spec.zone_id),
  ).length;
  if (wallHits > 0) return -1000 * wallHits;
  const open = (x: number, z: number): boolean =>
    isCellOpenForFacing(env, x, z, propAccessY(env.room, spec), spec.id, index, spec.zone_id);
  let score = (roomCenterDot(rect, effFacing, env) > 0 ? 10 : 0) + (facing === spec.facing ? 4 : 0);
  if (
    backCellsOfRect(rect, effFacing).some(([x, z]) =>
      isWallOrPartitionCell(env, x, z, spec.at[1], spec.zone_id),
    )
  ) {
    score += 120;
  }
  if (isWallBackedFrontBlockedWithOpenBack(spec, rect, effFacing, open)) score -= 400;
  return score + (blockedAccessSides(spec, rect, open, effFacing) === 0 ? 80 : -400);
};

/** Only ranks legal poses. Committed positions replace authored hints in the ray index. */
export const createFacingScorer = (
  room: InteriorRoomInput,
  props: readonly InteriorPropSpec[],
  structure: StructuralOccupancy,
  buildReachability: () => Pick<FacingSolveEnv, 'reachable' | 'surface_y_b' | 'elevated_reachable'>,
) => {
  const index = new FacingIndex(props);
  const orders = new Map(props.map((prop, order) => [prop, order]));
  let env: FacingSolveEnv | undefined;
  return {
    score(spec: InteriorPropSpec, pose: InteriorPropSpec): number {
      if (!isSeat(spec) && !spec.profile?.access.length) return pose.facing === spec.facing ? 4 : 0;
      env ??= { room, ...structure, ...buildReachability() };
      const rect = propCellRect(pose);
      if (isSeat(spec)) return scoreSeatFacing(spec, pose.facing, rect, env, index);
      if (spec.profile?.access.length === 1 && spec.profile.access[0] === 'north') {
        return scoreAnchoredFacing(spec, pose.facing, rect, env, index);
      }
      const open = (x: number, z: number): boolean =>
        isCellOpenForFacing(env!, x, z, propAccessY(room, spec), spec.id, index, spec.zone_id);
      const blocked = blockedAccessSides(
        spec,
        rect,
        open,
        effectiveFacingFor(pose.facing, spec.rotation_deg),
      );
      return (pose.facing === spec.facing ? 4 : 0) - 400 * blocked;
    },
    commit(spec: InteriorPropSpec, pose: InteriorPropSpec): void {
      index.replace(orders.get(spec)!, pose);
    },
  };
};
