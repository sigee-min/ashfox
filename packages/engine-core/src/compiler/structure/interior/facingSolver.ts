import type { CardinalFacing } from '../../../project/structure/contract';
import { OPPOSITE } from '../gridQuery';
import {
  SUBVOXEL_UNITS_PER_BLOCK,
  type InteriorPropKind,
  type InteriorPropSpec,
  type InteriorRoomInput,
  type SubVoxelBoxIR,
} from './contract';
import { addPartitionCells, collectStairCells, isNonWalkObstacle } from './solverPath';
import {
  DIRS_4,
  addOccupied,
  boxCellRange16,
  cellKey,
  collectDoorClearZones,
  diningChairPoses,
  isCellBlockedAt,
  propFitsBounds,
  propFootprintCoords,
  propSpanY,
  resolveZoneRect,
  snapRotateFacing,
  type OccupiedMap,
} from './zoneRect';

export interface CellRect {
  readonly x0: number;
  readonly x1: number;
  readonly z0: number;
  readonly z1: number;
}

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
  'sofas',
  'cushion',
  'cushions',
]);

export const FOCAL_PROP_KINDS: ReadonlySet<InteriorPropKind> = new Set([
  'table',
  'tables',
  'dining_set',
  'low_table',
  'counter',
  'l_counter',
  'terminal',
  'terminals',
  'console_terminal',
  'fireplace',
  'holo_screen',
]);

export const WALL_BACKED_KINDS: ReadonlySet<InteriorPropKind> = new Set([
  'shelving',
  'cabinet',
  'wardrobe',
  'display_case',
  'fireplace',
  'wall_shelf',
  'bed',
  'nightstand',
]);

export const STATION_ACCESS_KINDS: ReadonlySet<InteriorPropKind> = new Set([
  'counter',
  'l_counter',
  'terminal',
  'terminals',
  'console_terminal',
  'holo_screen',
  'fireplace',
  'shelving',
  'cabinet',
  'wardrobe',
  'display_case',
  'barrel_rack',
  'bed',
  'nightstand',
  'table',
  'tables',
  'low_table',
  'dining_set',
]);

