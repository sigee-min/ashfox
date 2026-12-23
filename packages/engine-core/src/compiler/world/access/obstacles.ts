/**
 * Per-batch column index, exact L1 distance transform, legality checks, shared walk
 * reservations, and final union step-shape assignment (#3718).
 */

import {
  CARDINAL_DIRS,
  compareText,
  isOddTick,
  toCardinal,
  type AccessBlocker,
  type AccessReservation,
  type AccessTerrain,
  type AccessVolume,
  type CardinalDir,
  type CellBounds,
  type PublicWalkCell,
  type TransformedPort,
  type WalkSurfaceKind,
} from './types';

export const INF_DIST = 0x3fffffff;

export interface ColumnSpan {
  readonly minY: number;
  readonly maxY: number;
  readonly id: string;
}

export interface ReservationEntry {
  readonly x: number;
  readonly z: number;
  readonly y: number;
  supportFromY: number;
  headroomTicks: number;
  level: boolean;
  readonly portIds: string[];
}

interface StepShape {
  readonly kind: WalkSurfaceKind;
  readonly facing: CardinalDir | null;
}

export interface BatchIndex {
  readonly bounds: CellBounds;
  readonly depth: number;
  readonly terrain: AccessTerrain;
  readonly maxSupportTicks: number;
  readonly obstacles: Map<number, ColumnSpan[]>;
  readonly publicTargets: Map<number, PublicWalkCell[]>;
  readonly targetDist: Int32Array;
}

export const inBounds = (b: CellBounds, x: number, z: number): boolean =>
  x >= b.minX && x <= b.maxX && z >= b.minZ && z <= b.maxZ;

export const colIndex = (i: BatchIndex, x: number, z: number): number =>
  (x - i.bounds.minX) * i.depth + (z - i.bounds.minZ);

export const colX = (i: BatchIndex, ci: number): number => i.bounds.minX + Math.floor(ci / i.depth);
export const colZ = (i: BatchIndex, ci: number): number => i.bounds.minZ + (ci % i.depth);

const pushMap = <V>(map: Map<number, V[]>, key: number, value: V): void => {
  const list = map.get(key);
  if (list) list.push(value);
  else map.set(key, [value]);
};

const computeBatchBounds = (
  t: CellBounds,
  ports: readonly TransformedPort[],
  r: number,
): CellBounds => {
  let minX = INF_DIST;
  let maxX = -INF_DIST;
  let minZ = INF_DIST;
  let maxZ = -INF_DIST;
  for (const p of ports) {
    minX = Math.min(minX, Math.max(t.minX, p.threshold.x - r));
    maxX = Math.max(maxX, Math.min(t.maxX, p.threshold.x + r));
    minZ = Math.min(minZ, Math.max(t.minZ, p.threshold.z - r));
    maxZ = Math.max(maxZ, Math.min(t.maxZ, p.threshold.z + r));
  }
  return minX <= maxX && minZ <= maxZ
    ? { minX, maxX, minZ, maxZ }
    : { minX: t.minX, maxX: t.minX - 1, minZ: t.minZ, maxZ: t.minZ - 1 };
};

/** Exact two-pass L1 Manhattan distance transform over the batch bounds. */
const distanceTransform = (
  w: number,
  d: number,
  targets: ReadonlyMap<number, unknown>,
): Int32Array => {
  const dist = new Int32Array(w * d).fill(INF_DIST);
  for (const ci of targets.keys()) dist[ci] = 0;
  for (let x = 0; x < w; x += 1) {
    const row = x * d;
    for (let z = 0; z < d; z += 1) {
      const ci = row + z;
      if (x > 0 && dist[ci - d] + 1 < dist[ci]) dist[ci] = dist[ci - d] + 1;
      if (z > 0 && dist[ci - 1] + 1 < dist[ci]) dist[ci] = dist[ci - 1] + 1;
    }
  }
  for (let x = w - 1; x >= 0; x -= 1) {
    const row = x * d;
    for (let z = d - 1; z >= 0; z -= 1) {
      const ci = row + z;
      if (x + 1 < w && dist[ci + d] + 1 < dist[ci]) dist[ci] = dist[ci + d] + 1;
      if (z + 1 < d && dist[ci + 1] + 1 < dist[ci]) dist[ci] = dist[ci + 1] + 1;
    }
  }
  return dist;
};

