import type { InteriorPropSpec, InteriorRoomInput } from './contract';
import { cloneOccupied, type StructuralOccupancy } from './occupancy';
import {
  isGridAccessCell,
  isLowMount,
  isMounted,
  mountIsBelowStepHeight,
  overlapsDoorway,
  propClearanceSpan,
  propGridConflict,
} from './occupancyQuery';
import { hasDiningChairEntryAccess } from './facingAccess';
import { buildCirculationSpine } from './circulation';
import { createFacingScorer } from './facingSolver';
import { WALL_BACKED_KINDS } from './facingEnv';
import {
  isFrontBlockedAt,
  propReservations,
  reserveProp,
  type PlacementSearch,
  type ReservationUndo,
} from './solverReservations';
import { hashSeed01 } from './propsGeo';
import { packCellKey } from '../tiles/voxelKey';
import {
  diningChairPoses,
  propCellRect,
  propFitsBounds,
  propFootprintCoords,
} from './propFootprint';
import {
  DIRS_4,
  TALL_WALL_PROPS,
  isCellBlockedAt,
  propSpanY,
  resolveZoneRect,
  type ReadonlyOccupiedMap,
  type ZoneFootprint,
} from './zoneRect';

export type { PlacementSearch } from './solverReservations';

type PlacementOutcome<T> =
  { readonly kind: 'placed'; readonly value: T } | { readonly kind: 'unplaceable' };

const UNPLACEABLE = { kind: 'unplaceable' } as const;

type Coords = ReturnType<typeof propFootprintCoords>;

const legalFootprint = (
  spec: InteriorPropSpec,
  x: number,
  z: number,
  bounds: ZoneFootprint,
  { structure, occupied }: PlacementSearch,
): Coords | undefined => {
  const rect = propCellRect(spec);
  const chairs = diningChairPoses(spec);
  if (!propFitsBounds(spec, x, z, bounds, rect, chairs)) return undefined;
  const coords = propFootprintCoords(spec, x, z, bounds, rect, chairs);
  if (propGridConflict(structure, spec, x, z, { rect, coords })) return undefined;
  const span = propClearanceSpan(structure, spec);
  if (overlapsDoorway(structure, spec, coords, span)) return undefined;
  const highMount = isMounted(spec) && !isLowMount(structure, spec);
  const isRug = spec.kind === 'rug';
  const body = structure.propBodySpan(spec);
  const clear = coords.every(([cx, cz]) => {
    const c = packCellKey(cx, cz);
    if (isCellBlockedAt(structure.stairClear, c, span)) return false;
    if (isRug) return true;
    if (!highMount && isCellBlockedAt(occupied.clearance, c, span)) return false;
    return !isCellBlockedAt(occupied.bodies, c, body);
  });
  return clear ? coords : undefined;
};

const reservationPenalty = (
  spec: InteriorPropSpec,
  coords: Coords,
  { structure, spine }: PlacementSearch,
): number => {
  const span = propClearanceSpan(structure, spec);
  if (mountIsBelowStepHeight(structure, spec, span)) return 0;
  let penalty = 0;
  for (const [cx, cz] of coords) {
    const cell = packCellKey(cx, cz);
    if (spec.kind !== 'rug' && isCellBlockedAt(spine.lockedMap, cell, span)) penalty += 100000;
    if (TALL_WALL_PROPS.has(spec.kind) && isCellBlockedAt(structure.windowClear, cell, span))
      penalty += 100000;
  }
  return penalty;
};

const hasAdjacentOpenCell = (
  x: number,
  z: number,
  bounds: ZoneFootprint,
  occupied: PlacementSearch['occupied'],
  structure: StructuralOccupancy,
  span: { readonly y0: number; readonly y1: number },
): boolean => {
  const [ix, iz] = [Math.floor(x), Math.floor(z)];
  for (const [dx, dz] of DIRS_4) {
    const [nx, nz] = [ix + dx, iz + dz];
    if (nx < bounds.x0 || nx > bounds.x1 || nz < bounds.z0 || nz > bounds.z1) continue;
    if (
      isGridAccessCell(structure, nx, nz, span.y0) &&
      !isCellBlockedAt(occupied.clearance, packCellKey(nx, nz), span)
    )
      return true;
  }
  return false;
};

