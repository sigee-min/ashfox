import type { WorldRiver, WorldRoadCrossing } from './contract';
import { clamp01, gridWorldCoord, sampleGridBilinear } from './noise';

export interface RoadRouteOptions {
  readonly name: string;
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
  readonly lockedPads: Uint8Array;
  readonly gridSize: number;
  readonly size: number;
  readonly cellSize: number;
}

class PathHeap {
  private readonly nodes: number[] = [];
  private readonly costs: number[] = [];

  get size(): number {
    return this.nodes.length;
  }

  push(node: number, cost: number): void {
    this.nodes.push(node);
    this.costs.push(cost);
    let i = this.nodes.length - 1;
    while (i > 0) {
      const p = (i - 1) >> 1;
      if (this.costs[p]! <= this.costs[i]!) break;
      [this.nodes[i], this.nodes[p]] = [this.nodes[p]!, this.nodes[i]!];
      [this.costs[i], this.costs[p]] = [this.costs[p]!, this.costs[i]!];
      i = p;
    }
  }

  pop(): number {
    const top = this.nodes[0]!;
    const lastN = this.nodes.pop()!;
    const lastC = this.costs.pop()!;
    if (this.nodes.length > 0) {
      this.nodes[0] = lastN;
      this.costs[0] = lastC;
      this.siftDown(0);
    }
    return top;
  }

