import type { InteriorPropSpec, InteriorRoomInput } from './contract';
import type { CirculationSpine } from './circulation';
import {
  FACING_DIR,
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
  occupied: OccupiedMap,
  doorClear: ReadonlyOccupiedMap,
  winClear: ReadonlyOccupiedMap,
  stairCells: ReadonlyOccupiedMap,
): boolean => {
  if (!propFitsBounds(spec, x, z, bounds)) return false;
  const coords = propFootprintCoords(spec, x, z, bounds);
  const allowWindow = !TALL_WALL_PROPS.has(spec.kind);
  const highMount =
    (spec.mount_on === 'wall' && spec.kind !== 'holo_screen') || spec.mount_on === 'ceiling';
  const isRug = spec.kind === 'rug';
  const span = propSpanY(spec);
  return coords.every(([cx, cz]) => {
    if (cx < bounds.x0 || cx > bounds.x1 || cz < bounds.z0 || cz > bounds.z1) return false;
    const c = packCellKey(cx, cz);
    if (isCellBlockedAt(stairCells, c, span)) return false;
    if (highMount) return true;
    if (isRug) return !isCellBlockedAt(doorClear, c, span);
    return (
      !isCellBlockedAt(occupied, c, span) &&
      !isCellBlockedAt(doorClear, c, span) &&
      (allowWindow || !isCellBlockedAt(winClear, c, span))
    );
  });
};

const isWalkableNeighbor = (
  occupied: OccupiedMap,
  spine: CirculationSpine,
  k: number,
  span: { readonly y0: number; readonly y1: number },
): boolean => spine.spineCells.has(k) || !isCellBlockedAt(occupied, k, span);

const hasAdjacentOpenCell = (
  x: number,
  z: number,
  bounds: ZoneFootprint,
  occupied: OccupiedMap,
  spine: CirculationSpine,
  span: { readonly y0: number; readonly y1: number },
): boolean => {
  const [ix, iz] = [Math.floor(x), Math.floor(z)];
  for (const [dx, dz] of DIRS_4) {
    const [nx, nz] = [ix + dx, iz + dz];
    if (nx < bounds.x0 || nx > bounds.x1 || nz < bounds.z0 || nz > bounds.z1) continue;
    if (isWalkableNeighbor(occupied, spine, packCellKey(nx, nz), span)) return true;
  }
  return false;
};

const hasChairExternalAccess = (
  cx: number,
  cz: number,
  fdx: number,
  fdz: number,
  selfCells: ReadonlySet<number>,
  bounds: ZoneFootprint,
  occupied: OccupiedMap,
  stairCells: ReadonlyOccupiedMap,
  span: { readonly y0: number; readonly y1: number },
): boolean =>
  DIRS_4.some(([dx, dz]) => {
    if (dx === fdx && dz === fdz) return false;
    const [nx, nz] = [cx + dx, cz + dz];
    if (nx < bounds.x0 || nx > bounds.x1 || nz < bounds.z0 || nz > bounds.z1) return false;
    const k = packCellKey(nx, nz);
    return (
      !selfCells.has(k) &&
      !isCellBlockedAt(occupied, k, span) &&
      !isCellBlockedAt(stairCells, k, span)
    );
  });

const diningAccessPenalty = (
  spec: InteriorPropSpec,
  x: number,
  z: number,
  bounds: ZoneFootprint,
  occupied: OccupiedMap,
  stairCells: ReadonlyOccupiedMap,
  span: { readonly y0: number; readonly y1: number },
): number => {
  if (spec.kind !== 'dining_set') return 0;
  const selfCells = new Set(
    propFootprintCoords(spec, x, z, bounds).map(([px, pz]) => packCellKey(px, pz)),
  );
  let pen = 0;
  for (const pose of diningChairPoses(spec, x, z)) {
    const [cx, cz] = [Math.floor(pose.cx), Math.floor(pose.cz)];
    const [fdx, fdz] = FACING_DIR[pose.facing];
    if (!hasChairExternalAccess(cx, cz, fdx, fdz, selfCells, bounds, occupied, stairCells, span))
      pen += 150;
  }
  return pen;
};

const criticalPenalty = (
  spec: InteriorPropSpec,
  x: number,
  z: number,
  bounds: ZoneFootprint,
  occupied: OccupiedMap,
  reservedFront: FrontMap,
  stairCells: ReadonlyOccupiedMap,
  spine: CirculationSpine,
  span: { readonly y0: number; readonly y1: number },
): number => {
  let pen = hasAdjacentOpenCell(x, z, bounds, occupied, spine, span) ? 0 : 25;
  for (const [cx, cz] of propFootprintCoords(spec, x, z, bounds)) {
    if (isFrontBlockedAt(reservedFront, packCellKey(cx, cz), span, spec.group_id)) pen += 120;
  }
  return pen + diningAccessPenalty(spec, x, z, bounds, occupied, stairCells, span);
};

