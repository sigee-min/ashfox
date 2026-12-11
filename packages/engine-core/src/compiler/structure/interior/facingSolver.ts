import type { CardinalFacing } from '../../../project/structure/contract';
import type { InteriorPropSpec, InteriorRoomInput } from './contract';
import {
  evaluateStationAccess,
  hasDiningChairEntryAccess,
  hasSeatEntryAccess,
  isWallBackedFrontBlockedWithOpenBack,
  propAccessY,
} from './facingAccess';
import {
  FACING_DIR,
  FRONT_ACCESS_KINDS,
  SEAT_PROP_KINDS,
  STATION_ACCESS_KINDS,
  WALL_BACKED_KINDS,
  backCellsOfRect,
  effectiveFacingFor,
  findFocalAlongRay,
  findPropAtCell,
  frontCellsOfRect,
  isWallOrPartitionCell,
  propCellRect,
  type CellRect,
  type InteriorEnv,
} from './facingEnv';
import type { StructuralOccupancy } from './occupancy';
import { isGridAccessCell, propGridConflict } from './occupancyQuery';
import { packCellKey } from '../tiles/voxelKey';
import { compileInteriorProps } from './props';
import { buildCirculationSnapshot } from './solverPath';
import { diningChairPoses, propFitsBounds, propFootprintCoords } from './propFootprint';
import { isCellBlockedAt, propSpanY, resolveZoneRect } from './zoneRect';

/** Placement-time environment: walls plus the structural solids and keep-clear zones. */
interface FacingSolveEnv extends InteriorEnv, StructuralOccupancy {
  readonly reachable: ReadonlySet<number>;
}

const isCellOpenForAccess = (
  env: FacingSolveEnv,
  x: number,
  z: number,
  y: number,
  selfId: string,
  props: readonly InteriorPropSpec[],
  zoneId?: string,
): boolean => {
  if (isWallOrPartitionCell(env, x, z, y, zoneId) || !isGridAccessCell(env, x, z, y)) return false;
  if (findPropAtCell(x, z, y, selfId, props)) return false;
  if (y <= env.bounds.floorY + 0.8) {
    const k = packCellKey(x, z);
    if (!env.reachable.has(k)) return false;
    const span = { y0: y, y1: y + 1.5 };
    if (isCellBlockedAt(env.solids, k, span) || isCellBlockedAt(env.stairClear, k, span)) {
      return false;
    }
  }
  return true;
};

const isMounted = (spec: InteriorPropSpec): boolean =>
  spec.mount_on === 'wall' || spec.mount_on === 'ceiling';

const mountedBodyBlocked = (
  candidate: InteriorPropSpec,
  env: FacingSolveEnv,
  props: readonly InteriorPropSpec[],
  bounds: ReturnType<typeof resolveZoneRect>,
): boolean => {
  const span = env.propBodySpan(candidate);
  const cells = new Set(
    propFootprintCoords(candidate, candidate.at[0], candidate.at[2], bounds).map(([x, z]) =>
      packCellKey(x, z),
    ),
  );
  return props.some((other) => {
    if (
      other.id === candidate.id ||
      other.kind === 'rug' ||
      (!isMounted(candidate) && !isMounted(other))
    )
      return false;
    const otherSpan = env.propBodySpan(other);
    if (otherSpan.y0 >= span.y1 - 1e-3 || span.y0 >= otherSpan.y1 - 1e-3) return false;
    return propFootprintCoords(other, other.at[0], other.at[2]).some(([x, z]) =>
      cells.has(packCellKey(x, z)),
    );
  });
};

const canOccupyWithFacing = (
  spec: InteriorPropSpec,
  facing: CardinalFacing,
  env: FacingSolveEnv,
  props: readonly InteriorPropSpec[],
): boolean => {
  const candidate: InteriorPropSpec = { ...spec, facing };
  if (propGridConflict(env, candidate)) return false;
  const [wB, dB] = spec.size ?? [1, 1];
  if (wB === dB && spec.kind !== 'dining_set') return true;
  const bounds = resolveZoneRect(env.room, spec.zone_id);
  if (!propFitsBounds(candidate, spec.at[0], spec.at[2], bounds)) return false;
  if (mountedBodyBlocked(candidate, env, props, bounds)) return false;
  if (isMounted(spec)) return true;
  const span = propSpanY(candidate);
  return propFootprintCoords(candidate, spec.at[0], spec.at[2], bounds).every(([cx, cz]) => {
    if (isWallOrPartitionCell(env, cx, cz, spec.at[1], spec.zone_id)) return false;
    if (findPropAtCell(cx, cz, spec.at[1], spec.id, props)) return false;
    const k = packCellKey(cx, cz);
    return (
      !isCellBlockedAt(env.solids, k, span) &&
      !isCellBlockedAt(env.doorClear, k, span) &&
      !isCellBlockedAt(env.stairClear, k, span)
    );
  });
};