const diningAccessPenalty = (
  spec: InteriorPropSpec,
  x: number,
  z: number,
  bounds: ZoneFootprint,
  occupied: PlacementSearch['occupied'],
  stairCells: ReadonlyOccupiedMap,
  structure: StructuralOccupancy,
  span: { readonly y0: number; readonly y1: number },
): number => {
  if (spec.kind !== 'dining_set') return 0;
  const selfCells = new Set(
    propFootprintCoords(spec, x, z, bounds).map(([px, pz]) => packCellKey(px, pz)),
  );
  let pen = 0;
  for (const pose of diningChairPoses(spec, x, z)) {
    const [cx, cz] = [Math.floor(pose.cx), Math.floor(pose.cz)];
    const open = (nx: number, nz: number): boolean => {
      if (nx < bounds.x0 || nx > bounds.x1 || nz < bounds.z0 || nz > bounds.z1) return false;
      const k = packCellKey(nx, nz);
      return (
        isGridAccessCell(structure, nx, nz, span.y0) &&
        !selfCells.has(k) &&
        !isCellBlockedAt(occupied.clearance, k, span) &&
        !isCellBlockedAt(stairCells, k, span)
      );
    };
    if (!hasDiningChairEntryAccess(cx, cz, pose.facing, open)) pen += 150;
  }
  return pen;
};

const criticalPenalty = (
  spec: InteriorPropSpec,
  x: number,
  z: number,
  bounds: ZoneFootprint,
  { occupied, reservedFront, structure }: PlacementSearch,
  coords: Coords,
): number => {
  const span = propSpanY(spec);
  let pen = hasAdjacentOpenCell(x, z, bounds, occupied, structure, span) ? 0 : 25;
  for (const [cx, cz] of coords) {
    if (isFrontBlockedAt(reservedFront, packCellKey(cx, cz), span, spec.group_id)) pen += 120;
  }
  return (
    pen + diningAccessPenalty(spec, x, z, bounds, occupied, structure.stairClear, structure, span)
  );
};

const wallPenalty = (spec: InteriorPropSpec, bounds: ZoneFootprint): number => {
  const [x, , z] = spec.at;
  const hugsWall = x === bounds.x0 || x === bounds.x1 || z === bounds.z0 || z === bounds.z1;
  return WALL_BACKED_KINDS.has(spec.kind) && !hugsWall ? 6 : 0;
};

interface ScoredCandidate<T> {
  readonly score: number;
  readonly value: T;
}

const selectMinGridCandidate = <T>(
  x0: number,
  x1: number,
  z0: number,
  z1: number,
  candidateAt: (x: number, z: number) => ScoredCandidate<T> | undefined,
): ScoredCandidate<T> | undefined => {
  let best: ScoredCandidate<T> | undefined;
  for (let z = z0; z <= z1; z += 1) {
    for (let x = x0; x <= x1; x += 1) {
      const candidate = candidateAt(x, z);
      if (candidate && (!best || candidate.score < best.score)) best = candidate;
    }
  }
  return best;
};

const poseOptions = (spec: InteriorPropSpec): readonly InteriorPropSpec[] => {
  if (spec.facing_explicit !== false || spec.kind === 'rug' || spec.mount_on === 'ceiling')
    return [spec];
  return (['north', 'south', 'east', 'west'] as const).map((facing) =>
    facing === spec.facing ? spec : { ...spec, facing },
  );
};

interface RankedPose extends ScoredCandidate<InteriorPropSpec> {
  readonly preference: number;
}

// Placement costs take precedence. Semantic scores only break ties at one anchor.
const rankedPoses = (
  spec: InteriorPropSpec,
  bounds: ZoneFootprint,
  search: PlacementSearch,
): RankedPose[] => {
  const [x, , z] = spec.at;
  const options = poseOptions(spec);
  const ranked: RankedPose[] = [];
  for (const pose of options) {
    const coords = legalFootprint(pose, x, z, bounds, search);
    if (!coords) continue;
    const score =
      criticalPenalty(pose, x, z, bounds, search, coords) +
      reservationPenalty(pose, coords, search) +
      wallPenalty(pose, bounds);
    const preference = options.length === 1 ? 0 : search.facing.score(spec, pose);
    const i = ranked.findIndex(
      (other) => score < other.score || (score === other.score && preference > other.preference),
    );
    ranked.splice(i < 0 ? ranked.length : i, 0, {
      value: pose,
      score,
      preference,
    });
  }
  return ranked;
};

