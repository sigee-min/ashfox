import type { InteriorPropSpec, InteriorRoomInput } from './contract';
import {
  buildCirculationSnapshot,
  buildCirculationSpine,
  type CirculationSpine,
} from './circulation';
import { blockedAccessSides, createFacingScorer, profileAccessSides } from './facingSolver';
import {
  isGridAccessCell,
  isLowMount,
  isMounted,
  isPassable,
  mountIsBelowStepHeight,
  overlapsDoorway,
  propGridConflict,
  type StructuralOccupancy,
} from './occupancy';
import { compileInteriorProps } from './props';
import { propCellRect, propFitsBounds, propFootprintCoords } from './propFootprint';
import { packCellKey } from '../tiles/voxelKey';
import {
  DIRS_4,
  hashSeed01,
  isCellBlockedAt,
  propSpanY,
  resolveZoneRect,
  type CellSpan,
  type OccupiedMap,
  type ZoneFootprint,
} from './zoneRect';

interface FrontSpan extends CellSpan {
  readonly owner?: string;
  readonly inferred: boolean;
}

type ReservationUndo = (() => void)[];

/** Bounded per-search reservation overlay over immutable StructuralOccupancy. */
interface PlacementSearch {
  readonly room: InteriorRoomInput;
  readonly structure: StructuralOccupancy;
  readonly clearanceOverlay: OccupiedMap;
  readonly bodiesOverlay: OccupiedMap;
  readonly reservedFront: Map<number, FrontSpan[]>;
  readonly spine: CirculationSpine;
}

interface PoseGeometry {
  readonly rect: ZoneFootprint;
  readonly coords: readonly (readonly [number, number])[];
  readonly cells: readonly number[];
  readonly span: CellSpan;
  readonly highMount: boolean;
}

const isClearanceBlocked = (search: PlacementSearch, key: number, span: CellSpan): boolean =>
  isCellBlockedAt(search.structure.solids, key, span) ||
  isCellBlockedAt(search.clearanceOverlay, key, span);

const isFrontBlockedAt = (
  map: ReadonlyMap<number, readonly FrontSpan[]>,
  k: number,
  span: CellSpan,
  owner: string | undefined,
  includeInferred: boolean,
): boolean =>
  (map.get(k) ?? []).some(
    (s) =>
      !(s.y1 <= span.y0 || s.y0 >= span.y1) &&
      (!owner || s.owner !== owner) &&
      (includeInferred || !s.inferred),
  );

const reserveSpan = <T extends CellSpan>(
  map: Map<number, T[]>,
  cell: number,
  span: T,
  undo: ReservationUndo | undefined,
): void => {
  const spans = map.get(cell) ?? [];
  const entry = { ...span };
  spans.push(entry);
  map.set(cell, spans);
  undo?.push(() => {
    spans.splice(spans.indexOf(entry), 1);
    if (!spans.length) map.delete(cell);
  });
};

const reservePropGeometry = (
  spec: InteriorPropSpec,
  geom: PoseGeometry,
  search: PlacementSearch,
  undo?: ReservationUndo,
): void => {
  if (isPassable(spec)) return;
  for (const cell of geom.cells) {
    reserveSpan(search.bodiesOverlay, cell, geom.span, undo);
    if (!geom.highMount) reserveSpan(search.clearanceOverlay, cell, geom.span, undo);
  }
  if (geom.highMount || !spec.profile?.access.length) return;
  const frontSpan: FrontSpan = {
    ...geom.span,
    owner: spec.group_id,
    inferred: spec.facing_explicit === false,
  };
  for (const [x, z] of profileAccessSides(spec, geom.rect).flat()) {
    reserveSpan(search.reservedFront, packCellKey(x, z), frontSpan, undo);
  }
};