const roomCenterDot = (rect: CellRect, facing: CardinalFacing, env: FacingSolveEnv): number => {
  const cx = (rect.x0 + rect.x1) * 0.5;
  const cz = (rect.z0 + rect.z1) * 0.5;
  const rx = (env.bounds.x0 + env.bounds.x1) * 0.5;
  const rz = (env.bounds.z0 + env.bounds.z1) * 0.5;
  const [dx, dz] = FACING_DIR[facing];
  return (rx - cx) * dx + (rz - cz) * dz;
};

const focalAlignmentScore = (
  spec: InteriorPropSpec,
  focal: { readonly prop: InteriorPropSpec; readonly dist: number } | null,
): number => {
  if (!focal) return 0;
  const sameGroup = Boolean(spec.group_id && focal.prop.group_id === spec.group_id);
  if (focal.dist === 1) return sameGroup ? 200 : 140;
  return sameGroup ? 130 : 90;
};

const wallHitCount = (
  cells: readonly (readonly [number, number])[],
  env: FacingSolveEnv,
  spec: InteriorPropSpec,
): number =>
  cells.filter(([x, z]) => isWallOrPartitionCell(env, x, z, spec.at[1], spec.zone_id)).length;

const openPredicate = (
  env: FacingSolveEnv,
  spec: InteriorPropSpec,
  props: readonly InteriorPropSpec[],
) => {
  return (x: number, z: number): boolean =>
    isCellOpenForAccess(env, x, z, propAccessY(env.room, spec), spec.id, props, spec.zone_id);
};

const scoreSeatFacing = (
  spec: InteriorPropSpec,
  facing: CardinalFacing,
  env: FacingSolveEnv,
  props: readonly InteriorPropSpec[],
): number => {
  const effFacing = effectiveFacingFor(facing, spec.rotation_deg);
  const rect = propCellRect(spec, facing);
  const front = frontCellsOfRect(rect, effFacing);
  const wallHits = wallHitCount(front, env, spec);
  if (wallHits > 0) return -1000 * wallHits;
  const base =
    (roomCenterDot(rect, effFacing, env) > 0 ? 10 : 0) + (facing === spec.facing ? 4 : 0);
  const focal = findFocalAlongRay(rect, effFacing, spec.at[1], spec.id, env, props, 2);
  const access = hasSeatEntryAccess(
    rect,
    effFacing,
    focal?.dist === 1,
    openPredicate(env, spec, props),
  )
    ? 40
    : -500;
  return base + focalAlignmentScore(spec, focal) + access;
};

const scoreAnchoredFacing = (
  spec: InteriorPropSpec,
  facing: CardinalFacing,
  env: FacingSolveEnv,
  props: readonly InteriorPropSpec[],
  wallBackWeight: number,
): number => {
  const effFacing = effectiveFacingFor(facing, spec.rotation_deg);
  const rect = propCellRect(spec, facing);
  const front = frontCellsOfRect(rect, effFacing);
  const back = backCellsOfRect(rect, effFacing);
  const wallHits = wallHitCount(front, env, spec);
  if (wallHits > 0) return -1000 * wallHits;
  const open = openPredicate(env, spec, props);
  let score = (roomCenterDot(rect, effFacing, env) > 0 ? 10 : 0) + (facing === spec.facing ? 4 : 0);
  if (back.some(([x, z]) => isWallOrPartitionCell(env, x, z, spec.at[1], spec.zone_id))) {
    score += wallBackWeight;
  }
  if (isWallBackedFrontBlockedWithOpenBack(spec, rect, effFacing, open)) {
    score -= 400;
  }
  const access = evaluateStationAccess(spec, rect, effFacing, props, open);
  if (access.pairedSeat) score += 60;
  return score + (access.mode === 'front_open' ? 80 : access.accessible ? 30 : -400);
};

