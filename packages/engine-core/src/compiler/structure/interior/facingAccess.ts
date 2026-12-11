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
  backCellsOfRect,
  effectivePropFacing,
  findFocalAlongRay,
  findPropAtCell,
  frontCellsOfRect,
  isWallOrPartitionCell,
  propCellRect,
  sideCellsOfRect,
  type InteriorEnv,
} from './facingEnv';
import type { InteriorBounds } from './occupancy';
import { packCellKey } from '../tiles/voxelKey';
import { DIRS_4, diningChairPoses } from './zoneRect';

export interface InteriorAccessContext {
  readonly env: InteriorEnv;
  readonly props: readonly InteriorPropSpec[];
  readonly reachable: ReadonlySet<number>;
}

interface InteriorAccessGrid {
  readonly bounds: InteriorBounds;
  readonly partitionCells: ReadonlySet<number>;
  readonly reachable: ReadonlySet<number>;
}

export interface InteriorAccessReport {
  readonly blocked_seat_ids: readonly string[];
  readonly blocked_station_ids: readonly string[];
  readonly blocked_story_ids: readonly string[];
}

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
  return !findPropAtCell(x, z, y, selfId, ctx.props);
};

const hasDiningChairAccess = (
  ctx: InteriorAccessContext,
  cx: number,
  cz: number,
  facing: CardinalFacing,
  y: number,
  propId: string,
  zoneId?: string,
): boolean => {
  const [fdx, fdz] = FACING_DIR[facing];
  return DIRS_4.some(
    ([dx, dz]) =>
      !(dx === fdx && dz === fdz) && isWalkableForAccess(ctx, cx + dx, cz + dz, y, propId, zoneId),
  );
};

const collectBlockedSeats = (ctx: InteriorAccessContext): readonly string[] => {
  const targets: string[] = [];
  for (const p of ctx.props) {
    if (p.kind === 'dining_set') {
      diningChairPoses(p).forEach((pose, idx) => {
        const [cx, cz] = [Math.floor(pose.cx), Math.floor(pose.cz)];
        if (!hasDiningChairAccess(ctx, cx, cz, pose.facing, p.at[1], p.id, p.zone_id)) {
          targets.push(`${p.id}:chair_${idx}`);
        }
      });
      continue;
    }
    if (!SEAT_PROP_KINDS.has(p.kind)) continue;
    const f = effectivePropFacing(p);
    const rect = propCellRect(p);
    const front = frontCellsOfRect(rect, f);
    const focal = findFocalAlongRay(rect, f, p.at[1], p.id, ctx.env, ctx.props, 1);
    const checkCells =
      focal !== null ? [...backCellsOfRect(rect, f), ...sideCellsOfRect(rect, f)] : front;
    if (!checkCells.some(([x, z]) => isWalkableForAccess(ctx, x, z, p.at[1], p.id, p.zone_id))) {
      targets.push(p.id);
    }
  }
  return targets;
};

const stationHasAccess = (ctx: InteriorAccessContext, p: InteriorPropSpec): boolean => {
  const f = effectivePropFacing(p);
  const rect = propCellRect(p);
  const front = frontCellsOfRect(rect, f);
  if (FRONT_ACCESS_KINDS.has(p.kind)) {
    if (front.some(([x, z]) => isWalkableForAccess(ctx, x, z, p.at[1], p.id, p.zone_id))) {
      return true;
    }
    const isDeskOrCounter =
      p.kind === 'counter' ||
      p.kind === 'l_counter' ||
      p.kind === 'terminal' ||
      p.kind === 'console_terminal';
    if (!isDeskOrCounter) return false;
    const hasPairedSeat = front.some(([x, z]) => {
      const hit = findPropAtCell(x, z, p.at[1], p.id, ctx.props);
      return hit !== undefined && SEAT_PROP_KINDS.has(hit.kind);
    });
    return (
      hasPairedSeat &&
      sideCellsOfRect(rect, f).some(([x, z]) =>
        isWalkableForAccess(ctx, x, z, p.at[1], p.id, p.zone_id),
      )
    );
  }
  const perimeter = [...front, ...backCellsOfRect(rect, f), ...sideCellsOfRect(rect, f)];
  return perimeter.some(([x, z]) => isWalkableForAccess(ctx, x, z, p.at[1], p.id, p.zone_id));
};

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
    env: { room, bounds: grid.bounds, partitionCells: grid.partitionCells },
    props: room.props ?? [],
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
