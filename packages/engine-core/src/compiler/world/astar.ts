import type { WorldRouteKind } from '../../project/world/contract';
import type { WorldRiver, WorldRoadCrossing } from './contract';
import { MinHeap } from './hydroSort';
import { gridWorldCoord, sampleGridBilinear } from './noise';
import {
  createRoadProfile,
  resolveRoadProfileKind,
  stampRoadProfileSegment,
  type RoadBridgeZone,
  type RoadStampContext,
} from './roadGrade';
import { smoothLegToSpline } from './roadSpline';

export interface RoadRouteOptions {
  readonly name: string;
  readonly kind: 'road' | 'route';
  readonly routeKind?: WorldRouteKind;
  readonly waypoints: readonly (readonly [number, number])[];
  readonly width: number;
  readonly maxSlope: number;
  readonly gradeTerrain: boolean;
  readonly seaLevel: number;
  readonly heights: Float32Array;
  readonly roadMask: Float32Array;
  readonly roadSurface: Uint8Array;
  readonly surfaceIndex: number;
  readonly riverMask: Float32Array;
  readonly rivers: readonly WorldRiver[];
  readonly bridges: readonly RoadBridgeZone[];
  readonly lockedPads: Uint8Array;
  readonly gridSize: number;
  readonly size: number;
  readonly cellSize: number;
}

const DIRS = [
  [-1, 0, 1],
  [1, 0, 1],
  [0, -1, 1],
  [0, 1, 1],
  [-1, -1, Math.SQRT2],
  [1, -1, Math.SQRT2],
  [-1, 1, Math.SQRT2],
  [1, 1, Math.SQRT2],
] as const;

const worldToCell = (wx: number, wz: number, gridSize: number, size: number): [number, number] => {
  const half = size * 0.5;
  const cellSize = size / (gridSize - 1);
  return [
    Math.max(0, Math.min(gridSize - 1, Math.round((wx + half) / cellSize))),
    Math.max(0, Math.min(gridSize - 1, Math.round((wz + half) / cellSize))),
  ];
};

const computeHeadingPenalty = (
  opts: RoadRouteOptions,
  parent: Int32Array,
  cur: number,
  cx: number,
  cz: number,
  dx: number,
  dz: number,
  step: number,
): number => {
  if (opts.routeKind === 'ferry') return 0;
  const prev = parent[cur]!;
  if (prev < 0) return 0;
  const px = prev % opts.gridSize;
  const pz = (prev - px) / opts.gridSize;
  const [inX, inZ] = [cx - px, cz - pz];
  const inLen = Math.hypot(inX, inZ);
  if (inLen < 1e-6) return 0;
  const dot = (inX * dx + inZ * dz) / (inLen * step);
  return dot < 0.72 ? (1 - dot) * 0.28 * step * opts.cellSize : 0;
};

const edgeTraversalCost = (
  opts: RoadRouteOptions,
  cur: number,
  next: number,
  step: number,
): number => {
  const distM = step * opts.cellSize;
  if (opts.routeKind === 'ferry') {
    const onDryLand = opts.heights[next]! > opts.seaLevel + 2.5;
    return distM * (onDryLand ? 12 : 1);
  }
  const slope = Math.abs(opts.heights[next]! - opts.heights[cur]!) / distM;
  const slopePen = slope > opts.maxSlope ? 1 + (slope - opts.maxSlope) * 28 : 1 + slope * 1.15;
  const isSea = opts.gradeTerrain && opts.heights[next]! <= opts.seaLevel;
  const waterPen = isSea ? 25 : opts.riverMask[next]! > 0.2 ? 4.5 : 1;
  return distM * slopePen * waterPen;
};

const relaxAStarNeighbors = (
  opts: RoadRouteOptions,
  cur: number,
  goal: readonly [number, number],
  gScore: Float32Array,
  parent: Int32Array,
  closed: Uint8Array,
  heap: MinHeap,
): void => {
  const cx = cur % opts.gridSize;
  const cz = (cur - cx) / opts.gridSize;
  for (const [dx, dz, step] of DIRS) {
    const nx = cx + dx;
    const nz = cz + dz;
    if (nx < 0 || nz < 0 || nx >= opts.gridSize || nz >= opts.gridSize) continue;
    const nIdx = nz * opts.gridSize + nx;
    if (closed[nIdx]) continue;
    const turnPen = computeHeadingPenalty(opts, parent, cur, cx, cz, dx, dz, step);
    const tentative = gScore[cur]! + edgeTraversalCost(opts, cur, nIdx, step) + turnPen;
    if (tentative < gScore[nIdx]!) {
      gScore[nIdx] = tentative;
      parent[nIdx] = cur;
      heap.push(nIdx, tentative + Math.hypot(goal[0] - nx, goal[1] - nz) * opts.cellSize);
    }
  }
};