const moveProp = (spec: InteriorPropSpec, x: number, z: number): InteriorPropSpec =>
  x === spec.at[0] && z === spec.at[2] ? spec : { ...spec, at: [x, spec.at[1], z] };

const findPosition = (
  spec: InteriorPropSpec,
  search: PlacementSearch,
  bounds: ZoneFootprint,
): InteriorPropSpec | undefined => {
  const [ax, , az] = spec.at;
  const anchored = rankedPoses(spec, bounds, search)[0];
  if (anchored && anchored.score === wallPenalty(spec, bounds)) return anchored.value;
  const [sx, sz] = [Math.round(ax), Math.round(az)];
  const best = selectMinGridCandidate(bounds.x0, bounds.x1, bounds.z0, bounds.z1, (x, z) => {
    const pose =
      x === ax && z === az ? anchored : rankedPoses(moveProp(spec, x, z), bounds, search)[0];
    if (!pose) return undefined;
    return {
      value: pose.value,
      score:
        Math.abs(x - sx) +
        Math.abs(z - sz) +
        pose.score +
        hashSeed01(search.room.seed, `${spec.id}:${x},${z}`) * 0.1,
    };
  });
  return best?.value;
};

/** Selects a supported, unblocked placement in the prop's zone. */
export const findCandidatePlacement = (
  spec: InteriorPropSpec,
  search: PlacementSearch,
): PlacementOutcome<InteriorPropSpec> => {
  const bounds = resolveZoneRect(search.room, spec.zone_id);
  const placed = findPosition(spec, search, bounds);
  return placed ? { kind: 'placed', value: placed } : UNPLACEABLE;
};

const indexGroups = (ordered: readonly InteriorPropSpec[]): Map<string, InteriorPropSpec[]> => {
  const groups = new Map<string, InteriorPropSpec[]>();
  for (const spec of ordered) {
    if (!spec.group_id) continue;
    const group = groups.get(spec.group_id);
    if (group) group.push(spec);
    else groups.set(spec.group_id, [spec]);
  }
  return groups;
};

interface GroupMember {
  readonly spec: InteriorPropSpec;
  readonly bounds: ZoneFootprint;
}

interface GroupCandidate {
  readonly poses: InteriorPropSpec[];
  failedIndex: number;
}

const scoreGroupMembers = (
  members: readonly GroupMember[],
  [dx, dz]: readonly [number, number],
  search: PlacementSearch,
  candidate: GroupCandidate,
): number | undefined => {
  const index = candidate.poses.length;
  const member = members[index];
  if (!member) return 0;
  candidate.failedIndex = Math.max(candidate.failedIndex, index);
  const { spec, bounds } = member;
  const [x, z] = [spec.at[0] + dx, spec.at[2] + dz];
  const options = rankedPoses(moveProp(spec, x, z), bounds, search);
  const tried = options.length > 1 ? new Set<string | undefined>() : undefined;
  for (const { value: pose, score } of options) {
    const reservations = propReservations(pose, search, bounds);
    // At this member and offset, identical writes leave the same search state for the suffix.
    if (tried) {
      const signature = JSON.stringify(reservations);
      if (tried.has(signature)) continue;
      tried.add(signature);
    }
    const undo: ReservationUndo = [];
    reserveProp(reservations, search, undo);
    search.facing.commit(spec, pose);
    candidate.poses.push(pose);
    const remaining = scoreGroupMembers(members, [dx, dz], search, candidate);
    search.facing.commit(spec, spec);
    for (const restore of undo.reverse()) restore();
    if (remaining !== undefined) return score + remaining;
    candidate.poses.pop();
  }
  return undefined;
};

type GroupPlacement =
  | { readonly kind: 'placed'; readonly poses: readonly InteriorPropSpec[] }
  | { readonly kind: 'unplaceable'; readonly prop: InteriorPropSpec };