const resolvePoseGeometry = (
  spec: InteriorPropSpec,
  bounds: ZoneFootprint,
  structure: StructuralOccupancy,
): PoseGeometry => {
  const [x, , z] = spec.at;
  const rect = propCellRect(spec);
  const coords = propFootprintCoords(spec, x, z, bounds, rect);
  return {
    rect,
    coords,
    cells: coords.map(([cx, cz]) => packCellKey(cx, cz)),
    span: propSpanY(spec),
    highMount: isMounted(spec) && !isLowMount(structure, spec),
  };
};

const isCellFreeForProp = (
  search: PlacementSearch,
  cell: number,
  span: CellSpan,
  passable: boolean,
  highMount: boolean,
): boolean => {
  if (isCellBlockedAt(search.structure.stairClear, cell, span)) return false;
  if (passable) return true;
  if (!highMount && isClearanceBlocked(search, cell, span)) return false;
  return !isCellBlockedAt(search.bodiesOverlay, cell, span);
};

const legalPoseGeometry = (
  spec: InteriorPropSpec,
  bounds: ZoneFootprint,
  search: PlacementSearch,
): PoseGeometry | undefined => {
  const [x, , z] = spec.at;
  const rect = propCellRect(spec);
  if (!propFitsBounds(spec, x, z, bounds, rect)) return undefined;
  const coords = propFootprintCoords(spec, x, z, bounds, rect);
  const { structure } = search;
  if (propGridConflict(structure, spec, x, z, { rect, coords })) return undefined;
  const span = propSpanY(spec);
  if (overlapsDoorway(structure, spec, coords, span)) return undefined;
  const highMount = isMounted(spec) && !isLowMount(structure, spec);
  const passable = isPassable(spec);
  const cells = coords.map(([cx, cz]) => packCellKey(cx, cz));
  if (!cells.every((c) => isCellFreeForProp(search, c, span, passable, highMount)))
    return undefined;
  return { rect, coords, cells, span, highMount };
};

const reservationPenalty = (
  spec: InteriorPropSpec,
  geom: PoseGeometry,
  { structure, spine }: PlacementSearch,
): number => {
  if (mountIsBelowStepHeight(structure, spec, geom.span)) return 0;
  let penalty = 0;
  for (const cell of geom.cells) {
    if (!isPassable(spec) && isCellBlockedAt(spine.lockedMap, cell, geom.span)) penalty += 100000;
    if (spec.profile && isCellBlockedAt(structure.windowClear, cell, geom.span)) penalty += 100000;
  }
  return penalty;
};

const hasAdjacentOpenCell = (
  x: number,
  z: number,
  bounds: ZoneFootprint,
  search: PlacementSearch,
  span: CellSpan,
): boolean => {
  const [ix, iz] = [Math.floor(x), Math.floor(z)];
  for (const [dx, dz] of DIRS_4) {
    const [nx, nz] = [ix + dx, iz + dz];
    if (nx < bounds.x0 || nx > bounds.x1 || nz < bounds.z0 || nz > bounds.z1) continue;
    if (
      isGridAccessCell(search.structure, nx, nz, span.y0) &&
      !isClearanceBlocked(search, packCellKey(nx, nz), span)
    )
      return true;
  }
  return false;
};

const criticalPenalty = (
  spec: InteriorPropSpec,
  bounds: ZoneFootprint,
  search: PlacementSearch,
  geom: PoseGeometry,
  includeInferred: boolean,
): number => {
  const { span, cells, rect } = geom;
  if (spec.profile?.access.length && spec.mount_on !== 'ceiling') {
    const blocked = blockedAccessSides(
      spec,
      rect,
      (x, z) =>
        isGridAccessCell(search.structure, x, z, span.y0) &&
        !isClearanceBlocked(search, packCellKey(x, z), span),
    );
    const obstructs = cells.some((c) =>
      isFrontBlockedAt(search.reservedFront, c, span, spec.group_id, includeInferred),
    );
    return (blocked ? 120 : 0) + (obstructs ? 120 : 0);
  }
  let pen = hasAdjacentOpenCell(spec.at[0], spec.at[2], bounds, search, span) ? 0 : 25;
  for (const c of cells) {
    if (isFrontBlockedAt(search.reservedFront, c, span, spec.group_id, includeInferred)) pen += 120;
  }
  return pen;
};

