import type { CardinalFacing } from '../../../project/structure/contract';
import {
  SUBVOXEL_UNITS_PER_BLOCK,
  type InteriorPropSpec,
  type InteriorRoomInput,
} from './contract';
import {
  FACING_DIR,
  FRONT_ACCESS_KINDS,
  SEAT_PROP_KINDS,
  STATION_ACCESS_KINDS,
  WALL_BACKED_KINDS,
  backCellsOfRect,
  effectivePropFacing,
  findFocalAlongRay,
  facingOccupancyFor,
  frontCellsOfRect,
  isWallOrPartitionCell,
  sideCellsOfRect,
  type CellRect,
  type FacingOccupancy,
  type InteriorEnv,
} from './facingEnv';
import { isGridAccessCell } from './occupancyQuery';
import { packCellKey } from '../tiles/voxelKey';
import { diningChairPoses } from './propFootprint';
import { DIRS_4, resolveMezzanineYOffset } from './zoneRect';

type CellOpenPredicate = (x: number, z: number) => boolean;

type StationAccessMode = 'front_open' | 'paired_seat_side_open' | 'perimeter_open' | 'blocked';

interface StationAccessResult {
  readonly accessible: boolean;
  readonly mode: StationAccessMode;
  readonly pairedSeat: boolean;
}

const PAIRED_SEAT_STATION_KINDS: ReadonlySet<string> = new Set([
  'counter',
  'l_counter',
  'terminal',
  'console_terminal',
]);

export interface InteriorAccessContext {
  readonly env: InteriorEnv;
  readonly props: readonly InteriorPropSpec[];
  readonly index: FacingOccupancy;
  readonly reachable: ReadonlySet<number>;
}

interface InteriorAccessGrid extends Omit<InteriorEnv, 'room'> {
  readonly reachable: ReadonlySet<number>;
}

export interface InteriorAccessReport {
  readonly blocked_seat_ids: readonly string[];
  readonly blocked_station_ids: readonly string[];
  readonly blocked_story_ids: readonly string[];
}

/** Mounted stations are approached from their zone's walking surface, not their anchor height. */
export const propAccessY = (room: InteriorRoomInput, spec: InteriorPropSpec): number => {
  if (spec.mount_on !== 'wall' && spec.mount_on !== 'ceiling') return spec.at[1];
  const floorY = room.bounds_from[1] + 1;
  const zone = room.volumes.find((v) => v.id === spec.zone_id);
  if (zone?.kind === 'platform' || zone?.kind === 'sunken') {
    return floorY + zone.height_16 / SUBVOXEL_UNITS_PER_BLOCK;
  }
  if (zone?.kind === 'mezzanine') return floorY + resolveMezzanineYOffset(room, zone.y_offset_b);
  return floorY;
};

export const isWalkableForAccess = (
  ctx: InteriorAccessContext,
  x: number,
  z: number,
  y: number,
  selfId: string,
  zoneId?: string,
): boolean => {
  if (isWallOrPartitionCell(ctx.env, x, z, y, zoneId)) return false;
  if (y <= ctx.env.bounds.floorY + 0.8) return ctx.reachable.has(packCellKey(x, z));
  return isGridAccessCell(ctx.env, x, z, y) && !ctx.index.atCell(x, z, y, selfId);
};

const seatEntryCells = (
  rect: CellRect,
  facing: CardinalFacing,
  hasAdjacentFocal: boolean,
): readonly (readonly [number, number])[] =>
  hasAdjacentFocal
    ? [...backCellsOfRect(rect, facing), ...sideCellsOfRect(rect, facing)]
    : frontCellsOfRect(rect, facing);

/** Pure seat entry-eligibility policy shared by facingSolver and final access audit. */
export const hasSeatEntryAccess = (
  rect: CellRect,
  facing: CardinalFacing,
  hasAdjacentFocal: boolean,
  isCellOpen: CellOpenPredicate,
): boolean => seatEntryCells(rect, facing, hasAdjacentFocal).some(([x, z]) => isCellOpen(x, z));

/** Pure dining-chair entry-eligibility policy: any non-table-facing cardinal neighbor is open. */
export const hasDiningChairEntryAccess = (
  cx: number,
  cz: number,
  facing: CardinalFacing,
  isCellOpen: CellOpenPredicate,
): boolean => {
  const [fdx, fdz] = FACING_DIR[facing];
  return DIRS_4.some(([dx, dz]) => !(dx === fdx && dz === fdz) && isCellOpen(cx + dx, cz + dz));
};

const hasPairedSeatInFront = (
  spec: InteriorPropSpec,
  front: readonly (readonly [number, number])[],
  index: FacingOccupancy,
): boolean =>
  PAIRED_SEAT_STATION_KINDS.has(spec.kind) &&
  front.some(([x, z]) => {
    const hit = index.atCell(x, z, spec.at[1], spec.id);
    return hit !== undefined && SEAT_PROP_KINDS.has(hit.kind);
  });

