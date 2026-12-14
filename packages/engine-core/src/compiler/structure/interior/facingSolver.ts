import type { CardinalFacing } from '../../../project/structure/contract';
import type { InteriorPropSpec, InteriorRoomInput } from './contract';
import {
  evaluateStationAccess,
  hasSeatEntryAccess,
  isCellReachable,
  isWallBackedFrontBlockedWithOpenBack,
  propAccessY,
} from './facingAccess';
import {
  FACING_DIR,
  isSeat,
  backCellsOfRect,
  effectiveFacingFor,
  findFocalAlongRay,
  frontCellsOfRect,
  blockedAccessSides,
  isWallOrPartitionCell,
  FacingIndex,
  type CellRect,
  type FacingOccupancy,
  type InteriorEnv,
} from './facingEnv';
import type { StructuralOccupancy } from './occupancy';
import { isGridAccessCell } from './occupancyQuery';
import { packCellKey } from '../tiles/voxelKey';

import { compileInteriorProps } from './propBatch';
import { buildCirculationSnapshot } from './solverPath';

import { isCellBlockedAt } from './zoneRect';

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
  readonly facing: CardinalFacing;
  readonly rect: CellRect;
}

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
  const access = evaluateStationAccess(spec, fp.rect, effFacing, open);
  if (access.pairedSeat) score += 60;
  return score + (access.mode === 'front_open' ? 80 : access.accessible ? 30 : -400);
};

const scoreCandidateFacing = (
  spec: InteriorPropSpec,
  fp: CandidateFootprint,
  env: FacingSolveEnv,
  index: FacingOccupancy,
): number => {
  if (isSeat(spec)) return scoreSeatFacing(spec, fp, env, index);
  if (spec.profile?.access.length === 1 && spec.profile.access[0] === 'north')
    return scoreAnchoredFacing(spec, fp, env, index, 120);
  if (spec.profile) {
    const open = openPredicate(env, spec, index);
    const blocked = blockedAccessSides(
      spec,
      fp.rect,
      open,
      effectiveFacingFor(fp.facing, spec.rotation_deg),
    );
    return (fp.facing === spec.facing ? 4 : 0) - 400 * blocked;
  }
  return fp.facing === spec.facing ? 4 : 0;
};

const buildFacingEnv = (
  room: InteriorRoomInput,
  props: readonly InteriorPropSpec[],
  structure: StructuralOccupancy,
): FacingSolveEnv => {
  const { custom_mounts } = compileInteriorProps(props);
  const initial = buildCirculationSnapshot(
    { ...room, props: [], stories: [] },
    structure,
    [...structure.shellBoxes, ...structure.volumeBoxes],
    custom_mounts,
  );
  const env: FacingSolveEnv = {
    room,
    ...structure,
    reachable: initial.reachable,
    surface_y_b: initial.surface_y_b,
    elevated_reachable: initial.elevated_reachable,
  };
  return env;
};

/** Only ranks legal poses. Committed positions replace authored hints in the ray index. */
export const createFacingScorer = (
  room: InteriorRoomInput,
  props: readonly InteriorPropSpec[],
  structure: StructuralOccupancy,
) => {
  const index = new FacingIndex(props);
  const orders = new Map(props.map((prop, order) => [prop, order]));
  let env: FacingSolveEnv | undefined;
  return {
    score(spec: InteriorPropSpec, pose: InteriorPropSpec): number {
      env ??= buildFacingEnv(room, props, structure);
      const fp = {
        facing: pose.facing,
        rect: index.rectFor(pose),
      };
      return scoreCandidateFacing(spec, fp, env, index);
    },
    commit(spec: InteriorPropSpec, pose: InteriorPropSpec): void {
      index.replace(orders.get(spec)!, pose);
    },
  };
};
