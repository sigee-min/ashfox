import { resolveCeilingDrop } from './propBody';
import type { InteriorPropSpec, InteriorRoomInput } from './contract';
import { cloneOccupied, type StructuralOccupancy } from './occupancy';
import { isLowMount, propGridConflict } from './occupancyQuery';
import { buildCirculationSpine } from './circulation';
import { createFacingScorer } from './facingSolver';
import {
  propReservations,
  reserveProp,
  type PlacementSearch,
  type ReservationUndo,
} from './solverReservations';
import { hashSeed01 } from './propsGeo';
import { resolveZoneRect, type ZoneFootprint } from './zoneRect';
import {
  anchorOptions,
  moveProp,
  scorePose,
  type GroupPlacement,
  selectMinGridCandidate,
  findCandidatePlacement,
  type RoomPlacement,
  poseOptions,
} from './solverPlace';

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