const traceParentCells = (
  parent: Int32Array,
  startIdx: number,
  goalIdx: number,
  opts: RoadRouteOptions,
  start: readonly [number, number],
  goal: readonly [number, number],
): [number, number][] => {
  const cells: [number, number][] = [];
  let trace = goalIdx;
  while (trace >= 0) {
    const tx = trace % opts.gridSize;
    const tz = (trace - tx) / opts.gridSize;
    cells.push([
      gridWorldCoord(tx, opts.gridSize, opts.size),
      gridWorldCoord(tz, opts.gridSize, opts.size),
    ]);
    if (trace === startIdx) break;
    trace = parent[trace]!;
  }
  cells.reverse();
  if (cells.length <= 1) {
    return [
      [start[0], start[1]],
      [goal[0], goal[1]],
    ];
  }
  cells[0] = [start[0], start[1]];
  cells[cells.length - 1] = [goal[0], goal[1]];
  return cells;
};

const runAStarLeg = (
  start: readonly [number, number],
  goal: readonly [number, number],
  opts: RoadRouteOptions,
): [number, number][] => {
  const [sx, sz] = worldToCell(start[0], start[1], opts.gridSize, opts.size);
  const [gx, gz] = worldToCell(goal[0], goal[1], opts.gridSize, opts.size);
  const count = opts.gridSize * opts.gridSize;
  const gScore = new Float32Array(count).fill(Infinity);
  const parent = new Int32Array(count).fill(-1);
  const closed = new Uint8Array(count);
  const startIdx = sz * opts.gridSize + sx;
  const goalIdx = gz * opts.gridSize + gx;
  gScore[startIdx] = 0;
  const heap = new MinHeap(count * 2);
  heap.push(startIdx, Math.hypot(gx - sx, gz - sz));
  while (heap.size > 0) {
    const cur = heap.popIndex();
    if (cur === goalIdx) break;
    if (closed[cur]) continue;
    closed[cur] = 1;
    relaxAStarNeighbors(opts, cur, [gx, gz], gScore, parent, closed, heap);
  }
  return traceParentCells(parent, startIdx, goalIdx, opts, start, goal);
};

const isLockedPoint = (pt: readonly [number, number, number], opts: RoadRouteOptions): boolean => {
  const [cx, cz] = worldToCell(pt[0], pt[2], opts.gridSize, opts.size);
  return opts.lockedPads[cz * opts.gridSize + cx] === 1;
};

const clampPolylineSlopes = (
  out: [number, number, number][],
  limit: number,
  locked: readonly boolean[],
): void => {
  const passes = Math.max(16, out.length * 2);
  for (let pass = 0; pass < passes; pass += 1) {
    for (let i = 1; i < out.length - 1; i += 1) {
      if (locked[i]) continue;
      const prev = out[i - 1]!;
      const cur = out[i]!;
      const ds = Math.hypot(cur[0] - prev[0], cur[2] - prev[2]);
      cur[1] = Math.max(prev[1] - ds * limit, Math.min(prev[1] + ds * limit, cur[1]));
    }
    for (let i = out.length - 2; i >= 1; i -= 1) {
      if (locked[i]) continue;
      const next = out[i + 1]!;
      const cur = out[i]!;
      const ds = Math.hypot(cur[0] - next[0], cur[2] - next[2]);
      cur[1] = Math.max(next[1] - ds * limit, Math.min(next[1] + ds * limit, cur[1]));
    }
  }
};

const sampleAndClampPolyline = (
  pts: readonly (readonly [number, number])[],
  opts: RoadRouteOptions,
): [number, number, number][] => {
  const out: [number, number, number][] = pts.map(([x, z]) => [
    x,
    sampleGridBilinear(opts.heights, opts.gridSize, opts.size, x, z),
    z,
  ]);
  const locked = out.map((pt) => isLockedPoint(pt, opts));
  const limit = opts.maxSlope * 0.72;
  clampPolylineSlopes(out, limit, locked);
  for (let pass = 0; pass < 2; pass += 1) {
    for (let i = 1; i < out.length - 1; i += 1) {
      if (locked[i]) continue;
      out[i]![1] = out[i - 1]![1] * 0.25 + out[i]![1] * 0.5 + out[i + 1]![1] * 0.25;
    }
  }
  clampPolylineSlopes(out, limit, locked);
  return out;
};

