import type { CardinalFacing } from '../../../project/structure/contract';
import type { InteriorPropSpec, InteriorRoomInput } from './contract';
import {
  evaluateStationAccess,
  hasDiningChairEntryAccess,
  hasSeatEntryAccess,
  isCellReachable,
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
  frontCellsOfRect,
  isWallOrPartitionCell,
  resolveIndexedFacings,
  type CellRect,
  type FacingOccupancy,
  type InteriorEnv,
} from './facingEnv';
import type { StructuralOccupancy } from './occupancy';
import { isGridAccessCell, isMounted, overlapsDoorway, propGridConflict } from './occupancyQuery';
import { packCellKey } from '../tiles/voxelKey';
import { compileInteriorProps } from './props';
import { buildCirculationSnapshot } from './solverPath';
import {
  diningChairPoses,
  propFitsBounds,
  propFootprintCoords,
  type DiningChairPose,
} from './propFootprint';
import { isCellBlockedAt, propSpanY, resolveZoneRect } from './zoneRect';

/** Placement-time environment: walls plus the structural solids and keep-clear zones. */
interface FacingSolveEnv extends InteriorEnv, StructuralOccupancy {
  readonly reachable: ReadonlySet<number>;
  readonly surface_y_b: Float64Array;
  readonly elevated_reachable: ReadonlyMap<string, ReadonlySet<number>>;
}

const isCellOpenForAccess = (
  env: FacingSolveEnv,
  x: number,
  z: number,
  y: number,
  selfId: string,
  index: FacingOccupancy,
  zoneId?: string,
): boolean => {
  if (isWallOrPartitionCell(env, x, z, y, zoneId) || !isGridAccessCell(env, x, z, y)) return false;
  if (index.atCell(x, z, y, selfId)) return false;
  if (!isCellReachable(env, x, z, y, zoneId)) return false;
  if (y <= env.bounds.floorY + 0.8) {
    const k = packCellKey(x, z);
    const span = { y0: y, y1: y + 1.5 };
    if (isCellBlockedAt(env.solids, k, span) || isCellBlockedAt(env.stairClear, k, span)) {
      return false;
    }
  }
  return true;
};

interface CandidateFootprint {
  readonly spec: InteriorPropSpec;
  readonly facing: CardinalFacing;
  readonly rect: CellRect;
  readonly chairs: readonly DiningChairPose[];
  readonly coords: readonly (readonly [number, number])[];
}

const buildCandidateFootprint = (
  spec: InteriorPropSpec,
  facing: CardinalFacing,
  index: FacingOccupancy,
): CandidateFootprint => {
  const candidate: InteriorPropSpec = facing === spec.facing ? spec : { ...spec, facing };
  const rect = index.rectFor(spec, facing);
  const chairs = diningChairPoses(candidate);
  const coords = propFootprintCoords(candidate, spec.at[0], spec.at[2], undefined, rect, chairs);
  return { spec: candidate, facing, rect, chairs, coords };
};

const mountedBodyBlocked = (
  candidate: InteriorPropSpec,
  coords: readonly (readonly [number, number])[],
  env: FacingSolveEnv,
  index: FacingOccupancy,
): boolean => {
  const span = env.propBodySpan(candidate);
  return coords.some(([x, z]) =>
    index.hasBodyAt(packCellKey(x, z), candidate, span, env.propBodySpan),
  );
};

