import { isPassable, blockedAccessSides } from './facingEnv';
import type { InteriorPropSpec } from './contract';
import { type StructuralOccupancy } from './occupancy';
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
import { WALL_BACKED_KINDS } from './facingEnv';
import { isFrontBlockedAt, type PlacementSearch } from './solverReservations';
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
  const passable = isPassable(spec);
  const body = structure.propBodySpan(spec);
  const clear = coords.every(([cx, cz]) => {
    const c = packCellKey(cx, cz);
    if (isCellBlockedAt(structure.stairClear, c, span)) return false;
    if (passable) return true;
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
    if (!isPassable(spec) && isCellBlockedAt(spine.lockedMap, cell, span)) penalty += 100000;
    if (
      (spec.profile || TALL_WALL_PROPS.has(spec.kind)) &&
      isCellBlockedAt(structure.windowClear, cell, span)
    )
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

// Access is declared in model space. Score its rotated cells before
// committing a pose, including clearance reserved by earlier group members.
const profilePenalty = (
  spec: InteriorPropSpec,
  coords: Coords,
  occupied: PlacementSearch['occupied'],
  reservedFront: PlacementSearch['reservedFront'],
  structure: StructuralOccupancy,
  includeInferred: boolean,
) => {
  const span = propSpanY(spec);
  const blocked = blockedAccessSides(
    spec,
    propCellRect(spec),
    (x, z) =>
      isGridAccessCell(structure, x, z, span.y0) &&
      !isCellBlockedAt(occupied.clearance, packCellKey(x, z), span),
  );
  const obstructs = coords.some(([x, z]) =>
    isFrontBlockedAt(reservedFront, packCellKey(x, z), span, spec.group_id, includeInferred),
  );
  return (blocked ? 120 : 0) + (obstructs ? 120 : 0);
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
  if (spec.profile && spec.mount_on !== 'ceiling')
    return profilePenalty(spec, coords, occupied, reservedFront, structure, includeInferred);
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

export const selectMinGridCandidate = <T>(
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

export const poseOptions = (spec: InteriorPropSpec): readonly InteriorPropSpec[] => {
  if (spec.facing_explicit !== false || isPassable(spec) || spec.mount_on === 'ceiling')
    return [spec];
  return (['north', 'south', 'east', 'west'] as const).map((facing) =>
    facing === spec.facing ? spec : { ...spec, facing },
  );
};

export const scorePose = (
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
export const anchorOptions = (spec: InteriorPropSpec): readonly InteriorPropSpec[] => {
  if (!spec.profile && !spec.at_explicit && spec.mount_on !== 'wall') return [spec];
  const options = poseOptions(spec);
  return options[0] === spec ? options : [spec, ...options.filter((pose) => pose !== spec)];
};

export const moveProp = (spec: InteriorPropSpec, x: number, z: number): InteriorPropSpec =>
  x === spec.at[0] && z === spec.at[2] ? spec : { ...spec, at: [x, spec.at[1], z] };

const findPosition = (
  spec: InteriorPropSpec,
  search: PlacementSearch,
  bounds: ZoneFootprint,
  anchored: number | undefined,
): ScoredCandidate<InteriorPropSpec> | undefined => {
  const [ax, , az] = spec.at;
  const [sx, sz] = [Math.round(ax), Math.round(az)];
  return selectMinGridCandidate(bounds.x0, bounds.x1, bounds.z0, bounds.z1, (x, z) => {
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
  let best: ScoredCandidate<InteriorPropSpec> | undefined;
  for (const { pose, score } of anchors) {
    const placed = findPosition(pose, search, bounds, score);
    // Keep the requested facing on equal cost. Seeded jitter still separates
    // equally good alternatives when that facing cannot be used.
    if (
      placed &&
      (!best ||
        placed.score < (best.value.facing === spec.facing ? Math.floor(best.score) : best.score))
    )
      best = placed;
    if (best && !spec.profile) break;
  }
  return best ? { kind: 'placed', value: best.value } : UNPLACEABLE;
};

export type GroupPlacement =
  | { readonly kind: 'placed'; readonly poses: readonly InteriorPropSpec[] }
  | { readonly kind: 'unplaceable'; readonly prop: InteriorPropSpec };

export type RoomPlacement =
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