export const FRONT_ACCESS_KINDS: ReadonlySet<InteriorPropKind> = new Set([
  'counter',
  'l_counter',
  'terminal',
  'terminals',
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

const effectiveFacingFor = (facing: CardinalFacing, rotationDeg?: number): CardinalFacing =>
  rotationDeg !== undefined ? snapRotateFacing(facing, rotationDeg).facing : facing;

export const effectivePropFacing = (spec: InteriorPropSpec): CardinalFacing =>
  effectiveFacingFor(spec.facing, spec.rotation_deg);

export const propCellRect = (
  spec: InteriorPropSpec,
  facingOverride: CardinalFacing = spec.facing,
): CellRect => {
  const [wB, dB] = spec.size ?? [1, 1];
  const [rw, rd] = facingOverride === 'east' || facingOverride === 'west' ? [dB, wB] : [wB, dB];
  const u = SUBVOXEL_UNITS_PER_BLOCK;
  const [x0, z0, x1, z1] = boxCellRange16({
    from_16: [spec.at[0] * u, 0, spec.at[2] * u],
    to_16: [(spec.at[0] + rw) * u, u, (spec.at[2] + rd) * u],
    pivot_16: [(spec.at[0] + rw / 2) * u, 0, (spec.at[2] + rd / 2) * u],
    rotation_y_deg: spec.rotation_deg ?? 0,
  });
  return { x0, x1, z0, z1 };
};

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

export interface InteriorEnv {
  readonly room: InteriorRoomInput;
  readonly floorY: number;
  readonly ix0: number;
  readonly ix1: number;
  readonly iz0: number;
  readonly iz1: number;
  readonly partitionWall: ReadonlySet<string>;
  readonly structBlocked: OccupiedMap;
  readonly doorClear: OccupiedMap;
  readonly stairCells: OccupiedMap;
}

const collectPartitionWalls = (room: InteriorRoomInput, floorY: number): ReadonlySet<string> => {
  const partitionWall = new Set<string>();
  for (const vol of room.volumes) {
    if (vol.kind !== 'partition') continue;
    addPartitionCells(room, vol, (k, y0) => {
      if (y0 < floorY + 2) partitionWall.add(k);
    });
  }
  return partitionWall;
};

const collectStructBlocked = (structuralBoxes: readonly SubVoxelBoxIR[]): OccupiedMap => {
  const structBlocked: OccupiedMap = new Map();
  const u = SUBVOXEL_UNITS_PER_BLOCK;
  for (const box of structuralBoxes) {
    const tag = box.semantic_tag ?? '';
    if (isNonWalkObstacle(tag) || box.to_16[1] - box.from_16[1] <= 3.5) continue;
    const [bx0, bz0, bx1, bz1] = boxCellRange16(box);
    for (let z = bz0; z <= bz1; z += 1) {
      for (let x = bx0; x <= bx1; x += 1) {
        addOccupied(structBlocked, cellKey(x, z), box.from_16[1] / u, box.to_16[1] / u);
      }
    }
  }
  return structBlocked;
};

export const buildInteriorEnv = (
  room: InteriorRoomInput,
  structuralBoxes: readonly SubVoxelBoxIR[] = [],
): InteriorEnv => {
  const floorY = room.bounds_from[1] + 1;
  return {
    room,
    floorY,
    ix0: room.bounds_from[0] + 1,
    ix1: room.bounds_to[0] - 1,
    iz0: room.bounds_from[2] + 1,
    iz1: room.bounds_to[2] - 1,
    partitionWall: collectPartitionWalls(room, floorY),
    structBlocked: collectStructBlocked(structuralBoxes),
    doorClear: collectDoorClearZones(room.openings),
    stairCells: collectStairCells(room),
  };
};

export const isWallOrPartitionCell = (
  env: InteriorEnv,
  x: number,
  z: number,
  y: number,
  zoneId?: string,
): boolean => {
  if (x < env.ix0 || x > env.ix1 || z < env.iz0 || z > env.iz1) return true;
  if (y <= env.floorY + 0.8 && env.partitionWall.has(cellKey(x, z))) return true;
  if (zoneId && y > env.floorY + 0.8) {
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

const isCellOpenForAccess = (
  env: InteriorEnv,
  x: number,
  z: number,
  y: number,
  selfId: string,
  props: readonly InteriorPropSpec[],
): boolean => {
  if (isWallOrPartitionCell(env, x, z, y)) return false;
  if (findPropAtCell(x, z, y, selfId, props)) return false;
  if (y <= env.floorY + 0.8) {
    const k = cellKey(x, z);
    const span = { y0: y, y1: y + 1.5 };
    if (isCellBlockedAt(env.structBlocked, k, span) || isCellBlockedAt(env.stairCells, k, span)) {
      return false;
    }
  }
  return true;
};

const canOccupyWithFacing = (
  spec: InteriorPropSpec,
  facing: CardinalFacing,
  env: InteriorEnv,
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
    const k = cellKey(cx, cz);
    return (
      !isCellBlockedAt(env.structBlocked, k, span) &&
      !isCellBlockedAt(env.doorClear, k, span) &&
      !isCellBlockedAt(env.stairCells, k, span)
    );
  });
};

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
  const baseFront = frontCellsOfRect(rect, facing);
  for (let dist = 1; dist <= maxDist; dist += 1) {
    const step = dist - 1;
    for (const [bx, bz] of baseFront) {
      const [cx, cz] = [bx + dx * step, bz + dz * step];
      if (isWallOrPartitionCell(env, cx, cz, y)) continue;
      const hit = findPropAtCell(cx, cz, y, selfId, props);
      if (hit && FOCAL_PROP_KINDS.has(hit.kind)) return { prop: hit, dist };
    }
  }
  return null;
};

const roomCenterDot = (rect: CellRect, facing: CardinalFacing, env: InteriorEnv): number => {
  const cx = (rect.x0 + rect.x1) * 0.5;
  const cz = (rect.z0 + rect.z1) * 0.5;
  const rx = (env.ix0 + env.ix1) * 0.5;
  const rz = (env.iz0 + env.iz1) * 0.5;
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
  env: InteriorEnv,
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
  env: InteriorEnv,
  spec: InteriorPropSpec,
): number =>
  cells.filter(([x, z]) => isWallOrPartitionCell(env, x, z, spec.at[1], spec.zone_id)).length;

const scoreSeatFacing = (
  spec: InteriorPropSpec,
  facing: CardinalFacing,
  env: InteriorEnv,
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
  env: InteriorEnv,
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
  env: InteriorEnv,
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
  env: InteriorEnv,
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
  structuralBoxes: readonly SubVoxelBoxIR[] = [],
): readonly InteriorPropSpec[] => {
  const env = buildInteriorEnv(room, structuralBoxes);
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
