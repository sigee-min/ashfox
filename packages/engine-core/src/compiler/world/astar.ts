import { clampPolylineSlopes } from './roadSlope';
import type { WorldRouteKind } from '../../project/world/contract';
import { DIRS_16, computeAStarEdgeCost, isKnightStepClear, type AStarCostOpts } from './astarCost';
import { MinHeap } from '../../math/minHeap';
import { gridWorldCoord, sampleGridBilinear } from './noise';
import type { indexBridgeReach } from './roadBridges';
import { worldGridIndex, isWaterCell } from './walkability';
import { crossesSolid, smoothLegToSpline } from './roadSpline';
import { sampleTunnelElevAt, tryPickTunnelShortcut, type TunnelShortcutEdge } from './tunnelRoute';

export interface RoadRouteOptions {
  readonly name: string;
  readonly kind: 'road' | 'route';
  readonly routeKind?: WorldRouteKind;
  readonly waypoints: readonly (readonly [number, number])[];
  readonly width: number;
  readonly maxSlope: number;
  readonly softSlopeCap?: number;
  readonly isModern?: boolean;
  readonly gradeTerrain: boolean;
  readonly seaLevel: number;
  readonly heights: Float32Array;
  readonly roadMask: Float32Array;
  readonly roadSurface: Uint8Array;
  readonly surfaceIndex: number;
  readonly riverMask: Float32Array;
  readonly waterLevel: Float32Array;
  readonly floodFloor?: Float32Array;
  readonly bridgeReach: ReturnType<typeof indexBridgeReach>;
  readonly lockedPads: Uint8Array;
  readonly blocked: (index: number) => boolean;
  readonly repelled: (index: number) => boolean;
  readonly caveTunnels?: readonly TunnelShortcutEdge[];
  readonly gridSize: number;
  readonly size: number;
  readonly cellSize: number;
}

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

class SearchScratch {
  readonly gScore: Float32Array;
  readonly parent: Int32Array;
  // Positive tags are open, negative tags are closed. Older scores and parents are stale.
  readonly tags: Int32Array;
  readonly heap = new MinHeap(64);
  readonly selfAvoid = new Set<number>();
  generation = 0;

  constructor(count: number) {
    this.gScore = new Float32Array(count);
    this.parent = new Int32Array(count);
    this.tags = new Int32Array(count);
  }

  begin(start: number, priority: number): void {
    if (this.generation === 0x7fffffff) {
      this.tags.fill(0);
      this.generation = 0;
    }
    this.generation++;
    this.heap.clear();
    this.tags[start] = this.generation;
    this.gScore[start] = 0;
    this.parent[start] = -1;
    this.heap.push(start, priority);
  }
}

type Point = readonly [number, number];

// Only the first and last steps can differ from the centre-to-centre grid stencil.
const endpointGuard = (
  opts: RoadRouteOptions,
  start: Point,
  goal: Point,
  startIdx: number,
  goalIdx: number,
) => {
  const center = (idx: number): Point => [
    gridWorldCoord(idx % opts.gridSize, opts.gridSize, opts.size),
    gridWorldCoord(Math.floor(idx / opts.gridSize), opts.gridSize, opts.size),
  ];
  const solid = (x: number, z: number) => opts.blocked(worldGridIndex(opts, x, z));
  return (from: number, to: number) => {
    if (from !== startIdx && to !== goalIdx) return true;
    const a = from === startIdx ? start : center(from);
    const b = to === goalIdx ? goal : center(to);
    return !crossesSolid(a, b, opts.cellSize, opts.size, solid);
  };
};

