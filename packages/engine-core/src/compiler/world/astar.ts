import type { WorldRouteKind } from '../../project/world/contract';
import { DIRS_16, computeAStarEdgeCost, isKnightStepClear, type AStarCostOpts } from './astarCost';
import { bridgeAxisNear, type BridgeDeckFootprint } from './bridgeDeck';
import { MinHeap } from './hydroSort';
import { gridWorldCoord, sampleGridBilinear } from './noise';
import {
  createRoadProfile,
  resolveRoadProfileKind,
  stampRoadProfileSegment,
  type RoadBridgeZone,
  type RoadStampContext,
} from './roadGrade';
import { isWaterCell } from './walkability';
import { smoothLegToSpline } from './roadSpline';
import {
  isInsideTunnelOverburden,
  sampleTunnelElevAt,
  tryPickTunnelShortcut,
  type TunnelShortcutEdge,
} from './tunnelRoute';

interface RoadRouteOptions {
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
  readonly bridges: readonly RoadBridgeZone[];
  readonly lockedPads: Uint8Array;
  /** Cells under a placed structure footprint: never entered by the route. */
  readonly buildings?: Uint8Array;
  /** Cells within 1.5m of POIs or cave mouths: avoided by road centerlines. */
  readonly repulsionMask?: Uint8Array;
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

const relaxAStarNeighbors = (
  opts: RoadRouteOptions,
  costOpts: AStarCostOpts,
  cur: number,
  goal: readonly [number, number],
  gScore: Float32Array,
  parent: Int32Array,
  closed: Uint8Array,
  heap: MinHeap,
): void => {
  const cx = cur % opts.gridSize;
  const cz = (cur - cx) / opts.gridSize;
  const goalIdx = goal[1] * opts.gridSize + goal[0];
  for (const [dx, dz, step] of DIRS_16) {
    const nx = cx + dx;
    const nz = cz + dz;
    if (nx < 0 || nz < 0 || nx >= opts.gridSize || nz >= opts.gridSize) continue;
    const nIdx = nz * opts.gridSize + nx;
    if (closed[nIdx] || (nIdx !== goalIdx && opts.buildings?.[nIdx])) continue;
    if (nIdx !== goalIdx && !isKnightStepClear(cx, cz, dx, dz, opts.gridSize, opts.buildings)) {
      continue;
    }
    const turnPen = computeHeadingPenalty(opts, parent, cur, cx, cz, dx, dz, step);
    const tentative =
      gScore[cur]! + computeAStarEdgeCost(costOpts, cur, nIdx, dx, dz, step) + turnPen;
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
  selfAvoidMask?: Uint8Array,
): [number, number][] => {
  const [sx, sz] = worldToCell(start[0], start[1], opts.gridSize, opts.size);
  const [gx, gz] = worldToCell(goal[0], goal[1], opts.gridSize, opts.size);
  const count = opts.gridSize * opts.gridSize;
  const gScore = new Float32Array(count).fill(Infinity);
  const parent = new Int32Array(count).fill(-1);
  const closed = new Uint8Array(count);
  const startIdx = sz * opts.gridSize + sx;
  const goalIdx = gz * opts.gridSize + gx;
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
    ...(opts.repulsionMask ? { repulsionMask: opts.repulsionMask } : {}),
    ...(selfAvoidMask ? { selfAvoidMask } : {}),
    ...(opts.bridges.length > 0 ? { bridges: opts.bridges } : {}),
    gridSize: opts.gridSize,
    size: opts.size,
    cellSize: opts.cellSize,
  };
  gScore[startIdx] = 0;
  const heap = new MinHeap(count * 2);
  heap.push(startIdx, Math.hypot(gx - sx, gz - sz));
  while (heap.size > 0) {
    const cur = heap.popIndex();
    if (cur === goalIdx) break;
    if (closed[cur]) continue;
    closed[cur] = 1;
    relaxAStarNeighbors(opts, costOpts, cur, [gx, gz], gScore, parent, closed, heap);
  }
  return traceParentCells(parent, startIdx, goalIdx, opts, start, goal);
};

const isLockedPoint = (
  pt: readonly [number, number, number],
  opts: RoadRouteOptions,
  first: readonly [number, number, number],
  last: readonly [number, number, number],
): boolean => {
  const [cx, cz] = worldToCell(pt[0], pt[2], opts.gridSize, opts.size);
  const idx = cz * opts.gridSize + cx;
  if (opts.buildings?.[idx] === 1) return true;
  if (opts.maxSlope > 0.3) {
    const nearEnd =
      Math.hypot(pt[0] - first[0], pt[2] - first[2]) <= 5.5 ||
      Math.hypot(pt[0] - last[0], pt[2] - last[2]) <= 5.5;
    if (nearEnd) return false;
  }
  return opts.lockedPads[idx] === 1;
};

const clampLockedSpan = (
  out: [number, number, number][],
  a: number,
  b: number,
  limit: number,
): void => {
  if (b - a <= 1) return;
  let spanLen = 0;
  for (let i = a + 1; i <= b; i += 1) {
    spanLen += Math.hypot(out[i]![0] - out[i - 1]![0], out[i]![2] - out[i - 1]![2]);
  }
  const dy = Math.abs(out[b]![1] - out[a]![1]);
  const effLimit = spanLen > 1e-3 ? Math.max(limit, (dy / spanLen) * 1.001) : limit;
  for (let pass = 0; pass < 16; pass += 1) {
    for (let i = a + 1; i < b; i += 1) {
      const prev = out[i - 1]!;
      const cur = out[i]!;
      const dPrev = Math.hypot(cur[0] - prev[0], cur[2] - prev[2]) * effLimit;
      cur[1] = Math.max(prev[1] - dPrev, Math.min(prev[1] + dPrev, cur[1]));
    }
    for (let i = b - 1; i > a; i -= 1) {
      const next = out[i + 1]!;
      const cur = out[i]!;
      const dNext = Math.hypot(cur[0] - next[0], cur[2] - next[2]) * effLimit;
      cur[1] = Math.max(next[1] - dNext, Math.min(next[1] + dNext, cur[1]));
    }
  }
};

const clampPolylineSlopes = (
  out: [number, number, number][],
  limit: number,
  locked: readonly boolean[],
): void => {
  const anchors = locked.map((v, i) => v || i === 0 || i === out.length - 1);
  let start = 0;
  while (start < out.length - 1) {
    let end = start + 1;
    while (end < out.length - 1 && !anchors[end]) end += 1;
    clampLockedSpan(out, start, end, limit);
    start = end;
  }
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
  opts: RoadRouteOptions,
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

const sampleAndClampPolyline = (
  pts: readonly (readonly [number, number])[],
  opts: RoadRouteOptions,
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
  mask: Uint8Array,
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
        mask[nz * opts.gridSize + nx] = 1;
      }
    }
  }
};

