import {
  SUBVOXEL_UNITS_PER_BLOCK,
  type InteriorPropSpec,
  type InteriorRoomInput,
} from './contract';
import { MAX_STEP_OVER_16, type StructuralOccupancy } from './occupancy';
import { isGridAccessCell, isLowMount, propGridConflict } from './occupancyQuery';
import { hasDiningChairEntryAccess } from './facingAccess';
import type { CirculationSpine } from './circulation';
import {
  FRONT_ACCESS_KINDS,
  WALL_BACKED_KINDS,
  effectivePropFacing,
  frontCellsOfRect,
  propCellRect,
} from './facingEnv';
import { hashSeed01 } from './propsGeo';
import { packCellKey } from '../tiles/voxelKey';
import { diningChairPoses, propFitsBounds, propFootprintCoords } from './propFootprint';
import {
  DIRS_4,
  TALL_WALL_PROPS,
  addOccupied,
  isCellBlockedAt,
  propSpanY,
  resolveZoneRect,
  type OccupiedMap,
  type ReadonlyOccupiedMap,
  type ZoneFootprint,
} from './zoneRect';

interface FrontSpan {
  readonly y0: number;
  readonly y1: number;
  readonly owner?: string;
}
type FrontMap = Map<number, FrontSpan[]>;

/** Walking/placement clearance policy is separate from actual furniture body occupancy. */
export interface PlacementReservations {
  readonly clearance: OccupiedMap;
  readonly bodies: OccupiedMap;
}

const isFrontBlockedAt = (
  map: FrontMap,
  k: number,
  span: { readonly y0: number; readonly y1: number },
  owner?: string,
): boolean =>
  (map.get(k) ?? []).some(
    (s) => !(s.y1 <= span.y0 || s.y0 >= span.y1) && (!owner || s.owner !== owner),
  );

const canPlacePropAt = (
  spec: InteriorPropSpec,
  x: number,
  z: number,
  bounds: ZoneFootprint,
  structure: StructuralOccupancy,
  occupied: PlacementReservations,
  stairCells: ReadonlyOccupiedMap,
): boolean => {
  if (!propFitsBounds(spec, x, z, bounds) || propGridConflict(structure, spec, x, z)) return false;
  const coords = propFootprintCoords(spec, x, z, bounds);
  const mounted = spec.mount_on === 'wall' || spec.mount_on === 'ceiling';
  const highMount = mounted && !isLowMount(structure, spec);
  const isRug = spec.kind === 'rug';
  const span = mounted ? structure.propBodySpan(spec) : propSpanY(spec);
  return coords.every(([cx, cz]) => {
    if (cx < bounds.x0 || cx > bounds.x1 || cz < bounds.z0 || cz > bounds.z1) return false;
    const c = packCellKey(cx, cz);
    if (isCellBlockedAt(stairCells, c, span)) return false;
    if (isRug) return true;
    if (!highMount && isCellBlockedAt(occupied.clearance, c, span)) return false;
    return !isCellBlockedAt(occupied.bodies, c, structure.propBodySpan(spec));
  });
};

const reservationPenalty = (
  spec: InteriorPropSpec,
  x: number,
  z: number,
  structure: StructuralOccupancy,
  spine: CirculationSpine,
): number => {
  const mounted = spec.mount_on === 'wall' || spec.mount_on === 'ceiling';
  const span = mounted ? structure.propBodySpan(spec) : propSpanY(spec);
  if (mounted && span.y1 <= structure.bounds.floorY + MAX_STEP_OVER_16 / SUBVOXEL_UNITS_PER_BLOCK)
    return 0;
  let penalty = 0;
  for (const [cx, cz] of propFootprintCoords(spec, x, z)) {
    const k = packCellKey(cx, cz);
    if (spec.kind !== 'rug' && isCellBlockedAt(spine.lockedMap, k, span)) penalty += 100000;
    if (isCellBlockedAt(structure.doorClear, k, span)) penalty += 100000;
    if (TALL_WALL_PROPS.has(spec.kind) && isCellBlockedAt(structure.windowClear, k, span))
      penalty += 100000;
  }
  return penalty;
};