/** Pure wall-backed orientation policy shared by facingSolver and backwards_wall_furniture audit. */
export const isWallBackedFrontBlockedWithOpenBack = (
  spec: InteriorPropSpec,
  rect: CellRect,
  facing: CardinalFacing,
  isCellOpen: CellOpenPredicate,
): boolean =>
  WALL_BACKED_KINDS.has(spec.kind) &&
  spec.mount_on !== 'wall' &&
  frontCellsOfRect(rect, facing).every(([x, z]) => !isCellOpen(x, z)) &&
  backCellsOfRect(rect, facing).some(([x, z]) => isCellOpen(x, z));

/** Pure station/anchored entry-eligibility policy shared by facingSolver and final access audit. */
export const evaluateStationAccess = (
  spec: InteriorPropSpec,
  rect: CellRect,
  facing: CardinalFacing,
  index: FacingOccupancy,
  isCellOpen: CellOpenPredicate,
): StationAccessResult => {
  const front = frontCellsOfRect(rect, facing);
  const openFront = front.some(([x, z]) => isCellOpen(x, z));
  if (FRONT_ACCESS_KINDS.has(spec.kind)) {
    const pairedSeat = hasPairedSeatInFront(spec, front, index);
    if (openFront) return { accessible: true, mode: 'front_open', pairedSeat };
    if (pairedSeat && sideCellsOfRect(rect, facing).some(([x, z]) => isCellOpen(x, z))) {
      return {
        accessible: true,
        mode: 'paired_seat_side_open',
        pairedSeat: true,
      };
    }
    return { accessible: false, mode: 'blocked', pairedSeat: false };
  }
  if (openFront) return { accessible: true, mode: 'front_open', pairedSeat: false };
  const perimeter = [...backCellsOfRect(rect, facing), ...sideCellsOfRect(rect, facing)];
  if (perimeter.some(([x, z]) => isCellOpen(x, z))) {
    return { accessible: true, mode: 'perimeter_open', pairedSeat: false };
  }
  return { accessible: false, mode: 'blocked', pairedSeat: false };
};

const collectBlockedSeats = (ctx: InteriorAccessContext): readonly string[] => {
  const targets: string[] = [];
  for (const p of ctx.props) {
    const open = (x: number, z: number): boolean =>
      isWalkableForAccess(ctx, x, z, p.at[1], p.id, p.zone_id);
    if (p.kind === 'dining_set') {
      diningChairPoses(p).forEach((pose, idx) => {
        const [cx, cz] = [Math.floor(pose.cx), Math.floor(pose.cz)];
        if (!hasDiningChairEntryAccess(cx, cz, pose.facing, open)) {
          targets.push(`${p.id}:chair_${idx}`);
        }
      });
      continue;
    }
    if (!SEAT_PROP_KINDS.has(p.kind)) continue;
    const f = effectivePropFacing(p);
    const rect = ctx.index.rectFor(p);
    const hasAdjacentFocal =
      findFocalAlongRay(rect, f, p.at[1], p.id, ctx.env, ctx.index, 1) !== null;
    if (!hasSeatEntryAccess(rect, f, hasAdjacentFocal, open)) {
      targets.push(p.id);
    }
  }
  return targets;
};

const stationHasAccess = (ctx: InteriorAccessContext, p: InteriorPropSpec): boolean =>
  evaluateStationAccess(p, ctx.index.rectFor(p), effectivePropFacing(p), ctx.index, (x, z) =>
    isWalkableForAccess(ctx, x, z, propAccessY(ctx.env.room, p), p.id, p.zone_id),
  ).accessible;

const collectBlockedStoryAccess = (
  ctx: InteriorAccessContext,
  stationAccess: ReadonlyMap<string, boolean>,
): readonly string[] => {
  return (ctx.env.room.stories ?? [])
    .filter((story) => {
      const accessible = stationAccess.get(story.on_target);
      if (accessible !== undefined) return !accessible;
      const x = Math.floor(story.center_xz_16[0] / SUBVOXEL_UNITS_PER_BLOCK);
      const z = Math.floor(story.center_xz_16[1] / SUBVOXEL_UNITS_PER_BLOCK);
      return (
        !ctx.reachable.has(packCellKey(x, z)) &&
        !DIRS_4.some(([dx, dz]) => ctx.reachable.has(packCellKey(x + dx, z + dz)))
      );
    })
    .map((story) => story.id);
};

/** Seating uses the full resolved footprint; tabletop interactions inherit their support's access. */
export const evaluateInteriorAccess = (
  room: InteriorRoomInput,
  grid: InteriorAccessGrid,
): InteriorAccessReport => {
  const ctx: InteriorAccessContext = {
    env: { room, ...grid },
    props: room.props ?? [],
    index: facingOccupancyFor(room.props),
    reachable: grid.reachable,
  };
  const stationAccess = new Map<string, boolean>();
  const blocked_station_ids: string[] = [];
  const storySupports = new Set((room.stories ?? []).map((s) => s.on_target));
  for (const p of ctx.props) {
    const station = STATION_ACCESS_KINDS.has(p.kind);
    if (!station && !storySupports.has(p.id)) continue;
    const accessible = stationHasAccess(ctx, p);
    stationAccess.set(p.id, accessible);
    if (station && !accessible) blocked_station_ids.push(p.id);
  }
  return {
    blocked_seat_ids: collectBlockedSeats(ctx),
    blocked_station_ids,
    blocked_story_ids: collectBlockedStoryAccess(ctx, stationAccess),
  };
};