const indexVolumes = (
  bounds: CellBounds,
  depth: number,
  volumes: readonly AccessVolume[],
): Map<number, ColumnSpan[]> => {
  const obstacles = new Map<number, ColumnSpan[]>();
  for (const v of volumes) {
    const b = v.bounds;
    const x0 = Math.max(bounds.minX, b.minX);
    const x1 = Math.min(bounds.maxX, b.maxX);
    const z0 = Math.max(bounds.minZ, b.minZ);
    const z1 = Math.min(bounds.maxZ, b.maxZ);
    if (x0 > x1 || z0 > z1 || b.minY >= b.maxY) continue;
    const span: ColumnSpan = { minY: b.minY, maxY: b.maxY, id: v.id };
    for (let x = x0; x <= x1; x += 1) {
      const row = (x - bounds.minX) * depth;
      for (let z = z0; z <= z1; z += 1) pushMap(obstacles, row + (z - bounds.minZ), span);
    }
  }
  for (const list of obstacles.values()) {
    list.sort((a, b) => a.minY - b.minY || a.maxY - b.maxY || compareText(a.id, b.id));
  }
  return obstacles;
};

const indexTargets = (
  bounds: CellBounds,
  depth: number,
  publicCells: readonly PublicWalkCell[],
): Map<number, PublicWalkCell[]> => {
  const publicTargets = new Map<number, PublicWalkCell[]>();
  for (const cell of publicCells) {
    if (!inBounds(bounds, cell.x, cell.z)) continue;
    pushMap(publicTargets, (cell.x - bounds.minX) * depth + (cell.z - bounds.minZ), cell);
  }
  for (const list of publicTargets.values()) {
    list.sort((a, b) => a.y - b.y || compareText(a.targetId, b.targetId));
  }
  return publicTargets;
};

export const buildBatchIndex = (
  terrain: AccessTerrain,
  ports: readonly TransformedPort[],
  radius: number,
  volumes: readonly AccessVolume[],
  publicCells: readonly PublicWalkCell[],
  maxSupportTicks: number,
): BatchIndex => {
  const bounds = computeBatchBounds(terrain.bounds, ports, radius);
  const w = Math.max(0, bounds.maxX - bounds.minX + 1);
  const depth = Math.max(0, bounds.maxZ - bounds.minZ + 1);
  const empty = w === 0 || depth === 0;
  const obstacles = empty ? new Map<number, ColumnSpan[]>() : indexVolumes(bounds, depth, volumes);
  const publicTargets = empty
    ? new Map<number, PublicWalkCell[]>()
    : indexTargets(bounds, depth, publicCells);
  const targetDist =
    publicTargets.size > 0
      ? distanceTransform(w, depth, publicTargets)
      : new Int32Array(w * depth).fill(INF_DIST);
  return { bounds, depth, terrain, maxSupportTicks, obstacles, publicTargets, targetDist };
};

export const hasPublicAt = (index: BatchIndex, ci: number, y: number): boolean =>
  Boolean(index.publicTargets.get(ci)?.some((t) => t.y === y));

const findSpan = (index: BatchIndex, ci: number, minY: number, maxY: number): ColumnSpan | null => {
  const spans = index.obstacles.get(ci);
  if (!spans) return null;
  for (const s of spans) if (s.minY < maxY && minY < s.maxY) return s;
  return null;
};

