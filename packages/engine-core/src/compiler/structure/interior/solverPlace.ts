import { resolveCeilingDrop } from './propBody';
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
  includeInferred: boolean,
): number => {
  const span = propSpanY(spec);
  let pen = hasAdjacentOpenCell(x, z, bounds, occupied, structure, span) ? 0 : 25;
  for (const [cx, cz] of coords) {
    if (isFrontBlockedAt(reservedFront, packCellKey(cx, cz), span, spec.group_id, includeInferred))
      pen += 120;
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

const scorePose = (
  pose: InteriorPropSpec,
  bounds: ZoneFootprint,
  search: PlacementSearch,
  phase: 'anchor' | 'candidate' = 'candidate',
): number | undefined => {
  const [x, , z] = pose.at;
  const coords = legalFootprint(pose, x, z, bounds, search);
  if (!coords) return undefined;
  return (
    criticalPenalty(pose, x, z, bounds, search, coords, phase !== 'anchor') +
    reservationPenalty(pose, coords, search) +
    wallPenalty(pose, bounds)
  );
};

// Generated floor groups keep their layout orientation while searching offsets.
// At authored positions and wall mounts, try the hinted pose before other turns.
const anchorOptions = (spec: InteriorPropSpec): readonly InteriorPropSpec[] => {
  if (!spec.at_explicit && spec.mount_on !== 'wall') return [spec];
  const options = poseOptions(spec);
  return options[0] === spec ? options : [spec, ...options.filter((pose) => pose !== spec)];
};

const moveProp = (spec: InteriorPropSpec, x: number, z: number): InteriorPropSpec =>
  x === spec.at[0] && z === spec.at[2] ? spec : { ...spec, at: [x, spec.at[1], z] };

const findPosition = (
  spec: InteriorPropSpec,
  search: PlacementSearch,
  bounds: ZoneFootprint,
  anchored: number | undefined,
): InteriorPropSpec | undefined => {
  const [ax, , az] = spec.at;
  const [sx, sz] = [Math.round(ax), Math.round(az)];
  const best = selectMinGridCandidate(bounds.x0, bounds.x1, bounds.z0, bounds.z1, (x, z) => {
    const pose = moveProp(spec, x, z);
    const cost = pose === spec ? anchored : scorePose(pose, bounds, search);
    if (cost === undefined) return undefined;
    return {
      value: pose,
      score:
        Math.abs(x - sx) +
        Math.abs(z - sz) +
        cost +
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
  // A tentative front must not nudge away the seat or blocker that determines its turn.
  // Try supported turns at the requested position before translating.
  const anchors = [];
  for (const pose of anchorOptions(spec)) {
    const score = scorePose(pose, bounds, search, 'anchor');
    if (score === wallPenalty(pose, bounds)) return { kind: 'placed', value: pose };
    anchors.push({ pose, score });
  }
  for (const { pose, score } of anchors) {
    const placed = findPosition(pose, search, bounds, score);
    if (placed) return { kind: 'placed', value: placed };
  }
  return UNPLACEABLE;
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
  const options = anchorOptions(moveProp(spec, x, z));
  const tried = options.length > 1 ? new Set<string>() : undefined;
  for (const pose of options) {
    const score = scorePose(pose, bounds, search);
    if (score === undefined) continue;
    const reservations = propReservations(pose, search, bounds);
    // Fronts never block members of the same group.
    if (tried && reservations) {
      const { cells, body, clearance } = reservations;
      const signature = JSON.stringify([cells, body, clearance]);
      if (tried.has(signature)) continue;
      tried.add(signature);
    }
    const undo: ReservationUndo = [];
    reserveProp(reservations, search, undo);
    candidate.poses.push(pose);
    const remaining = scoreGroupMembers(members, [dx, dz], search, candidate);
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
  // Thin wall mounts can share walking clearance, so fit them around floor furniture.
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
      anchorOptions(prop).every((pose) => pose === prop || propGridConflict(structure, pose))
    )
      return { kind: 'collision', prop, cell };
  }
  return undefined;
};

// Rank turns against the actual anchors. Withdraw only this prop so every other
// body and front remains reserved until the winning pose replaces it.
const commitFacings = (
  specs: Map<InteriorPropSpec, InteriorPropSpec>,
  withdrawals: ReadonlyMap<InteriorPropSpec, ReservationUndo>,
  search: PlacementSearch,
): void => {
  const facing = createFacingScorer(search.room, [...specs.values()], search.structure);
  for (const [source, anchor] of specs) {
    const options = poseOptions(anchor);
    if (options.length === 1) continue;
    for (const restore of withdrawals.get(source)!) restore();
    const bounds = resolveZoneRect(search.room, anchor.zone_id);
    let best = anchor;
    let cost = Infinity;
    let preference = -Infinity;
    for (const pose of options) {
      const score = scorePose(pose, bounds, search);
      if (score === undefined || score > cost) continue;
      const rank = facing.score(anchor, pose);
      if (score === cost && rank <= preference) continue;
      best = pose;
      cost = score;
      preference = rank;
    }
    reserveProp(propReservations(best, search, bounds), search);
    facing.commit(anchor, best);
    specs.set(source, best);
  }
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
    spine: buildCirculationSpine(room, structure),
  };
  const placementOrder = deferThinWallMounts(ordered, structure);
  const groups = indexGroups(placementOrder);
  const specs = new Map<InteriorPropSpec, InteriorPropSpec>();
  const withdrawals = new Map<InteriorPropSpec, ReservationUndo>();
  for (const prop of placementOrder) {
    if (specs.has(prop)) continue;
    const group = prop.group_id ? groups.get(prop.group_id) : undefined;
    const sources = group ?? [prop];
    const batch = sources.map((spec) => resolveCeilingDrop(spec, structure.bounds.ceilY));
    const conflict = findAuthoredCollision(batch, structure);
    if (conflict) return conflict;
    const outcome = findPlacements(batch, search);
    if (outcome.kind === 'unplaceable') return { ...outcome, group: group ?? [] };
    outcome.poses.forEach((pose, index) => {
      const undo: ReservationUndo = [];
      reserveProp(propReservations(pose, search), search, undo);
      withdrawals.set(sources[index]!, undo);
      specs.set(sources[index]!, pose);
    });
  }
  commitFacings(specs, withdrawals, search);
  return { kind: 'placed', specs };
};