const findNearestRiverId = (rivers: readonly WorldRiver[], x: number, z: number): string => {
  let bestId = 'river_1';
  let bestDist = Infinity;
  for (const r of rivers) {
    for (const rp of r.points) {
      const d = Math.hypot(rp[0] - x, rp[2] - z);
      if (d < bestDist) {
        bestDist = d;
        bestId = r.id;
      }
    }
  }
  return bestId;
};

const detectCrossings = (
  points: readonly (readonly [number, number, number])[],
  opts: RoadRouteOptions,
): WorldRoadCrossing[] => {
  const markers: WorldRoadCrossing[] = [];
  let inRiver = false;
  let lastBridgeIdx = -10;
  for (let i = 1; i < points.length; i += 1) {
    const p = points[i]!;
    const riverVal = sampleGridBilinear(opts.riverMask, opts.gridSize, opts.size, p[0], p[2]);
    if (riverVal <= 0.15) {
      inRiver = false;
      continue;
    }
    if (riverVal <= 0.35 || inRiver || i - lastBridgeIdx <= 4) continue;
    inRiver = true;
    lastBridgeIdx = i;
    const prev = points[i - 1]!;
    const dx = p[0] - prev[0];
    const dz = p[2] - prev[2];
    const len = Math.max(1e-4, Math.hypot(dx, dz));
    markers.push({
      id: `${opts.name}_crossing_${markers.length + 1}`,
      roadName: opts.name,
      riverId: findNearestRiverId(opts.rivers, p[0], p[2]),
      position: [p[0], p[1] + 0.5, p[2]],
      direction: [dx / len, dz / len],
      spanWidth: opts.width + 1.5,
      bridged: false,
    });
  }
  return markers;
};

/** Routes a road/route via shared MinHeap A* + Centripetal Catmull-Rom spline, 3-band grades terrain, and records river crossings. */
export const routeAndGradePath = (
  opts: RoadRouteOptions,
): {
  readonly points: readonly (readonly [number, number, number])[];
  readonly actualMaxSlope: number;
  readonly crossings: readonly WorldRoadCrossing[];
} => {
  const splinePts: [number, number][] = [];
  for (let i = 0; i < opts.waypoints.length - 1; i += 1) {
    const leg = smoothLegToSpline(
      runAStarLeg(opts.waypoints[i]!, opts.waypoints[i + 1]!, opts),
      opts.cellSize,
      opts.width,
    );
    const prev = splinePts[splinePts.length - 1];
    if (prev && leg.length > 0 && Math.hypot(leg[0]![0] - prev[0], leg[0]![1] - prev[1]) <= 1e-4) {
      leg.shift();
    }
    splinePts.push(...leg);
  }
  const points = sampleAndClampPolyline(splinePts, opts);
  const stampCtx: RoadStampContext = {
    profile: createRoadProfile(
      resolveRoadProfileKind(opts.kind, opts.routeKind),
      opts.width,
      opts.cellSize,
    ),
    gradeTerrain: opts.gradeTerrain,
    surfaceIndex: opts.surfaceIndex,
    heights: opts.heights,
    baseHeights: opts.gradeTerrain ? Float32Array.from(opts.heights) : opts.heights,
    roadMask: opts.roadMask,
    roadSurface: opts.roadSurface,
    roadDist: new Float32Array(opts.gridSize * opts.gridSize).fill(Infinity),
    riverMask: opts.riverMask,
    lockedPads: opts.lockedPads,
    bridges: opts.bridges,
    gridSize: opts.gridSize,
    size: opts.size,
    cellSize: opts.cellSize,
  };
  let actualMaxSlope = 0;
  for (let i = 1; i < points.length; i += 1) {
    const a = points[i - 1]!;
    const b = points[i]!;
    const ds = Math.hypot(b[0] - a[0], b[2] - a[2]);
    if (ds > 1e-4) actualMaxSlope = Math.max(actualMaxSlope, Math.abs(b[1] - a[1]) / ds);
    stampRoadProfileSegment(a, b, stampCtx);
  }
  const crossings = opts.gradeTerrain ? detectCrossings(points, opts) : [];
  return { points, actualMaxSlope, crossings };
};