/** Headroom above y, and a street keeps its height: its column is entered only at its cells. */
export const checkStanding = (
  index: BatchIndex,
  x: number,
  z: number,
  y: number,
  headroomTicks: number,
): AccessBlocker | null => {
  if (!inBounds(index.bounds, x, z)) return null;
  const ci = colIndex(index, x, z);
  const hit = findSpan(index, ci, y, y + headroomTicks);
  if (hit) return { x, z, y, reason: 'headroom-blocked', sourceId: hit.id };
  const roads = index.publicTargets.get(ci);
  return roads && !roads.some((t) => t.y === y)
    ? { x, z, y, reason: 'street-blocked', sourceId: roads[0].targetId }
    : null;
};

export const checkWalkCell = (
  index: BatchIndex,
  x: number,
  z: number,
  y: number,
  headroomTicks: number,
  isGoal: boolean,
): AccessBlocker | null => {
  if (!inBounds(index.bounds, x, z) || !inBounds(index.terrain.bounds, x, z)) {
    return { x, z, y, reason: 'bounds-blocked' };
  }
  const s = index.terrain.sample(x, z);
  if (!s) return { x, z, y, reason: 'bounds-blocked' };
  if (s.waterY !== null && (isGoal ? y <= s.waterY : s.groundY <= s.waterY || y <= s.waterY)) {
    return { x, z, y, reason: 'water-blocked' };
  }
  if (!isGoal && (y < s.groundY || y - s.groundY > index.maxSupportTicks)) {
    return { x, z, y, reason: 'cliff-blocked' };
  }
  const under = y > s.groundY ? findSpan(index, colIndex(index, x, z), s.groundY, y) : null;
  return under
    ? { x, z, y, reason: 'headroom-blocked', sourceId: under.id }
    : checkStanding(index, x, z, y, headroomTicks);
};

export const commitReservation = (
  reserved: Map<number, ReservationEntry>,
  ci: number,
  portId: string,
  entry: Omit<ReservationEntry, 'portIds'>,
): void => {
  const ex = reserved.get(ci);
  if (!ex) return void reserved.set(ci, { ...entry, portIds: [portId] });
  if (entry.headroomTicks > ex.headroomTicks) ex.headroomTicks = entry.headroomTicks;
  if (entry.supportFromY < ex.supportFromY) ex.supportFromY = entry.supportFromY;
  ex.level = ex.level || entry.level;
  if (!ex.portIds.includes(portId)) ex.portIds.push(portId);
};

const computeShape = (
  index: BatchIndex,
  reserved: ReadonlyMap<number, ReservationEntry>,
  e: ReservationEntry,
): StepShape => {
  if (isOddTick(e.y)) return { kind: 'slab', facing: null };
  if (e.level) return { kind: 'block', facing: null };
  let count = 0;
  let facing: CardinalDir | null = null;
  for (const d of CARDINAL_DIRS) {
    const nx = e.x + d.dx;
    const nz = e.z + d.dz;
    if (!inBounds(index.bounds, nx, nz)) continue;
    const nci = colIndex(index, nx, nz);
    const res = reserved.get(nci);
    if (!(res ? res.y === e.y - 1 : hasPublicAt(index, nci, e.y - 1))) continue;
    count += 1;
    facing = toCardinal(-d.dx, -d.dz);
  }
  return count === 1 && facing ? { kind: 'stair', facing } : { kind: 'block', facing: null };
};

export const finalizeUnion = (
  index: BatchIndex,
  reserved: ReadonlyMap<number, ReservationEntry>,
): { shapes: Map<number, StepShape>; reservedWalk: AccessReservation[] } => {
  const shapes = new Map<number, StepShape>();
  const reservedWalk: AccessReservation[] = [];
  for (const [ci, e] of reserved) {
    const shape = computeShape(index, reserved, e);
    shapes.set(ci, shape);
    reservedWalk.push({
      x: e.x,
      z: e.z,
      y: e.y,
      kind: shape.kind,
      facing: shape.facing,
      supportFromY: e.supportFromY,
      supportToY: e.y,
      headroomTicks: e.headroomTicks,
      portIds: [...e.portIds].sort(compareText),
    });
  }
  reservedWalk.sort((a, b) => a.x - b.x || a.z - b.z || a.y - b.y);
  return { shapes, reservedWalk };
};
