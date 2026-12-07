import type { CardinalFacing } from '../../../project/structure/contract';
import type { InteriorPropSpec, InteriorRoomInput } from './contract';
import {
  FACING_DIR,
  FRONT_ACCESS_KINDS,
  SEAT_PROP_KINDS,
  WALL_BACKED_KINDS,
  backCellsOfRect,
  effectiveFacingFor,
  findFocalAlongRay,
  findPropAtCell,
  frontCellsOfRect,
  isWallOrPartitionCell,
  propCellRect,
  sideCellsOfRect,
  type CellRect,
  type InteriorEnv,
} from './facingEnv';
import type { StructuralOccupancy } from './occupancy';
import { packCellKey } from '../tiles/voxelKey';
import {
  DIRS_4,
  diningChairPoses,
  isCellBlockedAt,
  propFitsBounds,
  propFootprintCoords,
  propSpanY,
  resolveZoneRect,
} from './zoneRect';

/** Placement-time environment: walls plus the structural solids and keep-clear zones. */
interface FacingSolveEnv extends InteriorEnv, StructuralOccupancy {}

const isCellOpenForAccess = (
  env: FacingSolveEnv,
  x: number,
  z: number,
  y: number,
  selfId: string,
  props: readonly InteriorPropSpec[],
): boolean => {
  if (isWallOrPartitionCell(env, x, z, y)) return false;
  if (findPropAtCell(x, z, y, selfId, props)) return false;
  if (y <= env.bounds.floorY + 0.8) {
    const k = packCellKey(x, z);
    const span = { y0: y, y1: y + 1.5 };
    if (isCellBlockedAt(env.solids, k, span) || isCellBlockedAt(env.stairClear, k, span)) {
      return false;
    }
  }
  return true;
};

const canOccupyWithFacing = (
  spec: InteriorPropSpec,
  facing: CardinalFacing,
  env: FacingSolveEnv,
  props: readonly InteriorPropSpec[],
): boolean => {
  const [wB, dB] = spec.size ?? [1, 1];
  if (wB === dB && spec.kind !== 'dining_set') return true;
  const candidate: InteriorPropSpec = { ...spec, facing };
  const bounds = resolveZoneRect(env.room, spec.zone_id);
  if (!propFitsBounds(candidate, spec.at[0], spec.at[2], bounds)) return false;
  const high = spec.mount_on === 'wall' || spec.mount_on === 'ceiling';
  if (high) return true;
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

const seatAccessScore = (
  spec: InteriorPropSpec,
  rect: CellRect,
  facing: CardinalFacing,
  front: readonly (readonly [number, number])[],
  hasFocalDist1: boolean,
  env: FacingSolveEnv,
  props: readonly InteriorPropSpec[],
): number => {
  const hasFrontOpen = front.some(([x, z]) =>
    isCellOpenForAccess(env, x, z, spec.at[1], spec.id, props),
  );
  if (!hasFocalDist1) return hasFrontOpen ? 40 : -500;
  if (hasFrontOpen) return 40;
  const entryCells = [...backCellsOfRect(rect, facing), ...sideCellsOfRect(rect, facing)];
  return entryCells.some(([x, z]) => isCellOpenForAccess(env, x, z, spec.at[1], spec.id, props))
    ? 40
    : -500;
};

const wallHitCount = (
  cells: readonly (readonly [number, number])[],
  env: FacingSolveEnv,
  spec: InteriorPropSpec,
): number =>
  cells.filter(([x, z]) => isWallOrPartitionCell(env, x, z, spec.at[1], spec.zone_id)).length;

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
  const access = seatAccessScore(spec, rect, effFacing, front, focal?.dist === 1, env, props);
  return base + focalAlignmentScore(spec, focal) + access;
};

const scoreAnchoredFacing = (
  spec: InteriorPropSpec,
  facing: CardinalFacing,
  env: FacingSolveEnv,
  props: readonly InteriorPropSpec[],
  wallBackWeight: number,
  allowSeatInFront: boolean,
): number => {
  const effFacing = effectiveFacingFor(facing, spec.rotation_deg);
  const rect = propCellRect(spec, facing);
  const front = frontCellsOfRect(rect, effFacing);
  const back = backCellsOfRect(rect, effFacing);
  const wallHits = wallHitCount(front, env, spec);
  if (wallHits > 0) return -1000 * wallHits;
  let score = (roomCenterDot(rect, effFacing, env) > 0 ? 10 : 0) + (facing === spec.facing ? 4 : 0);
  if (back.some(([x, z]) => isWallOrPartitionCell(env, x, z, spec.at[1], spec.zone_id))) {
    score += wallBackWeight;
  }
  const openFront = front.some(([x, z]) =>
    isCellOpenForAccess(env, x, z, spec.at[1], spec.id, props),
  );
  const seatInFront =
    allowSeatInFront &&
    front.some(([x, z]) => {
      const hit = findPropAtCell(x, z, spec.at[1], spec.id, props);
      return hit !== undefined && SEAT_PROP_KINDS.has(hit.kind);
    });
  if (seatInFront) score += 60;
  return score + (openFront ? 80 : seatInFront ? 30 : -400);
};

const scoreDiningSetFacing = (
  spec: InteriorPropSpec,
  facing: CardinalFacing,
  env: FacingSolveEnv,
): number => {
  const candidate: InteriorPropSpec = { ...spec, facing };
  const poses = diningChairPoses(candidate);
  let score = facing === spec.facing ? 4 : 0;
  for (const pose of poses) {
    const [cx, cz] = [Math.floor(pose.cx), Math.floor(pose.cz)];
    const [dx, dz] = FACING_DIR[pose.facing];
    if (isWallOrPartitionCell(env, cx + dx, cz + dz, spec.at[1], spec.zone_id)) score -= 500;
    const hasOpen = DIRS_4.some(
      ([ox, oz]) => !isWallOrPartitionCell(env, cx + ox, cz + oz, spec.at[1], spec.zone_id),
    );
    if (!hasOpen) score -= 200;
  }
  return score;
};

const CANDIDATE_FACINGS: readonly CardinalFacing[] = ['north', 'south', 'east', 'west'];

const pickBestFacing = (
  spec: InteriorPropSpec,
  env: FacingSolveEnv,
  props: readonly InteriorPropSpec[],
): CardinalFacing => {
  let best = spec.facing;
  let bestScore = Number.NEGATIVE_INFINITY;
  for (const candidate of CANDIDATE_FACINGS) {
    if (!canOccupyWithFacing(spec, candidate, env, props)) continue;
    let s = 0;
    if (SEAT_PROP_KINDS.has(spec.kind)) s = scoreSeatFacing(spec, candidate, env, props);
    else if (WALL_BACKED_KINDS.has(spec.kind))
      s = scoreAnchoredFacing(spec, candidate, env, props, 120, false);
    else if (FRONT_ACCESS_KINDS.has(spec.kind))
      s = scoreAnchoredFacing(spec, candidate, env, props, 60, true);
    else if (spec.kind === 'dining_set') s = scoreDiningSetFacing(spec, candidate, env);
    else s = candidate === spec.facing ? 4 : 0;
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
  const env: FacingSolveEnv = { room, ...structure };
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