const relaxAStarNeighbors = (
  opts: RoadRouteOptions,
  costOpts: AStarCostOpts,
  cur: number,
  goal: readonly [number, number],
  scratch: SearchScratch,
  clearEndpoint: ReturnType<typeof endpointGuard>,
): void => {
  const { gScore, parent, tags, generation, heap } = scratch;
  const cx = cur % opts.gridSize;
  const cz = (cur - cx) / opts.gridSize;

  for (const [dx, dz, step] of DIRS_16) {
    const nx = cx + dx;
    const nz = cz + dz;
    if (nx < 0 || nz < 0 || nx >= opts.gridSize || nz >= opts.gridSize) continue;
    const nIdx = nz * opts.gridSize + nx;
    if (tags[nIdx] === -generation || opts.blocked(nIdx)) continue;
    if (
      !isKnightStepClear(cx, cz, dx, dz, opts.gridSize, opts.blocked) ||
      !clearEndpoint(cur, nIdx)
    ) {
      continue;
    }
    const turnPen = computeHeadingPenalty(opts, parent, cur, cx, cz, dx, dz, step);
    const tentative =
      gScore[cur]! + computeAStarEdgeCost(costOpts, cur, nIdx, dx, dz, step) + turnPen;
    if (tentative < (tags[nIdx] === generation ? gScore[nIdx]! : Infinity)) {
      tags[nIdx] = generation;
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
  scratch: SearchScratch,
): [number, number][] | null => {
  const [sx, sz] = worldToCell(start[0], start[1], opts.gridSize, opts.size);
  const [gx, gz] = worldToCell(goal[0], goal[1], opts.gridSize, opts.size);
  const { heap, parent, tags } = scratch;
  const startIdx = sz * opts.gridSize + sx;
  const goalIdx = gz * opts.gridSize + gx;
  if (opts.blocked(startIdx) || opts.blocked(goalIdx)) return null;
  const costOpts: AStarCostOpts = {
    ...(opts.routeKind ? { routeKind: opts.routeKind } : {}),
    maxSlope: opts.maxSlope,
    softSlopeCap:
      opts.softSlopeCap ??
      (opts.isModern
        ? Math.min(opts.maxSlope, 0.08)
        : Math.min(opts.maxSlope, opts.maxSlope > 0.3 ? 0.26 : 0.18)),
    seaLevel: opts.seaLevel,
    heights: opts.heights,
    riverMask: opts.riverMask,
    waterLevel: opts.waterLevel,
    repelled: opts.repelled,
    selfAvoid: scratch.selfAvoid,
    bridgeEdge: opts.bridgeReach.edge,
    gridSize: opts.gridSize,
    size: opts.size,
    cellSize: opts.cellSize,
  };
  const clearEndpoint = endpointGuard(opts, start, goal, startIdx, goalIdx);
  scratch.begin(startIdx, Math.hypot(gx - sx, gz - sz));
  while (heap.size > 0) {
    const cur = heap.popIndex();
    if (cur === goalIdx) return traceParentCells(parent, startIdx, goalIdx, opts, start, goal);
    if (tags[cur] === -scratch.generation) continue;
    tags[cur] = -scratch.generation;
    relaxAStarNeighbors(opts, costOpts, cur, [gx, gz], scratch, clearEndpoint);
  }
  return null;
};

type SampleOptions = Omit<RoadRouteOptions, 'bridgeReach'>;
const isLockedPoint = (
  pt: readonly [number, number, number],
  opts: SampleOptions,
  first: readonly [number, number, number],
  last: readonly [number, number, number],
): boolean => {
  const [cx, cz] = worldToCell(pt[0], pt[2], opts.gridSize, opts.size);
  const idx = cz * opts.gridSize + cx;
  if (opts.blocked(idx)) return true;
  if (opts.maxSlope > 0.3) {
    const nearEnd =
      Math.hypot(pt[0] - first[0], pt[2] - first[2]) <= 5.5 ||
      Math.hypot(pt[0] - last[0], pt[2] - last[2]) <= 5.5;
    if (nearEnd) return false;
  }
  return opts.lockedPads[idx] === 1;
};

const enforceInlandFloodFloors = (
  out: [number, number, number][],
  floodFloors: readonly number[],
  locked: boolean[],
  limit: number,
): void => {
  for (let iter = 0; iter < 4; iter += 1) {
    let worstIdx = -1;
    let worstDeficit = 0.05;
    for (let i = 1; i < out.length - 1; i += 1) {
      const deficit = floodFloors[i]! - out[i]![1];
      if (deficit > worstDeficit) {
        worstDeficit = deficit;
        worstIdx = i;
      }
    }
    if (worstIdx < 0) break;
    out[worstIdx]![1] = floodFloors[worstIdx]!;
    locked[worstIdx] = true;
    clampPolylineSlopes(out, limit, locked);
  }
};

const buildInitialPolyPoint = (
  x: number,
  z: number,
  opts: SampleOptions,
  inlandFloors: number[],
): { readonly pt: [number, number, number]; readonly isTunnel: boolean } => {
  const tunY = sampleTunnelElevAt(opts.caveTunnels, x, z);
  if (tunY !== null) {
    inlandFloors.push(-1e6);
    return { pt: [x, tunY, z], isTunnel: true };
  }
  const [cx, cz] = worldToCell(x, z, opts.gridSize, opts.size);
  const idx = cz * opts.gridSize + cx;
  const rawY = sampleGridBilinear(opts.heights, opts.gridSize, opts.size, x, z);
  const datum = opts.floodFloor?.[idx] ?? -1e6;
  const wlDatum = opts.waterLevel[idx]! > -1e5 ? opts.waterLevel[idx]! + 1.0 : -1e6;
  const isWet =
    opts.heights[idx]! <= opts.seaLevel || opts.waterLevel[idx]! > opts.heights[idx]! + 0.05;
  const dryFloor = Math.max(datum, wlDatum, opts.seaLevel + 1.0);
  inlandFloors.push(!isWet && datum > opts.seaLevel + 2.5 ? datum : -1e6);
  return { pt: [x, !isWet ? Math.max(rawY, dryFloor) : rawY, z], isTunnel: false };
};

const smoothUnlockedHeights = (
  out: [number, number, number][],
  locked: readonly boolean[],
): void => {
  for (let pass = 0; pass < 2; pass += 1) {
    for (let i = 1; i < out.length - 1; i += 1) {
      if (!locked[i]) {
        out[i]![1] = out[i - 1]![1] * 0.25 + out[i]![1] * 0.5 + out[i + 1]![1] * 0.25;
      }
    }
  }
  for (let i = 2; i < out.length - 2; i += 1) {
    if (locked[i]) continue;
    const [a, b, c] = [out[i - 2]![1], out[i]![1], out[i + 2]![1]];
    if (
      Math.round(a) === Math.round(c) &&
      (b - a) * (b - c) > 0 &&
      Math.abs(b - (a + c) * 0.5) <= 0.65
    ) {
      out[i]![1] = (a + c) * 0.5;
    }
  }
};

export const sampleAndClampPolyline = (
  pts: readonly (readonly [number, number])[],
  opts: SampleOptions,
): [number, number, number][] => {
  const inlandFloors: number[] = [];
  const init = pts.map(([x, z]) => buildInitialPolyPoint(x, z, opts, inlandFloors));
  const out = init.map((r) => r.pt);
  const [first, last] = [out[0]!, out[out.length - 1]!];
  const locked = init.map((r) => r.isTunnel || isLockedPoint(r.pt, opts, first, last));
  const limit = Math.min(opts.maxSlope * 0.68, Math.max(0.05, opts.maxSlope - 0.06));
  clampPolylineSlopes(out, limit, locked);
  smoothUnlockedHeights(out, locked);
  clampPolylineSlopes(out, limit, locked);
  if (opts.maxSlope > 0.3) enforceInlandFloodFloors(out, inlandFloors, locked, limit);
  return out;
};

const markMaskDisc = (
  mask: Set<number>,
  lx: number,
  lz: number,
  rad: number,
  opts: RoadRouteOptions,
): void => {
  const rCells = Math.ceil(rad / opts.cellSize);
  const [cx, cz] = worldToCell(lx, lz, opts.gridSize, opts.size);
  for (let dz = -rCells; dz <= rCells; dz += 1) {
    const nz = cz + dz;
    if (nz < 0 || nz >= opts.gridSize) continue;
    for (let dx = -rCells; dx <= rCells; dx += 1) {
      const nx = cx + dx;
      if (nx >= 0 && nx < opts.gridSize && Math.hypot(dx, dz) * opts.cellSize <= rad) {
        mask.add(nz * opts.gridSize + nx);
      }
    }
  }
};

const markSelfLegCorridor = (
  mask: Set<number>,
  leg: readonly (readonly [number, number])[],
  turnPt: readonly [number, number],
  opts: RoadRouteOptions,
): void => {
  const rad = Math.max(5.5, opts.width + 2.5);
  const skipTurn = rad + 3.0;
  for (let p = 0; p < leg.length; p += 2) {
    const [lx, lz] = leg[p]!;
    const dTurn = Math.hypot(lx - turnPt[0], lz - turnPt[1]);
    if (dTurn < skipTurn || dTurn > 22) continue;
    if (opts.bridgeReach.corridor(lx, lz)) continue;
    markMaskDisc(mask, lx, lz, rad, opts);
  }
};

type Path = [number, number][];
const joinRoadLeg = (
  raw: Path | null,
  hit: ReturnType<typeof tryPickTunnelShortcut>,
  smooth: (path: Path) => Path | null,
): Path | null => {
  if (hit) {
    const enter = smooth(hit.inLeg);
    const exit = smooth(hit.outLeg);
    if (enter && exit)
      return [...enter, ...hit.spine.map(([x, z]): [number, number] => [x, z]), ...exit];
  }
  return raw && smooth(raw);
};

export interface RoadSpline {
  readonly pts2d: readonly (readonly [number, number])[];
  readonly legEnds: readonly number[];
}

const routeSplinePoints = (opts: RoadRouteOptions, scratch: SearchScratch): RoadSpline | null => {
  const legEnds: number[] = [];
  scratch.selfAvoid.clear();
  const splinePts: [number, number][] = [];
  const cell = (x: number, z: number) => {
    const [gx, gz] = worldToCell(x, z, opts.gridSize, opts.size);
    return gz * opts.gridSize + gx;
  };
  const solid = (x: number, z: number) => opts.blocked(cell(x, z));
  for (let i = 0; i < opts.waypoints.length - 1; i += 1) {
    const raw = runAStarLeg(opts.waypoints[i]!, opts.waypoints[i + 1]!, opts, scratch);
    const wet = (idx: number) => isWaterCell(opts.heights, opts.waterLevel, opts.seaLevel, idx);
    const rawHasWater = raw?.some(([x, z]) => wet(cell(x, z)));
    const legBlocked = (x: number, z: number) => {
      const idx = cell(x, z);
      return opts.blocked(idx) || opts.repelled(idx) || (!rawHasWater && wet(idx));
    };
    const tunnelHit = tryPickTunnelShortcut(
      opts.waypoints[i]!,
      opts.waypoints[i + 1]!,
      raw,
      opts.caveTunnels,
      (sa, sb) => runAStarLeg(sa, sb, opts, scratch),
      opts.heights,
      opts.gridSize,
      opts.size,
      opts.maxSlope,
    );
    const smooth = (path: [number, number][]) =>
      smoothLegToSpline(path, opts.cellSize, opts.width, legBlocked, solid, opts.size);
    const leg = joinRoadLeg(raw, tunnelHit, smooth);
    if (!leg) return null;
    if (i < opts.waypoints.length - 2) {
      markSelfLegCorridor(scratch.selfAvoid, leg, opts.waypoints[i + 1]!, opts);
    }
    const prev = splinePts[splinePts.length - 1];
    if (prev && leg.length > 0 && Math.hypot(leg[0]![0] - prev[0], leg[0]![1] - prev[1]) <= 1e-4) {
      leg.shift();
    }
    splinePts.push(...leg);
    legEnds.push(splinePts.length - 1);
  }
  return { pts2d: splinePts, legEnds };
};

/** One sequential router for all legs, bridge retries and tunnel probes in a network. */
export const createRoadRouter = (gridSize: number) => {
  const scratch = new SearchScratch(gridSize * gridSize);
  return (opts: RoadRouteOptions) => {
    if (opts.gridSize !== gridSize) throw new RangeError('Road router grid size mismatch');
    return routeSplinePoints(opts, scratch);
  };
};