const hasAdjacentOpenCell = (
  x: number,
  z: number,
  bounds: ZoneFootprint,
  occupied: PlacementReservations,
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
  occupied: PlacementReservations,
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
  occupied: PlacementReservations,
  reservedFront: FrontMap,
  stairCells: ReadonlyOccupiedMap,
  structure: StructuralOccupancy,
  span: { readonly y0: number; readonly y1: number },
): number => {
  let pen = hasAdjacentOpenCell(x, z, bounds, occupied, structure, span) ? 0 : 25;
  for (const [cx, cz] of propFootprintCoords(spec, x, z, bounds)) {
    if (isFrontBlockedAt(reservedFront, packCellKey(cx, cz), span, spec.group_id)) pen += 120;
  }
  return pen + diningAccessPenalty(spec, x, z, bounds, occupied, stairCells, structure, span);
};

const candidatePenalty = (
  spec: InteriorPropSpec,
  x: number,
  z: number,
  bounds: ZoneFootprint,
  occupied: PlacementReservations,
  reservedFront: FrontMap,
  stairCells: ReadonlyOccupiedMap,
  structure: StructuralOccupancy,
  span: { readonly y0: number; readonly y1: number },
): number => {
  let pen = criticalPenalty(
    spec,
    x,
    z,
    bounds,
    occupied,
    reservedFront,
    stairCells,
    structure,
    span,
  );
  if (WALL_BACKED_KINDS.has(spec.kind)) {
    const hugsWall = x === bounds.x0 || x === bounds.x1 || z === bounds.z0 || z === bounds.z1;
    if (!hugsWall) pen += 6;
  }
  return pen;
};

const canPlaceGroupAt = (
  members: readonly InteriorPropSpec[],
  dx: number,
  dz: number,
  room: InteriorRoomInput,
  structure: StructuralOccupancy,
  occupied: PlacementReservations,
  stairCells: ReadonlyOccupiedMap,
): boolean =>
  members.every((m) =>
    canPlacePropAt(
      m,
      m.at[0] + dx,
      m.at[2] + dz,
      resolveZoneRect(room, m.zone_id),
      structure,
      occupied,
      stairCells,
    ),
  );

const selectMinGridCoord = (
  x0: number,
  x1: number,
  z0: number,
  z1: number,
  scoreAt: (x: number, z: number) => number | undefined,
): readonly [number, number] | undefined => {
  let found = false;
  let bestScore = Infinity;
  let bestX = 0;
  let bestZ = 0;
  for (let z = z0; z <= z1; z += 1) {
    for (let x = x0; x <= x1; x += 1) {
      const score = scoreAt(x, z);
      if (score === undefined) continue;
      if (!found || score < bestScore) {
        found = true;
        bestScore = score;
        bestX = x;
        bestZ = z;
      }
    }
  }
  return found ? [bestX, bestZ] : undefined;
};

const findGroupDelta = (
  members: readonly InteriorPropSpec[],
  room: InteriorRoomInput,
  structure: StructuralOccupancy,
  occupied: PlacementReservations,
  reservedFront: FrontMap,
  stairCells: ReadonlyOccupiedMap,
  spine: CirculationSpine,
): readonly [number, number] | undefined => {
  const sumPen = (dx: number, dz: number): number =>
    members.reduce(
      (acc, m) =>
        acc +
        reservationPenalty(m, m.at[0] + dx, m.at[2] + dz, structure, spine) +
        candidatePenalty(
          m,
          m.at[0] + dx,
          m.at[2] + dz,
          resolveZoneRect(room, m.zone_id),
          occupied,
          reservedFront,
          stairCells,
          structure,
          propSpanY(m),
        ),
      0,
    );
  if (canPlaceGroupAt(members, 0, 0, room, structure, occupied, stairCells) && sumPen(0, 0) === 0) {
    return [0, 0];
  }
  const bounds = resolveZoneRect(room, members[0]?.zone_id);
  const [spanX, spanZ] = [bounds.x1 - bounds.x0, bounds.z1 - bounds.z0];
  return selectMinGridCoord(-spanX, spanX, -spanZ, spanZ, (dx, dz) => {
    if (!canPlaceGroupAt(members, dx, dz, room, structure, occupied, stairCells)) return undefined;
    return (
      Math.abs(dx) + Math.abs(dz) + sumPen(dx, dz) + hashSeed01(room.seed, `${dx},${dz}`) * 0.1
    );
  });
};