const scorePerimeterStationFacing = (
  spec: InteriorPropSpec,
  facing: CardinalFacing,
  env: FacingSolveEnv,
  props: readonly InteriorPropSpec[],
): number => {
  const effFacing = effectiveFacingFor(facing, spec.rotation_deg);
  const rect = propCellRect(spec, facing);
  const access = evaluateStationAccess(
    spec,
    rect,
    effFacing,
    props,
    openPredicate(env, spec, props),
  );
  return (facing === spec.facing ? 4 : 0) + (access.accessible ? 40 : -400);
};

const scoreDiningSetFacing = (
  spec: InteriorPropSpec,
  facing: CardinalFacing,
  env: FacingSolveEnv,
  props: readonly InteriorPropSpec[],
): number => {
  const candidate: InteriorPropSpec = { ...spec, facing };
  const poses = diningChairPoses(candidate);
  const open = openPredicate(env, spec, props);
  const rect = propCellRect(spec, facing);
  const effFacing = effectiveFacingFor(facing, spec.rotation_deg);
  let score = facing === spec.facing ? 4 : 0;
  if (!evaluateStationAccess(spec, rect, effFacing, props, open).accessible) score -= 400;
  for (const pose of poses) {
    const [cx, cz] = [Math.floor(pose.cx), Math.floor(pose.cz)];
    const [dx, dz] = FACING_DIR[pose.facing];
    if (isWallOrPartitionCell(env, cx + dx, cz + dz, spec.at[1], spec.zone_id)) score -= 500;
    if (!hasDiningChairEntryAccess(cx, cz, pose.facing, open)) score -= 200;
  }
  return score;
};

const CANDIDATE_FACINGS: readonly CardinalFacing[] = ['north', 'south', 'east', 'west'];

const scoreCandidateFacing = (
  spec: InteriorPropSpec,
  candidate: CardinalFacing,
  env: FacingSolveEnv,
  props: readonly InteriorPropSpec[],
): number => {
  if (SEAT_PROP_KINDS.has(spec.kind)) return scoreSeatFacing(spec, candidate, env, props);
  if (WALL_BACKED_KINDS.has(spec.kind))
    return scoreAnchoredFacing(spec, candidate, env, props, 120);
  if (FRONT_ACCESS_KINDS.has(spec.kind))
    return scoreAnchoredFacing(spec, candidate, env, props, 60);
  if (spec.kind === 'dining_set') return scoreDiningSetFacing(spec, candidate, env, props);
  if (STATION_ACCESS_KINDS.has(spec.kind)) {
    return scorePerimeterStationFacing(spec, candidate, env, props);
  }
  return candidate === spec.facing ? 4 : 0;
};

const pickBestFacing = (
  spec: InteriorPropSpec,
  env: FacingSolveEnv,
  props: readonly InteriorPropSpec[],
): CardinalFacing => {
  let best = spec.facing;
  let bestScore = Number.NEGATIVE_INFINITY;
  for (const candidate of CANDIDATE_FACINGS) {
    if (!canOccupyWithFacing(spec, candidate, env, props)) continue;
    const s = scoreCandidateFacing(spec, candidate, env, props);
    if (s > bestScore) {
      bestScore = s;
      best = candidate;
    }
  }
  return best;
};

/** Pure deterministic post-layout semantic facing solver aware of walls, partitions, and props. */
export const solvePropFacings = (
  room: InteriorRoomInput,
  props: readonly InteriorPropSpec[],
  structure: StructuralOccupancy,
): readonly InteriorPropSpec[] => {
  const boxes = compileInteriorProps(props, room.style_dna, room.seed).boxes;
  const initial = buildCirculationSnapshot({ ...room, props: [], stories: [] }, structure, [
    ...structure.shellBoxes,
    ...structure.volumeBoxes,
    ...boxes,
  ]);
  const env: FacingSolveEnv = {
    room,
    ...structure,
    reachable: initial.reachable,
  };
  const resolved = [...props];
  for (let i = 0; i < resolved.length; i += 1) {
    const spec = resolved[i]!;
    if (spec.facing_explicit !== false || spec.kind === 'rug' || spec.mount_on === 'ceiling') {
      continue;
    }
    const nextFacing = pickBestFacing(spec, env, resolved);
    if (nextFacing !== spec.facing) resolved[i] = { ...spec, facing: nextFacing };
  }
  return resolved;
};