  private siftDown(start: number): void {
    let i = start;
    const n = this.nodes.length;
    while (true) {
      const l = i * 2 + 1;
      const r = l + 1;
      let b = i;
      if (l < n && this.costs[l]! < this.costs[b]!) b = l;
      if (r < n && this.costs[r]! < this.costs[b]!) b = r;
      if (b === i) break;
      [this.nodes[i], this.nodes[b]] = [this.nodes[b]!, this.nodes[i]!];
      [this.costs[i], this.costs[b]] = [this.costs[b]!, this.costs[i]!];
      i = b;
    }
  }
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

const edgeTraversalCost = (
  opts: RoadRouteOptions,
  cur: number,
  next: number,
  step: number,
): number => {
  const distM = step * opts.cellSize;
  const slope = Math.abs(opts.heights[next]! - opts.heights[cur]!) / distM;
  const slopePen = slope > opts.maxSlope ? 1 + (slope - opts.maxSlope) * 28 : 1 + slope * 2;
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
  heap: PathHeap,
): void => {
  const cx = cur % opts.gridSize;
  const cz = (cur - cx) / opts.gridSize;
  for (const [dx, dz, step] of DIRS) {
    const nx = cx + dx;
    const nz = cz + dz;
    if (nx < 0 || nz < 0 || nx >= opts.gridSize || nz >= opts.gridSize) continue;
    const nIdx = nz * opts.gridSize + nx;
    if (closed[nIdx]) continue;
    const tentative = gScore[cur]! + edgeTraversalCost(opts, cur, nIdx, step);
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
  if (cells.length <= 1)
    return [
      [start[0], start[1]],
      [goal[0], goal[1]],
    ];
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
  const heap = new PathHeap();
  heap.push(startIdx, Math.hypot(gx - sx, gz - sz));
  while (heap.size > 0) {
    const cur = heap.pop();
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

const smoothLeg2d = (raw: readonly (readonly [number, number])[]): [number, number][] => {
  let pts: [number, number][] = [];
  for (const [x, z] of raw) {
    const prev = pts[pts.length - 1];
    if (!prev || Math.hypot(x - prev[0], z - prev[1]) > 1e-4) pts.push([x, z]);
  }
  for (let pass = 0; pass < 2 && pts.length >= 3; pass += 1) {
    const next: [number, number][] = [pts[0]!];
    for (let i = 0; i < pts.length - 1; i += 1) {
      const a = pts[i]!;
      const b = pts[i + 1]!;
      if (i > 0) next.push([a[0] * 0.75 + b[0] * 0.25, a[1] * 0.75 + b[1] * 0.25]);
      if (i < pts.length - 2) next.push([a[0] * 0.25 + b[0] * 0.75, a[1] * 0.25 + b[1] * 0.75]);
    }
    next.push(pts[pts.length - 1]!);
    pts = next;
  }
  return pts;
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
  clampPolylineSlopes(out, opts.maxSlope * 0.72, locked);
  return out;
};

const stampRoadCell = (
  nIdx: number,
  dist: number,
  py: number,
  halfW: number,
  shoulder: number,
  opts: RoadRouteOptions,
  roadDist: Float32Array,
  baseHeights: Float32Array,
): void => {
  if (dist > shoulder) return;
  const blend = dist <= halfW ? 1 : 1 - clamp01((dist - halfW) / (shoulder - halfW));
  if (opts.gradeTerrain && blend >= opts.roadMask[nIdx]!) {
    opts.roadMask[nIdx] = blend;
    opts.roadSurface[nIdx] = opts.surfaceIndex;
  }
  if (
    opts.gradeTerrain &&
    !opts.lockedPads[nIdx] &&
    opts.riverMask[nIdx]! < 0.25 &&
    dist < roadDist[nIdx]!
  ) {
    roadDist[nIdx] = dist;
    opts.heights[nIdx] = baseHeights[nIdx]! * (1 - blend) + py * blend;
  }
};

const stampRoadDisk = (
  px: number,
  py: number,
  pz: number,
  halfW: number,
  shoulder: number,
  radCells: number,
  opts: RoadRouteOptions,
  roadDist: Float32Array,
  baseHeights: Float32Array,
): void => {
  const [cx, cz] = worldToCell(px, pz, opts.gridSize, opts.size);
  for (let dz = -radCells; dz <= radCells; dz += 1) {
    const nz = cz + dz;
    if (nz < 0 || nz >= opts.gridSize) continue;
    for (let dx = -radCells; dx <= radCells; dx += 1) {
      const nx = cx + dx;
      if (nx < 0 || nx >= opts.gridSize) continue;
      const dist = Math.hypot(
        gridWorldCoord(nx, opts.gridSize, opts.size) - px,
        gridWorldCoord(nz, opts.gridSize, opts.size) - pz,
      );
      stampRoadCell(
        nz * opts.gridSize + nx,
        dist,
        py,
        halfW,
        shoulder,
        opts,
        roadDist,
        baseHeights,
      );
    }
  }
};

const stampRoadSegment = (
  a: readonly [number, number, number],
  b: readonly [number, number, number],
  opts: RoadRouteOptions,
  roadDist: Float32Array,
  baseHeights: Float32Array,
): void => {
  const segLen = Math.hypot(b[0] - a[0], b[2] - a[2]);
  const steps = Math.max(1, Math.ceil(segLen / (opts.cellSize * 0.5)));
  const halfW = opts.width * 0.5;
  const shoulder = halfW + Math.max(opts.cellSize * 1.1, opts.width * 0.45);
  const radCells = Math.ceil(shoulder / opts.cellSize);
  for (let s = 0; s <= steps; s += 1) {
    const t = s / steps;
    stampRoadDisk(
      a[0] + (b[0] - a[0]) * t,
      a[1] + (b[1] - a[1]) * t,
      a[2] + (b[2] - a[2]) * t,
      halfW,
      shoulder,
      radCells,
      opts,
      roadDist,
      baseHeights,
    );
  }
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

/** Routes a road/route across waypoints via slope-penalized A*, grades terrain, and records river crossings. */
export const routeAndGradePath = (
  opts: RoadRouteOptions,
): {
  readonly points: readonly (readonly [number, number, number])[];
  readonly actualMaxSlope: number;
  readonly crossings: readonly WorldRoadCrossing[];
} => {
  const smoothedPts: [number, number][] = [];
  for (let i = 0; i < opts.waypoints.length - 1; i += 1) {
    const leg = smoothLeg2d(runAStarLeg(opts.waypoints[i]!, opts.waypoints[i + 1]!, opts));
    const prev = smoothedPts[smoothedPts.length - 1];
    if (prev && leg.length > 0 && Math.hypot(leg[0]![0] - prev[0], leg[0]![1] - prev[1]) <= 1e-4)
      leg.shift();
    smoothedPts.push(...leg);
  }
  const points = sampleAndClampPolyline(smoothedPts, opts);
  const roadDist = new Float32Array(opts.gridSize * opts.gridSize).fill(Infinity);
  const baseHeights = opts.gradeTerrain ? Float32Array.from(opts.heights) : opts.heights;
  let actualMaxSlope = 0;
  for (let i = 1; i < points.length; i += 1) {
    const a = points[i - 1]!;
    const b = points[i]!;
    const ds = Math.hypot(b[0] - a[0], b[2] - a[2]);
    if (ds > 1e-4) actualMaxSlope = Math.max(actualMaxSlope, Math.abs(b[1] - a[1]) / ds);
    stampRoadSegment(a, b, opts, roadDist, baseHeights);
  }
  const crossings = opts.gradeTerrain ? detectCrossings(points, opts) : [];
  return { points, actualMaxSlope, crossings };
};