/** Resolves cached or optimal [dx, dz] shift for all members sharing spec.group_id. */
export const resolveGroupDeltaForSpec = (
  spec: InteriorPropSpec,
  ordered: readonly InteriorPropSpec[],
  groupDelta: Map<string, readonly [number, number]>,
  room: InteriorRoomInput,
  structure: StructuralOccupancy,
  occupied: PlacementReservations,
  reservedFront: FrontMap,
  stairCells: ReadonlyOccupiedMap,
  spine: CirculationSpine,
): readonly [number, number] | undefined => {
  if (!spec.group_id || spec.kind === 'rug') return undefined;
  const cached = groupDelta.get(spec.group_id);
  if (cached) return cached;
  const members = ordered.filter((s) => s.group_id === spec.group_id && s.kind !== 'rug');
  const delta = findGroupDelta(
    members,
    room,
    structure,
    occupied,
    reservedFront,
    stairCells,
    spine,
  );
  if (delta) groupDelta.set(spec.group_id, delta);
  return delta;
};

/** Selects nearest walkable, unblocked placement [x, z] inside spec zone bounds. */
export const findCandidatePlacement = (
  spec: InteriorPropSpec,
  ax: number,
  az: number,
  room: InteriorRoomInput,
  structure: StructuralOccupancy,
  occupied: PlacementReservations,
  reservedFront: FrontMap,
  stairCells: ReadonlyOccupiedMap,
  spine: CirculationSpine,
): readonly [number, number] | undefined => {
  const bounds = resolveZoneRect(room, spec.zone_id);
  const span = propSpanY(spec);
  if (
    canPlacePropAt(spec, ax, az, bounds, structure, occupied, stairCells) &&
    reservationPenalty(spec, ax, az, structure, spine) === 0 &&
    criticalPenalty(spec, ax, az, bounds, occupied, reservedFront, stairCells, structure, span) ===
      0
  ) {
    return [ax, az];
  }
  const [sx, sz] = [Math.round(ax), Math.round(az)];
  return selectMinGridCoord(bounds.x0, bounds.x1, bounds.z0, bounds.z1, (x, z) => {
    if (!canPlacePropAt(spec, x, z, bounds, structure, occupied, stairCells)) return undefined;
    const pen = candidatePenalty(
      spec,
      x,
      z,
      bounds,
      occupied,
      reservedFront,
      stairCells,
      structure,
      span,
    );
    return (
      Math.abs(x - sx) +
      Math.abs(z - sz) +
      pen +
      reservationPenalty(spec, x, z, structure, spine) +
      hashSeed01(room.seed, `${spec.id}:${x},${z}`) * 0.1
    );
  });
};

/** Marks placed prop footprint in occupied and its front cells in reservedFront. */
export const markPlacedProp = (
  spec: InteriorPropSpec,
  placedSpec: InteriorPropSpec,
  rx: number,
  rz: number,
  room: InteriorRoomInput,
  structure: StructuralOccupancy,
  occupied: PlacementReservations,
  reservedFront: FrontMap,
): void => {
  if (spec.kind === 'rug') return;
  const body = structure.propBodySpan(placedSpec);
  const mounted = spec.mount_on === 'wall' || spec.mount_on === 'ceiling';
  const clearance = mounted ? body : propSpanY(placedSpec);
  const highMount = mounted && !isLowMount(structure, placedSpec);
  const bounds = resolveZoneRect(room, spec.zone_id);
  for (const [cx, cz] of propFootprintCoords(placedSpec, rx, rz, bounds)) {
    const cell = packCellKey(cx, cz);
    addOccupied(occupied.bodies, cell, body.y0, body.y1);
    if (!highMount) addOccupied(occupied.clearance, cell, clearance.y0, clearance.y1);
  }
  if (!highMount && FRONT_ACCESS_KINDS.has(spec.kind)) {
    for (const [fx, fz] of frontCellsOfRect(
      propCellRect(placedSpec),
      effectivePropFacing(placedSpec),
    )) {
      const k = packCellKey(fx, fz);
      const list = reservedFront.get(k) ?? [];
      list.push({
        ...clearance,
        ...(spec.group_id ? { owner: spec.group_id } : {}),
      });
      reservedFront.set(k, list);
    }
  }
};