const scorePose = (
  pose: InteriorPropSpec,
  bounds: ZoneFootprint,
  search: PlacementSearch,
  phase: 'anchor' | 'candidate' = 'candidate',
): { readonly score: number; readonly geom: PoseGeometry } | undefined => {
  const geom = legalPoseGeometry(pose, bounds, search);
  if (!geom) return undefined;
  return {
    geom,
    score:
      criticalPenalty(pose, bounds, search, geom, phase !== 'anchor') +
      reservationPenalty(pose, geom, search),
  };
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
  if (spec.facing_explicit !== false || isPassable(spec) || spec.mount_on === 'ceiling')
    return [spec];
  return (['north', 'south', 'east', 'west'] as const).map((facing) =>
    facing === spec.facing ? spec : { ...spec, facing },
  );
};

const anchorOptions = (spec: InteriorPropSpec): readonly InteriorPropSpec[] => {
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
): ScoredCandidate<InteriorPropSpec> | undefined => {
  const [sx, sz] = [Math.round(spec.at[0]), Math.round(spec.at[2])];
  return selectMinGridCandidate(bounds.x0, bounds.x1, bounds.z0, bounds.z1, (x, z) => {
    const pose = moveProp(spec, x, z);
    const cost = pose === spec ? anchored : scorePose(pose, bounds, search)?.score;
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
};

const findCandidatePlacement = (
  spec: InteriorPropSpec,
  search: PlacementSearch,
): GroupPlacement => {
  const bounds = resolveZoneRect(search.room, spec.zone_id);
  const anchors: { readonly pose: InteriorPropSpec; readonly score: number | undefined }[] = [];
  for (const pose of anchorOptions(spec)) {
    const scored = scorePose(pose, bounds, search, 'anchor');
    if (scored?.score === 0) return { kind: 'placed', poses: [pose] };
    anchors.push({ pose, score: scored?.score });
  }
  let best: ScoredCandidate<InteriorPropSpec> | undefined;
  for (const { pose, score } of anchors) {
    const placed = findPosition(pose, search, bounds, score);
    if (
      placed &&
      (!best ||
        placed.score < (best.value.facing === spec.facing ? Math.floor(best.score) : best.score))
    )
      best = placed;
  }
  return best ? { kind: 'placed', poses: [best.value] } : { kind: 'unplaceable', prop: spec };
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
  const options = anchorOptions(moveProp(spec, spec.at[0] + dx, spec.at[2] + dz));
  const tried = options.length > 1 ? new Set<string>() : undefined;
  for (const pose of options) {
    const scored = scorePose(pose, bounds, search);
    if (!scored) continue;
    if (tried && !isPassable(pose)) {
      const signature = JSON.stringify([
        scored.geom.cells,
        scored.geom.span,
        scored.geom.highMount,
      ]);
      if (tried.has(signature)) continue;
      tried.add(signature);
    }
    const undo: ReservationUndo = [];
    reservePropGeometry(pose, scored.geom, search, undo);
    candidate.poses.push(pose);
    const remaining = scoreGroupMembers(members, [dx, dz], search, candidate);
    for (const restore of undo.reverse()) restore();
    if (remaining !== undefined) return scored.score + remaining;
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

const deferThinWallMounts = (
  ordered: readonly InteriorPropSpec[],
  structure: StructuralOccupancy,
): readonly InteriorPropSpec[] => {
  const thinMounts = new Set(
    ordered.filter(
      (spec) =>
        spec.mount_on === 'wall' &&
        !isLowMount(structure, spec) &&
        propSpanY(spec).y0 <= structure.bounds.floorY,
    ),
  );
  return [...ordered.filter((spec) => !thinMounts.has(spec)), ...thinMounts];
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

const chooseBestFacing = (
  anchor: InteriorPropSpec,
  options: readonly InteriorPropSpec[],
  bounds: ZoneFootprint,
  search: PlacementSearch,
  facing: ReturnType<typeof createFacingScorer>,
): { readonly pose: InteriorPropSpec; readonly geom: PoseGeometry | undefined } => {
  let best = anchor;
  let bestGeom: PoseGeometry | undefined;
  let cost = Infinity;
  let preference = -Infinity;
  for (const pose of options) {
    const scored = scorePose(pose, bounds, search);
    if (!scored || scored.score > cost) continue;
    const rank = facing.score(anchor, pose);
    if (scored.score === cost && rank <= preference) continue;
    best = pose;
    bestGeom = scored.geom;
    cost = scored.score;
    preference = rank;
  }
  return { pose: best, geom: bestGeom };
};

const commitFacings = (
  specs: Map<InteriorPropSpec, InteriorPropSpec>,
  withdrawals: ReadonlyMap<InteriorPropSpec, ReservationUndo>,
  search: PlacementSearch,
): void => {
  const placedProps = [...specs.values()];
  const facing = createFacingScorer(search.room, placedProps, search.structure, () =>
    buildCirculationSnapshot(
      { ...search.room, props: [], stories: [] },
      search.structure,
      [...search.structure.shellBoxes, ...search.structure.volumeBoxes],
      compileInteriorProps(placedProps).custom_mounts,
    ),
  );
  for (const [source, anchor] of specs) {
    const options = poseOptions(anchor);
    if (options.length === 1) continue;
    for (const restore of withdrawals.get(source)!) restore();
    const bounds = resolveZoneRect(search.room, anchor.zone_id);
    const { pose: best, geom } = chooseBestFacing(anchor, options, bounds, search, facing);
    reservePropGeometry(best, geom ?? resolvePoseGeometry(best, bounds, search.structure), search);
    facing.commit(anchor, best);
    specs.set(source, best);
  }
};

type GroupPlacement =
  | { readonly kind: 'placed'; readonly poses: readonly InteriorPropSpec[] }
  | { readonly kind: 'unplaceable'; readonly prop: InteriorPropSpec };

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

/** Plans all room props and group members in one bounded reservation overlay. */
export const planPropPlacements = (
  ordered: readonly InteriorPropSpec[],
  room: InteriorRoomInput,
  structure: StructuralOccupancy,
  spine: CirculationSpine = buildCirculationSpine(room, structure),
): RoomPlacement => {
  const search: PlacementSearch = {
    room,
    structure,
    clearanceOverlay: new Map(),
    bodiesOverlay: new Map(),
    reservedFront: new Map(),
    spine,
  };
  const placementOrder = deferThinWallMounts(ordered, structure);
  const groups = indexGroups(placementOrder);
  const specs = new Map<InteriorPropSpec, InteriorPropSpec>();
  const withdrawals = new Map<InteriorPropSpec, ReservationUndo>();
  for (const prop of placementOrder) {
    if (specs.has(prop)) continue;
    const group = prop.group_id ? groups.get(prop.group_id) : undefined;
    const batch = group ?? [prop];
    const conflict = findAuthoredCollision(batch, structure);
    if (conflict) return conflict;
    const outcome =
      batch.length > 1
        ? findGroupPlacement(batch, search)
        : findCandidatePlacement(batch[0]!, search);
    if (outcome.kind === 'unplaceable') return { ...outcome, group: group ?? [] };
    outcome.poses.forEach((pose, index) => {
      const undo: ReservationUndo = [];
      const bounds = resolveZoneRect(room, pose.zone_id);
      reservePropGeometry(pose, resolvePoseGeometry(pose, bounds, structure), search, undo);
      withdrawals.set(batch[index]!, undo);
      specs.set(batch[index]!, pose);
    });
  }
  commitFacings(specs, withdrawals, search);
  return { kind: 'placed', specs };
};