const candidatePenalty = (
  spec: InteriorPropSpec,
  x: number,
  z: number,
  bounds: ZoneFootprint,
  occupied: OccupiedMap,
  reservedFront: FrontMap,
  stairCells: ReadonlyOccupiedMap,
  spine: CirculationSpine,
  span: { readonly y0: number; readonly y1: number },
): number => {
  let pen = criticalPenalty(spec, x, z, bounds, occupied, reservedFront, stairCells, spine, span);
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
  occupied: OccupiedMap,
  doorClear: ReadonlyOccupiedMap,
  winClear: ReadonlyOccupiedMap,
  stairCells: ReadonlyOccupiedMap,
): boolean =>
  members.every((m) =>
    canPlacePropAt(
      m,
      m.at[0] + dx,
      m.at[2] + dz,
      resolveZoneRect(room, m.zone_id),
      occupied,
      doorClear,
      winClear,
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
  occupied: OccupiedMap,
  reservedFront: FrontMap,
  doorClear: ReadonlyOccupiedMap,
  winClear: ReadonlyOccupiedMap,
  stairCells: ReadonlyOccupiedMap,
  spine: CirculationSpine,
): readonly [number, number] | undefined => {
  const sumPen = (dx: number, dz: number): number =>
    members.reduce(
      (acc, m) =>
        acc +
        candidatePenalty(
          m,
          m.at[0] + dx,
          m.at[2] + dz,
          resolveZoneRect(room, m.zone_id),
          occupied,
          reservedFront,
          stairCells,
          spine,
          propSpanY(m),
        ),
      0,
    );
  if (
    canPlaceGroupAt(members, 0, 0, room, occupied, doorClear, winClear, stairCells) &&
    sumPen(0, 0) === 0
  ) {
    return [0, 0];
  }
  const bounds = resolveZoneRect(room, members[0]?.zone_id);
  const [spanX, spanZ] = [bounds.x1 - bounds.x0, bounds.z1 - bounds.z0];
  return selectMinGridCoord(-spanX, spanX, -spanZ, spanZ, (dx, dz) => {
    if (!canPlaceGroupAt(members, dx, dz, room, occupied, doorClear, winClear, stairCells))
      return undefined;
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
  occupied: OccupiedMap,
  reservedFront: FrontMap,
  doorClear: ReadonlyOccupiedMap,
  winClear: ReadonlyOccupiedMap,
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
    occupied,
    reservedFront,
    doorClear,
    winClear,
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
  occupied: OccupiedMap,
  reservedFront: FrontMap,
  doorClear: ReadonlyOccupiedMap,
  winClear: ReadonlyOccupiedMap,
  stairCells: ReadonlyOccupiedMap,
  spine: CirculationSpine,
): readonly [number, number] => {
  const bounds = resolveZoneRect(room, spec.zone_id);
  const span = propSpanY(spec);
  if (
    canPlacePropAt(spec, ax, az, bounds, occupied, doorClear, winClear, stairCells) &&
    criticalPenalty(spec, ax, az, bounds, occupied, reservedFront, stairCells, spine, span) === 0
  ) {
    return [ax, az];
  }
  const [sx, sz] = [Math.round(ax), Math.round(az)];
  return (
    selectMinGridCoord(bounds.x0, bounds.x1, bounds.z0, bounds.z1, (x, z) => {
      if (!canPlacePropAt(spec, x, z, bounds, occupied, doorClear, winClear, stairCells))
        return undefined;
      const pen = candidatePenalty(
        spec,
        x,
        z,
        bounds,
        occupied,
        reservedFront,
        stairCells,
        spine,
        span,
      );
      return (
        Math.abs(x - sx) +
        Math.abs(z - sz) +
        pen +
        hashSeed01(room.seed, `${spec.id}:${x},${z}`) * 0.1
      );
    }) ?? [ax, az]
  );
};

/** Marks placed prop footprint in occupied and its front cells in reservedFront. */
export const markPlacedProp = (
  spec: InteriorPropSpec,
  placedSpec: InteriorPropSpec,
  rx: number,
  rz: number,
  room: InteriorRoomInput,
  occupied: OccupiedMap,
  reservedFront: FrontMap,
): void => {
  if (
    (spec.mount_on === 'wall' && spec.kind !== 'holo_screen') ||
    spec.mount_on === 'ceiling' ||
    spec.kind === 'rug'
  ) {
    return;
  }
  const bounds = resolveZoneRect(room, spec.zone_id);
  const { y0, y1 } = propSpanY(placedSpec);
  for (const [cx, cz] of propFootprintCoords(placedSpec, rx, rz, bounds)) {
    addOccupied(occupied, packCellKey(cx, cz), y0, y1);
  }
  if (FRONT_ACCESS_KINDS.has(spec.kind)) {
    for (const [fx, fz] of frontCellsOfRect(
      propCellRect(placedSpec),
      effectivePropFacing(placedSpec),
    )) {
      const k = packCellKey(fx, fz);
      const list = reservedFront.get(k) ?? [];
      list.push({ y0, y1, ...(spec.group_id ? { owner: spec.group_id } : {}) });
      reservedFront.set(k, list);
    }
  }
};