const findGroupPlacement = (
  group: readonly InteriorPropSpec[],
  search: PlacementSearch,
): GroupPlacement => {
  const members = group.map((spec) => ({
    spec,
    bounds: resolveZoneRect(search.room, spec.zone_id),
  }));
  let failedIndex = 0;
  const evaluateOffset = (dx: number, dz: number) => {
    const candidate: GroupCandidate = { poses: [], failedIndex: 0 };
    const score = scoreGroupMembers(members, [dx, dz], search, candidate);
    failedIndex = Math.max(failedIndex, candidate.failedIndex);
    return score === undefined ? undefined : { value: candidate.poses, score };
  };

  const anchored = evaluateOffset(0, 0);
  if (anchored?.score === 0) return { kind: 'placed', poses: anchored.value };
  const { x0, x1, z0, z1 } = members[0]!.bounds;
  const [spanX, spanZ] = [x1 - x0, z1 - z0];
  const best = selectMinGridCandidate(-spanX, spanX, -spanZ, spanZ, (dx, dz) => {
    const candidate = dx === 0 && dz === 0 ? anchored : evaluateOffset(dx, dz);
    if (!candidate) return undefined;
    return {
      value: candidate.value,
      score:
        Math.abs(dx) +
        Math.abs(dz) +
        candidate.score +
        hashSeed01(search.room.seed, `${dx},${dz}`) * 0.1,
    };
  });
  return best
    ? { kind: 'placed', poses: best.value }
    : { kind: 'unplaceable', prop: group[failedIndex]! };
};

const findPlacements = (
  props: readonly InteriorPropSpec[],
  search: PlacementSearch,
): GroupPlacement => {
  if (props.length > 1) return findGroupPlacement(props, search);
  const prop = props[0]!;
  const outcome = findCandidatePlacement(prop, search);
  return outcome.kind === 'placed'
    ? { kind: 'placed', poses: [outcome.value] }
    : { kind: 'unplaceable', prop };
};

const deferThinWallMounts = (
  ordered: readonly InteriorPropSpec[],
  structure: StructuralOccupancy,
): readonly InteriorPropSpec[] => {
  // Thin wall attachments can share walking clearance, but may not intersect floor
  // furniture. Resolve them after the main furnishings without changing emission order.
  const thinMounts = ordered.filter(
    (spec) =>
      spec.mount_on === 'wall' &&
      !isLowMount(structure, spec) &&
      structure.propBodySpan(spec).y0 <= structure.bounds.floorY,
  );
  const deferred = new Set(thinMounts);
  return [...ordered.filter((spec) => !deferred.has(spec)), ...thinMounts];
};

type RoomPlacement =
  | {
      readonly kind: 'placed';
      readonly specs: ReadonlyMap<InteriorPropSpec, InteriorPropSpec>;
    }
  | {
      readonly kind: 'unplaceable';
      readonly prop: InteriorPropSpec;
      readonly group: readonly InteriorPropSpec[];
    }
  | {
      readonly kind: 'collision';
      readonly prop: InteriorPropSpec;
      readonly cell: readonly [number, number, number];
    };

const findAuthoredCollision = (
  props: readonly InteriorPropSpec[],
  structure: StructuralOccupancy,
): Extract<RoomPlacement, { kind: 'collision' }> | undefined => {
  for (const prop of props) {
    if (!prop.at_explicit) continue;
    const cell = propGridConflict(structure, prop);
    if (
      cell &&
      poseOptions(prop).every((pose) => pose === prop || propGridConflict(structure, pose))
    )
      return { kind: 'collision', prop, cell };
  }
  return undefined;
};

/** Plans all room props and group members in one private occupancy draft. */
export const planPropPlacements = (
  ordered: readonly InteriorPropSpec[],
  room: InteriorRoomInput,
  structure: StructuralOccupancy,
): RoomPlacement => {
  const search: PlacementSearch = {
    room,
    structure,
    occupied: { clearance: cloneOccupied(structure.solids), bodies: new Map() },
    reservedFront: new Map(),
    facing: createFacingScorer(room, ordered, structure),
    spine: buildCirculationSpine(room, structure),
  };
  const placementOrder = deferThinWallMounts(ordered, structure);
  const groups = indexGroups(placementOrder);
  const specs = new Map<InteriorPropSpec, InteriorPropSpec>();
  for (const prop of placementOrder) {
    if (specs.has(prop)) continue;
    const group = prop.group_id ? groups.get(prop.group_id) : undefined;
    const batch = group ?? [prop];
    const conflict = findAuthoredCollision(batch, structure);
    if (conflict) return conflict;
    const outcome = findPlacements(batch, search);
    if (outcome.kind === 'unplaceable') return { ...outcome, group: group ?? [] };
    outcome.poses.forEach((pose, index) => {
      reserveProp(propReservations(pose, search), search);
      search.facing.commit(batch[index]!, pose);
      specs.set(batch[index]!, pose);
    });
  }
  return { kind: 'placed', specs };
};