const markSelfLegCorridor = (
  mask: Uint8Array,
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
    if (opts.bridges.some((b) => Math.hypot(lx - b.x, lz - b.z) <= b.span)) continue;
    markMaskDisc(mask, lx, lz, rad, opts);
  }
};

const routeSplinePoints = (opts: RoadRouteOptions): [number, number][] => {
  const buildings = opts.buildings;
  const repulse = opts.repulsionMask;
  const selfAvoid =
    opts.waypoints.length > 2 ? new Uint8Array(opts.gridSize * opts.gridSize) : undefined;
  const splinePts: [number, number][] = [];
  for (let i = 0; i < opts.waypoints.length - 1; i += 1) {
    const raw = runAStarLeg(opts.waypoints[i]!, opts.waypoints[i + 1]!, opts, selfAvoid);
    const rawHasWater = raw.some(([rx, rz]) => {
      const [gx, gz] = worldToCell(rx, rz, opts.gridSize, opts.size);
      return isWaterCell(opts.heights, opts.waterLevel, opts.seaLevel, gz * opts.gridSize + gx);
    });
    const legBlocked = (x: number, z: number): boolean => {
      const [gx, gz] = worldToCell(x, z, opts.gridSize, opts.size);
      const idx = gz * opts.gridSize + gx;
      if (buildings?.[idx] || repulse?.[idx]) return true;
      return !rawHasWater && isWaterCell(opts.heights, opts.waterLevel, opts.seaLevel, idx);
    };
    const tunnelHit = tryPickTunnelShortcut(
      opts.waypoints[i]!,
      opts.waypoints[i + 1]!,
      raw,
      opts.caveTunnels,
      (sa, sb) => runAStarLeg(sa, sb, opts, selfAvoid),
      opts.heights,
      opts.gridSize,
      opts.size,
      opts.maxSlope,
    );
    const leg = tunnelHit
      ? [
          ...smoothLegToSpline(tunnelHit.inLeg, opts.cellSize, opts.width, legBlocked),
          ...tunnelHit.spine.map(([x, z]): [number, number] => [x, z]),
          ...smoothLegToSpline(tunnelHit.outLeg, opts.cellSize, opts.width, legBlocked),
        ]
      : smoothLegToSpline(raw, opts.cellSize, opts.width, legBlocked);
    if (selfAvoid && i < opts.waypoints.length - 2) {
      markSelfLegCorridor(selfAvoid, leg, opts.waypoints[i + 1]!, opts);
    }
    const prev = splinePts[splinePts.length - 1];
    if (prev && leg.length > 0 && Math.hypot(leg[0]![0] - prev[0], leg[0]![1] - prev[1]) <= 1e-4) {
      leg.shift();
    }
    splinePts.push(...leg);
  }
  return splinePts;
};