const canOccupyWithFacing = (
  spec: InteriorPropSpec,
  fp: CandidateFootprint,
  env: FacingSolveEnv,
  index: FacingOccupancy,
): boolean => {
  if (
    propGridConflict(env, fp.spec, spec.at[0], spec.at[2], fp) ||
    overlapsDoorway(env, fp.spec, fp.coords)
  )
    return false;
  const [wB, dB] = spec.size ?? [1, 1];
  if (wB === dB && spec.kind !== 'dining_set') return true;
  const bounds = resolveZoneRect(env.room, spec.zone_id);
  if (!propFitsBounds(fp.spec, spec.at[0], spec.at[2], bounds, fp.rect, fp.chairs)) return false;
  if (mountedBodyBlocked(fp.spec, fp.coords, env, index)) return false;
  if (isMounted(spec)) return true;
  const span = propSpanY(fp.spec);
  return fp.coords.every(([cx, cz]) => {
    if (isWallOrPartitionCell(env, cx, cz, spec.at[1], spec.zone_id)) return false;
    if (index.atCell(cx, cz, spec.at[1], spec.id)) return false;
    const k = packCellKey(cx, cz);
    return !isCellBlockedAt(env.solids, k, span) && !isCellBlockedAt(env.stairClear, k, span);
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

const openPredicate = (env: FacingSolveEnv, spec: InteriorPropSpec, index: FacingOccupancy) => {
  return (x: number, z: number): boolean =>
    isCellOpenForAccess(env, x, z, propAccessY(env.room, spec), spec.id, index, spec.zone_id);
};

const scoreSeatFacing = (
  spec: InteriorPropSpec,
  fp: CandidateFootprint,
  env: FacingSolveEnv,
  index: FacingOccupancy,
): number => {
  const effFacing = effectiveFacingFor(fp.facing, spec.rotation_deg);
  const front = frontCellsOfRect(fp.rect, effFacing);
  const wallHits = wallHitCount(front, env, spec);
  if (wallHits > 0) return -1000 * wallHits;
  const base =
    (roomCenterDot(fp.rect, effFacing, env) > 0 ? 10 : 0) + (fp.facing === spec.facing ? 4 : 0);
  const focal = findFocalAlongRay(fp.rect, effFacing, spec.at[1], spec.id, env, index, 2);
  const access = hasSeatEntryAccess(
    fp.rect,
    effFacing,
    focal?.dist === 1,
    openPredicate(env, spec, index),
  )
    ? 40
    : -500;
  return base + focalAlignmentScore(spec, focal) + access;
};

const scoreAnchoredFacing = (
  spec: InteriorPropSpec,
  fp: CandidateFootprint,
  env: FacingSolveEnv,
  index: FacingOccupancy,
  wallBackWeight: number,
): number => {
  const effFacing = effectiveFacingFor(fp.facing, spec.rotation_deg);
  const front = frontCellsOfRect(fp.rect, effFacing);
  const back = backCellsOfRect(fp.rect, effFacing);
  const wallHits = wallHitCount(front, env, spec);
  if (wallHits > 0) return -1000 * wallHits;
  const open = openPredicate(env, spec, index);
  let score =
    (roomCenterDot(fp.rect, effFacing, env) > 0 ? 10 : 0) + (fp.facing === spec.facing ? 4 : 0);
  if (back.some(([x, z]) => isWallOrPartitionCell(env, x, z, spec.at[1], spec.zone_id))) {
    score += wallBackWeight;
  }
  if (isWallBackedFrontBlockedWithOpenBack(spec, fp.rect, effFacing, open)) {
    score -= 400;
  }
  const access = evaluateStationAccess(spec, fp.rect, effFacing, index, open);
  if (access.pairedSeat) score += 60;
  return score + (access.mode === 'front_open' ? 80 : access.accessible ? 30 : -400);
};

const scorePerimeterStationFacing = (
  spec: InteriorPropSpec,
  fp: CandidateFootprint,
  env: FacingSolveEnv,
  index: FacingOccupancy,
): number => {
  const effFacing = effectiveFacingFor(fp.facing, spec.rotation_deg);
  const access = evaluateStationAccess(
    spec,
    fp.rect,
    effFacing,
    index,
    openPredicate(env, spec, index),
  );
  return (fp.facing === spec.facing ? 4 : 0) + (access.accessible ? 40 : -400);
};

const scoreDiningSetFacing = (
  spec: InteriorPropSpec,
  fp: CandidateFootprint,
  env: FacingSolveEnv,
  index: FacingOccupancy,
): number => {
  const open = openPredicate(env, spec, index);
  const effFacing = effectiveFacingFor(fp.facing, spec.rotation_deg);
  let score = fp.facing === spec.facing ? 4 : 0;
  if (!evaluateStationAccess(spec, fp.rect, effFacing, index, open).accessible) score -= 400;
  for (const pose of fp.chairs) {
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
  fp: CandidateFootprint,
  env: FacingSolveEnv,
  index: FacingOccupancy,
): number => {
  if (SEAT_PROP_KINDS.has(spec.kind)) return scoreSeatFacing(spec, fp, env, index);
  if (WALL_BACKED_KINDS.has(spec.kind)) return scoreAnchoredFacing(spec, fp, env, index, 120);
  if (FRONT_ACCESS_KINDS.has(spec.kind)) return scoreAnchoredFacing(spec, fp, env, index, 60);
  if (spec.kind === 'dining_set') return scoreDiningSetFacing(spec, fp, env, index);
  if (STATION_ACCESS_KINDS.has(spec.kind)) {
    return scorePerimeterStationFacing(spec, fp, env, index);
  }
  return fp.facing === spec.facing ? 4 : 0;
};

const pickBestFacing = (
  spec: InteriorPropSpec,
  env: FacingSolveEnv,
  index: FacingOccupancy,
): CardinalFacing => {
  let best = spec.facing;
  let bestScore = Number.NEGATIVE_INFINITY;
  for (const facing of CANDIDATE_FACINGS) {
    const fp = buildCandidateFootprint(spec, facing, index);
    if (!canOccupyWithFacing(spec, fp, env, index)) continue;
    const s = scoreCandidateFacing(spec, fp, env, index);
    if (s > bestScore) {
      bestScore = s;
      best = facing;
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
    surface_y_b: initial.surface_y_b,
    elevated_reachable: initial.elevated_reachable,
  };
  return resolveIndexedFacings(props, (spec, index) =>
    spec.facing_explicit !== false || spec.kind === 'rug' || spec.mount_on === 'ceiling'
      ? spec.facing
      : pickBestFacing(spec, env, index),
  );
};