/** Routes a 2D spline polyline along waypoints using 16-neighbor switchback A*. */
export const routePath2d = (opts: RoadRouteOptions): [number, number][] => routeSplinePoints(opts);

const routedDecks = (
  opts: RoadRouteOptions,
  points: readonly (readonly [number, number, number])[],
): BridgeDeckFootprint[] =>
  opts.bridges.map((b) => ({
    position: [b.x, 0, b.z] as const,
    direction: bridgeAxisNear(points, b.x, b.z, b.span),
    span: b.span,
    width: b.width,
  }));

/** Samples/clamps road polyline elevations and 3-band grades terrain with switchback & flood-floor guards. */
export const gradeRoutedPolyline = (
  pts2d: readonly (readonly [number, number])[],
  opts: RoadRouteOptions,
  bridgesOverride?: readonly BridgeDeckFootprint[],
): {
  readonly points: readonly (readonly [number, number, number])[];
  readonly actualMaxSlope: number;
} => {
  const points = sampleAndClampPolyline(pts2d, opts);
  const decks = bridgesOverride ?? routedDecks(opts, points);
  const count = opts.gridSize * opts.gridSize;
  const stampCtx: RoadStampContext = {
    profile: createRoadProfile(
      resolveRoadProfileKind(opts.kind, opts.routeKind, opts.isModern, opts.surfaceIndex),
      opts.width,
      opts.cellSize,
    ),
    gradeTerrain: opts.gradeTerrain,
    surfaceIndex: opts.surfaceIndex,
    seaLevel: opts.seaLevel,
    heights: opts.heights,
    baseHeights: opts.gradeTerrain ? Float32Array.from(opts.heights) : opts.heights,
    roadMask: opts.roadMask,
    roadSurface: opts.roadSurface,
    roadDist: new Float32Array(count).fill(Infinity),
    roadSegIdx: new Int32Array(count).fill(-1),
    roadCoreY: new Float32Array(count),
    riverMask: opts.riverMask,
    waterLevel: opts.waterLevel,
    ...(opts.floodFloor ? { floodFloor: opts.floodFloor } : {}),
    lockedPads: opts.lockedPads,
    ...(opts.buildings ? { buildings: opts.buildings } : {}),
    ...(opts.caveTunnels?.length
      ? {
          tunnelSkip: (wx: number, wz: number) =>
            isInsideTunnelOverburden(opts.caveTunnels, wx, wz),
        }
      : {}),
    bridges: decks,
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
    stampRoadProfileSegment(a, b, i, stampCtx);
  }
  return { points, actualMaxSlope };
};
