import { createLazyValue } from '../../lazy';
import { MinHeap } from '../../math/minHeap';
import type { SourceSpan } from '../../project/source/contract';
import type { CardinalFacing } from '../../project/structure/contract';
import type {
  WorldRouteKind,
  WorldSourceUnit,
  WorldWaypointRef,
} from '../../project/world/contract';
import {
  bridgeStampLimit,
  WORLD_BRIDGE_MAX_STAMPS,
  WORLD_ROAD_MAX_RASTER_CELLS,
} from '../../project/world/limits';
import { failWorldBounds, failWorldLayout } from '../../project/world/parseSpec';
import { isInsideWorldSquare } from '../../project/world/validate';
import type { CivilProfiles } from './biome';
import {
  deckBounds,
  deckGrid,
  type DeckGrid,
  insertMissedBridgeWaypoints,
  prepareRoadBridgesAndBanks,
  type ResolvedBridgePlan,
  snapEvenBridgeSpan,
  straightenBridgeDeckPoints,
  toDeckFootprints,
} from './bridges';
import {
  DRY_WATER_LEVEL,
  floodFloorAt,
  type SettlementTheme,
  type WorldCaveSegment,
  type WorldCompiledBridge,
  type WorldCompiledCave,
  type WorldCompiledPlacement,
  type WorldCompiledRoad,
  type WorldCompiledSettlement,
  type WorldGatePortal,
  type WorldLake,
  type WorldRiver,
  type WorldRoadCrossing,
  type WorldZ3BlockColumn,
  type WorldZ3TileRole,
  type WorldZ3VoxelBlock,
  type WorldZ3VoxelStep,
} from './contract';
import {
  boundsOverlap,
  growPlacementBox,
  indexPlacements,
  isPointInPlacement,
  placementBounds,
  type PlacementBox,
  placementCorners,
  placementsOverlap,
  radiusBounds,
  WorldBoundsIndex,
  WorldReachTieredBins,
  WorldSpatialBins,
  type WorldXzBounds,
} from './footprint';
import {
  type ApproachConstraints,
  type BridgeDeckFootprint,
  bridgeDeckHeightAt,
  clampPolylineSlopes,
  deckCandidates,
  deckWidth,
  distance,
  findBridgeDeckAt,
  isPointOnBridgeDeck,
  resolveRoadSlopeTile,
  type RoadBridge,
  type RoadBridgeZone,
  type RoadSpline,
  roadSurfaceAt,
  Sample,
  surfaceIndexOf,
  waypointReach,
} from './roadCore';
import { gridWorldCoord, sampleGridBilinear, sampleVoxelColumnElevation } from './terrain';
import { isWaterCell, worldGridIndex } from './walkability';
import { clamp01, smoothstep } from '@ashfox/internal-contracts';

const SQRT5 = Math.sqrt(5);

const DIRS_16 = [
  [-1, 0, 1],
  [1, 0, 1],
  [0, -1, 1],
  [0, 1, 1],
  [-1, -1, Math.SQRT2],
  [1, -1, Math.SQRT2],
  [-1, 1, Math.SQRT2],
  [1, 1, Math.SQRT2],
  [-2, -1, SQRT5],
  [-2, 1, SQRT5],
  [2, -1, SQRT5],
  [2, 1, SQRT5],
  [-1, -2, SQRT5],
  [1, -2, SQRT5],
  [-1, 2, SQRT5],
  [1, 2, SQRT5],
] as const;

interface AStarCostOpts {
  readonly routeKind?: WorldRouteKind;
  readonly maxSlope: number;
  readonly softSlopeCap: number;
  readonly seaLevel: number;
  readonly heights: Float32Array;
  readonly riverMask: Float32Array;
  readonly waterLevel: Float32Array;
  readonly repelled: (index: number) => boolean;
  readonly selfAvoid: ReadonlySet<number>;
  readonly bridgeEdge: ((x: number, z: number) => boolean) | null;
  readonly gridSize: number;
  readonly size: number;
  readonly cellSize: number;
}

/** Checks that a 16-neighbor knight step does not clip through blocked building corners. */
const isKnightStepClear = (
  cx: number,
  cz: number,
  dx: number,
  dz: number,
  gridSize: number,
  blocked: (index: number) => boolean,
): boolean => {
  if (Math.abs(dx) + Math.abs(dz) !== 3) return true;
  const sx = Math.abs(dx) === 2 ? Math.sign(dx) : 0;
  const sz = Math.abs(dz) === 2 ? Math.sign(dz) : 0;
  const midA = (cz + sz) * gridSize + (cx + sx);
  const midB = (cz + Math.sign(dz)) * gridSize + (cx + Math.sign(dx));
  return !blocked(midA) && !blocked(midB);
};

const channelTangentAt = (
  riverMask: Float32Array,
  gridSize: number,
  idx: number,
): readonly [number, number] | null => {
  const x = idx % gridSize;
  const z = (idx - x) / gridSize;
  if (x <= 0 || x + 1 >= gridSize || z <= 0 || z + 1 >= gridSize) return null;
  const gx = riverMask[idx + 1]! - riverMask[idx - 1]!;
  const gz = riverMask[idx + gridSize]! - riverMask[idx - gridSize]!;
  const len = Math.hypot(gx, gz);
  if (len < 1e-4) return null;
  return [-gz / len, gx / len];
};

const channelCrossingMultiplier = (
  opts: AStarCostOpts,
  cur: number,
  next: number,
  dx: number,
  dz: number,
  step: number,
): number => {
  if (opts.riverMask[cur]! < 0.08 && opts.riverMask[next]! < 0.08) return 1;
  const tang =
    channelTangentAt(opts.riverMask, opts.gridSize, next) ??
    channelTangentAt(opts.riverMask, opts.gridSize, cur);
  if (!tang) return 1;
  const cosPar = Math.abs((dx * tang[0] + dz * tang[1]) / step);
  if (cosPar > 0.35) return 2.2 + cosPar * 8.0;
  if (cosPar <= 0.25) return 0.65;
  return 1;
};

const computeSlopeMultiplier = (slope: number, softCap: number, maxSlope: number): number => {
  if (slope > 0.65) return 450 + (slope - 0.65) * 900;
  if (slope > maxSlope) return 14 + (slope - maxSlope) * 160;
  if (slope > softCap) {
    const u = (slope - softCap) / Math.max(0.02, maxSlope - softCap);
    return 1 + u * u * 12;
  }
  return 1 + (slope / Math.max(0.05, softCap)) * 1.2;
};

const isOnAnyBridge = (opts: AStarCostOpts, next: number): boolean => {
  if (!opts.bridgeEdge) return false;
  const nx = next % opts.gridSize;
  const nz = (next - nx) / opts.gridSize;
  const wx = gridWorldCoord(nx, opts.gridSize, opts.size);
  const wz = gridWorldCoord(nz, opts.gridSize, opts.size);
  return opts.bridgeEdge(wx, wz);
};

const edgeWaterPenalty = (opts: AStarCostOpts, next: number): number => {
  if (opts.riverMask[next]! > 0.2) return 28;
  return isWaterCell(opts.heights, opts.waterLevel, opts.seaLevel, next) ? 4000 : 1;
};

/** Evaluates 16-neighbor anisotropic edge cost with nonlinear slope barrier, POI repulsion, and orthogonal crossing bias. */
const computeAStarEdgeCost = (
  opts: AStarCostOpts,
  cur: number,
  next: number,
  dx: number,
  dz: number,
  step: number,
): number => {
  const distM = step * opts.cellSize;
  if (opts.routeKind === 'ferry') {
    return distM * (opts.heights[next]! > opts.seaLevel + 2.5 ? 12 : 1);
  }
  const onBridge = isOnAnyBridge(opts, next);
  const slope = Math.abs(opts.heights[next]! - opts.heights[cur]!) / distM;
  const slopePen = onBridge ? 1 : computeSlopeMultiplier(slope, opts.softSlopeCap, opts.maxSlope);
  const waterPen = onBridge ? 1 : edgeWaterPenalty(opts, next);
  const crossMul = onBridge ? 1 : channelCrossingMultiplier(opts, cur, next, dx, dz, step);
  const repulse = opts.repelled(next) ? 45 : 0;
  const selfPen = !onBridge && opts.selfAvoid.has(next) ? 250 : 0;
  return distM * slopePen * waterPen * crossMul + repulse + selfPen;
};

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

type Point2D = readonly [number, number];

// Only the first and last steps can differ from the centre-to-centre grid stencil.
const endpointGuard = (
  opts: RoadRouteOptions,
  start: Point2D,
  goal: Point2D,
  startIdx: number,
  goalIdx: number,
) => {
  const center = (idx: number): Point2D => [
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

const buildInitialPolyPoint = (
  x: number,
  z: number,
  opts: SampleOptions,
  inlandFloors: number[],
): { readonly pt: [number, number, number]; readonly isTunnel: boolean } => {
  const tunY = sampleTunnelElevAt(opts.caveTunnels, x, z);
  if (tunY !== null) {
    inlandFloors.push(DRY_WATER_LEVEL);
    return { pt: [x, tunY, z], isTunnel: true };
  }
  const [cx, cz] = worldToCell(x, z, opts.gridSize, opts.size);
  const idx = cz * opts.gridSize + cx;
  const rawY = sampleGridBilinear(opts.heights, opts.gridSize, opts.size, x, z);
  const datum = opts.floodFloor?.[idx] ?? DRY_WATER_LEVEL;
  const wlDatum = opts.waterLevel[idx]! > -1e5 ? opts.waterLevel[idx]! + 1.0 : -1e6;
  const isWet =
    opts.heights[idx]! <= opts.seaLevel || opts.waterLevel[idx]! > opts.heights[idx]! + 0.05;
  const dryFloor = Math.max(datum, wlDatum, opts.seaLevel + 1.0);
  inlandFloors.push(isWet ? DRY_WATER_LEVEL : datum);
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
  opts: SampleOptions,
  fixedPads = opts.lockedPads,
) => {
  const inlandFloors: number[] = [];
  const init = pts.map(([x, z]) => buildInitialPolyPoint(x, z, opts, inlandFloors));
  const out = init.map((r) => r.pt);
  const [first, last] = [out[0]!, out[out.length - 1]!];
  const locked = init.map((r) => r.isTunnel || isLockedPoint(r.pt, opts, first, last));
  const limit = Math.min(opts.maxSlope * 0.68, Math.max(0.05, opts.maxSlope - 0.06));
  clampPolylineSlopes(out, limit, locked);
  smoothUnlockedHeights(out, locked);
  clampPolylineSlopes(out, limit, locked, opts.maxSlope > 0.3 ? inlandFloors : []);
  const fixed = { ...opts, lockedPads: fixedPads };
  const protectedPoints = init.map(
    (r, i) => r.isTunnel || (locked[i]! && isLockedPoint(r.pt, fixed, first, last)),
  );
  return { points: out, constraints: { locked: protectedPoints, floors: inlandFloors } };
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
const createRoadRouter = (gridSize: number) => {
  const scratch = new SearchScratch(gridSize * gridSize);
  return (opts: RoadRouteOptions) => {
    if (opts.gridSize !== gridSize) throw new RangeError('Road router grid size mismatch');
    return routeSplinePoints(opts, scratch);
  };
};
const bounds = ([x, z]: Pt2, r: number) => ({ minX: x - r, maxX: x + r, minZ: z - r, maxZ: z + r });

const waypointLocks = (
  samples: WorldSpatialBins<Sample>,
  last: number,
  waypoints: readonly Pt2[],
) => {
  const locks = new Set<number>();
  for (let w = 1; w < waypoints.length - 1; w++) {
    const target = waypoints[w]!;
    let best = waypointReach;
    let match = -1;
    for (const { point, index } of samples.queryRadius(target[0], target[1], waypointReach)) {
      if (index === 0 || index === last) continue;
      const d = distance(point, target);
      // Later samples win exact ties in the ordered route.
      if (d <= best) {
        best = d;
        match = index;
      }
    }
    if (match > 0) locks.add(match);
  }
  return (_: Pt2, i: number) => locks.has(i);
};

const nearWaypoint = (waypoints: readonly Pt2[]) => {
  const bins = new WorldSpatialBins<Pt2>(waypointReach);
  for (const p of waypoints) bins.addPoint(p[0], p[1], p);
  return (p: Pt2) =>
    bins.findFirst(bounds(p, waypointReach), (w) => distance(p, w) <= waypointReach) !== undefined;
};

interface RouteIndex {
  readonly anchored: (p: Pt2, i: number) => boolean;
  readonly accept: (out: readonly Pt2[]) => void;
  readonly excluding: (start: number, end: number, tail?: number) => RouteBlocked;
}

const indexRoute = (pts: readonly Pt2[], opts: SwitchbackOpts): RouteIndex => {
  const gentle = opts.maxSlope < 0.3;
  const radius = opts.roadWidth * 1.4 + 2;
  const samples = new WorldSpatialBins<Sample>(Math.max(waypointReach, radius));
  pts.forEach((point, index) => samples.addPoint(point[0], point[1], { point, index }));
  const anchored = gentle
    ? waypointLocks(samples, pts.length - 1, opts.waypoints)
    : nearWaypoint(opts.waypoints);
  const prefix = new WorldSpatialBins<Pt2>(radius);
  let accepted = 0;
  const accept = (out: readonly Pt2[]) => {
    if (!gentle) return;
    while (accepted < out.length - 6) {
      const p = out[accepted++]!;
      prefix.addPoint(p[0], p[1], p);
    }
  };
  // Gentle routes protect the accepted prefix. Other routes retain the original geometry.
  const excluding = (start: number, end: number, tail = Infinity): RouteBlocked => {
    const before = gentle ? 0 : start - 20;
    const after = end + (gentle ? 6 : 20);
    const included = (index: number) =>
      index < before || index >= after || (index >= tail && index <= end);
    return (p, a, b) => {
      const nearby = bounds(p, radius);
      const collides = (o: Pt2) =>
        distance(o, p) < radius && distance(o, a) > radius + 4 && distance(o, b) > radius + 4;
      return (
        (gentle && prefix.findFirst(nearby, collides) !== undefined) ||
        samples.findFirst(nearby, ({ point, index }) => included(index) && collides(point)) !==
          undefined
      );
    };
  };
  return { anchored, accept, excluding };
};

const roadSlabReach = (width: number) => width * 0.5 + 1.4;

const slabBounds = (
  a: readonly [number, number, number],
  b: readonly [number, number, number],
  reach: number,
  size: number,
) => {
  const half = size * 0.5;
  const loBound = Math.ceil(-half) + 1;
  const hiBound = Math.floor(half) - 2;
  const minX = Math.max(loBound, Math.floor(Math.min(a[0], b[0]) - reach));
  const maxX = Math.min(hiBound, Math.ceil(Math.max(a[0], b[0]) + reach));
  const minZ = Math.max(loBound, Math.floor(Math.min(a[2], b[2]) - reach));
  const maxZ = Math.min(hiBound, Math.ceil(Math.max(a[2], b[2]) + reach));
  return { minX, maxX, minZ, maxZ };
};

interface RoadPath {
  readonly item: WorldSourceUnit['roads'][number] | WorldSourceUnit['routes'][number];
  readonly theme: SettlementTheme | undefined;
}

const roadTraits = ({ item, theme }: RoadPath) => ({
  kind: 'kind' in item ? ('route' as const) : ('road' as const),
  routeKind: 'kind' in item ? item.kind : undefined,
  grade: !('kind' in item && item.kind === 'ferry'),
  isModern: theme?.features.paved_approaches,
  surfaceIndex: surfaceIndexOf(item.surface),
});

type Point = readonly [number, number, number];

const area = (b: WorldXzBounds) =>
  Math.max(0, b.maxX - b.minX + 1) * Math.max(0, b.maxZ - b.minZ + 1);

const roadProfile = (path: RoadPath, cellSize: number): ReturnType<typeof createRoadProfile> => {
  const { kind, routeKind, isModern, surfaceIndex } = roadTraits(path);
  return createRoadProfile(
    resolveRoadProfileKind(kind, routeKind, isModern, surfaceIndex),
    path.item.width,
    cellSize,
  );
};

interface Grid {
  readonly size: number;
  readonly cellSize: number;
  readonly gridSize: number;
}

const segmentCost = (a: Point, b: Point, grid: Parameters<typeof gradeBounds>[2], reach: number) =>
  area(gradeBounds(a, b, grid)) + area(slabBounds(a, b, reach, grid.size));

const stepPoint = ([x, z]: Xz, [bx, bz]: Xz, t: number): Point =>
  t === 1 ? [bx, 0, bz] : [x + (bx - x) * t, 0, z + (bz - z) * t];

type RoadStage = 'waypoints' | 'resolved';

const visitRoadCosts = (
  grid: Grid,
  path: RoadPath,
  points: readonly Xz[],
  stage: RoadStage,
  charge: (cost: number) => void,
) => {
  const stamp = { ...grid, profile: roadProfile(path, grid.cellSize) };
  const reach = roadSlabReach(path.item.width);
  for (let i = 1; i < points.length; i++) {
    const [x, z] = points[i - 1]!;
    const [bx, bz] = points[i]!;
    const count =
      stage === 'waypoints' ? roadSegmentCount(Math.hypot(bx - x, bz - z), grid.cellSize) : 1;
    let a: Point = [x, 0, z];
    for (let step = 1; step <= count; step++) {
      const b = stepPoint(points[i - 1]!, points[i]!, step / count);
      charge(segmentCost(a, b, stamp, reach));
      a = b;
    }
  }
};

/** Estimate straight legs at spline spacing before A*. Each resolved pass independently
 * charges the actual clipped rectangles, including visits to previously covered cells. */
const createRoadBudget = (grid: Grid, file: string) => {
  let remaining = WORLD_ROAD_MAX_RASTER_CELLS;
  const estimates = new Map<RoadPath['item'], number>();
  const charge = (path: RoadPath, cost: number) => {
    remaining -= cost;
    if (remaining < 0)
      failWorldLayout(
        file,
        path.item.span,
        `at most ${WORLD_ROAD_MAX_RASTER_CELLS} cumulative road raster cells per world`,
        path.item.name,
      );
  };
  return (path: RoadPath, points: readonly Xz[], stage: RoadStage) => {
    if (!roadTraits(path).grade) return;
    // An adjusted path replaces its reservation. Resolved visits are always additive.
    if (stage === 'waypoints') remaining += estimates.get(path.item) ?? 0;
    const before = remaining;
    visitRoadCosts(grid, path, points, stage, (cost) => charge(path, cost));
    if (stage === 'waypoints') estimates.set(path.item, before - remaining);
  };
};

type RoadProfileKind = 'road' | 'trail' | 'modern';

interface RoadProfile {
  readonly kind: RoadProfileKind;
  readonly coreHalfWidth: number;
  readonly curbWidth: number;
  readonly vergeWidth: number;
  readonly embankmentWidth: number;
  readonly crownHeight: number;
  readonly curbSurfaceIndex: number;
  readonly vergeSurfaceIndex: number;
}

interface RoadStampContext {
  readonly profile: RoadProfile;
  readonly gradeTerrain: boolean;
  readonly surfaceIndex: number;
  readonly seaLevel: number;
  readonly heights: Float32Array;
  readonly baseHeights: Float32Array;
  readonly roadMask: Float32Array;
  readonly roadSurface: Uint8Array;
  readonly roadDist: Float32Array;
  readonly roadSegIdx: Int32Array;
  readonly roadCoreY: Float32Array;
  readonly riverMask: Float32Array;
  readonly waterLevel: Float32Array;
  readonly floodFloor?: Float32Array;
  readonly lockedPads: Uint8Array;
  readonly blocked: (index: number) => boolean;
  readonly generation: number;
  readonly tags: Uint32Array;
  readonly tunnelSkip?: (wx: number, wz: number) => boolean;
  readonly decksAt: ReturnType<typeof indexGradeDecks>;
  readonly gridSize: number;
  readonly size: number;
  readonly cellSize: number;
}

/** Maps authored road/route declarations to paved `road`, `modern`, or soft `trail` profile strategy. */
const resolveRoadProfileKind = (
  kind: 'road' | 'route',
  routeKind?: WorldRouteKind,
  isModern?: boolean,
  surfaceIndex?: number,
): RoadProfileKind => {
  const profile =
    surfaceIndex === undefined ? undefined : roadSurfaceAt(surfaceIndex).slope.profile;
  if ((isModern && kind === 'road') || profile === 'modern') return 'modern';
  if (profile === 'trail') return 'trail';
  return kind === 'road' || routeKind === 'trade' || routeKind === 'caravan' ? 'road' : 'trail';
};

/** Constructs an immutable `RoadProfile` value object for 3-band cross-section grading (0m cross-fall). */
const createRoadProfile = (kind: RoadProfileKind, width: number, cellSize: number): RoadProfile => {
  const coreHalfWidth = Math.max(0.5, width * 0.5);
  if (kind === 'modern') {
    const curbWidth = Math.max(1.4, cellSize * 1.15);
    return {
      kind,
      coreHalfWidth,
      curbWidth,
      vergeWidth: Math.max(curbWidth, width * 0.3),
      embankmentWidth: Math.max(cellSize * 1.4, width * 0.55),
      crownHeight: 0,
      curbSurfaceIndex: surfaceIndexOf('concrete'),
      vergeSurfaceIndex: surfaceIndexOf('concrete'),
    };
  }
  if (kind === 'road') {
    const curbWidth = Math.max(cellSize * 1.08, Math.min(1.3, width * 0.22));
    return {
      kind,
      coreHalfWidth,
      curbWidth,
      vergeWidth: Math.max(curbWidth, width * 0.28),
      embankmentWidth: Math.max(cellSize * 1.4, width * 0.55),
      crownHeight: 0,
      curbSurfaceIndex: surfaceIndexOf('stone'),
      vergeSurfaceIndex: surfaceIndexOf('gravel'),
    };
  }
  return {
    kind,
    coreHalfWidth,
    curbWidth: 0,
    vergeWidth: Math.max(cellSize * 1.05, width * 0.28),
    embankmentWidth: Math.max(cellSize * 1.1, width * 0.38),
    crownHeight: 0,
    curbSurfaceIndex: surfaceIndexOf('dirt'),
    vergeSurfaceIndex: surfaceIndexOf('dirt'),
  };
};

interface BandSample {
  readonly mask: number;
  readonly surface: number;
  readonly heightWeight: number;
  readonly targetY: number;
}

const evaluateBandSample = (
  dist: number,
  py: number,
  profile: RoadProfile,
  coreSurface: number,
  diagPad: number,
): BandSample | null => {
  const coreW = profile.coreHalfWidth + diagPad;
  if (dist <= coreW) {
    return { mask: 1, surface: coreSurface, heightWeight: 1, targetY: py };
  }
  const curbEnd = coreW + profile.curbWidth + (profile.curbWidth > 0 ? diagPad : 0);
  if (profile.curbWidth > 0 && dist <= curbEnd) {
    const t = clamp01((dist - coreW) / Math.max(1e-4, curbEnd - coreW));
    return {
      mask: 0.8 - t * 0.12,
      surface: profile.curbSurfaceIndex,
      heightWeight: 1 - smoothstep(0, 1, t) * 0.28,
      targetY: py,
    };
  }
  const vergeEnd = coreW + Math.max(profile.curbWidth, profile.vergeWidth) + diagPad;
  if (profile.curbWidth === 0 && dist <= vergeEnd) {
    const t = clamp01((dist - coreW) / Math.max(1e-4, vergeEnd - coreW));
    return {
      mask: 0.56 - t * 0.18,
      surface: coreSurface,
      heightWeight: 1 - smoothstep(0, 1, t) * 0.38,
      targetY: py,
    };
  }
  const embStart = profile.curbWidth > 0 ? curbEnd : vergeEnd;
  const totalW = vergeEnd + profile.embankmentWidth;
  if (dist > totalW) return null;
  const t = clamp01((dist - embStart) / Math.max(1e-4, totalW - embStart));
  return {
    mask: 0.28 * (1 - t),
    surface: profile.vergeSurfaceIndex,
    heightWeight: 0.62 * (1 - smoothstep(0, 1, t)),
    targetY: py,
  };
};

const ABUTMENT_RADIUS = 9.5;

const indexGradeDecks = (decks: readonly BridgeDeckFootprint[]) =>
  deckCandidates(decks, ABUTMENT_RADIUS);

const isNearBridgeAbutment = (ctx: RoadStampContext, wx: number, wz: number): boolean =>
  ctx.decksAt(wx, wz).some(({ value: b }) => {
    const hs = b.span * 0.5;
    for (const s of [-1, 1]) {
      const ex = b.position[0] + b.direction[0] * hs * s;
      const ez = b.position[2] + b.direction[1] * hs * s;
      if (Math.hypot(wx - ex, wz - ez) <= ABUTMENT_RADIUS) return true;
    }
    return false;
  });

const isSubmergedRiverOrWater = (
  ctx: RoadStampContext,
  nIdx: number,
  wx: number,
  wz: number,
): boolean => {
  const h = ctx.heights[nIdx]!;
  if (ctx.riverMask[nIdx]! > 0.25) return true;
  if (ctx.riverMask[nIdx]! >= 0.15 || ctx.waterLevel[nIdx]! > ctx.seaLevel + 0.9) {
    return ctx.waterLevel[nIdx]! > h + 0.05 || h <= ctx.seaLevel || ctx.riverMask[nIdx]! >= 0.2;
  }
  if (h > ctx.seaLevel && ctx.waterLevel[nIdx]! <= h + 0.05) return false;
  return h < ctx.seaLevel - 4.0 || !isNearBridgeAbutment(ctx, wx, wz);
};

const isSwitchbackSpilloverBlocked = (
  ctx: RoadStampContext,
  nIdx: number,
  segIdx: number,
  dist: number,
  targetY: number,
): boolean => {
  const prevSeg = ctx.roadSegIdx[nIdx]!;
  if (prevSeg < 0 || Math.abs(segIdx - prevSeg) < 10) return false;
  const prevY = ctx.roadCoreY[nIdx]!;
  return Math.abs(prevY - targetY) >= 2.0 && dist > ctx.profile.coreHalfWidth + 0.4;
};

const stampBandCell = (
  nIdx: number,
  wx: number,
  wz: number,
  dist: number,
  py: number,
  segIdx: number,
  diagPad: number,
  ctx: RoadStampContext,
): void => {
  if (ctx.blocked(nIdx)) return;
  if (!ctx.gradeTerrain || ctx.tunnelSkip?.(wx, wz) || isSubmergedRiverOrWater(ctx, nIdx, wx, wz)) {
    return;
  }
  const sample = evaluateBandSample(dist, py, ctx.profile, ctx.surfaceIndex, diagPad);
  if (!sample) return;
  // First touch sees the terrain left by previous roads, before any write by this road.
  if (ctx.tags[nIdx] !== ctx.generation) {
    ctx.tags[nIdx] = ctx.generation;
    ctx.baseHeights[nIdx] = ctx.heights[nIdx]!;
    ctx.roadDist[nIdx] = Infinity;
    ctx.roadSegIdx[nIdx] = -1;
  }
  const inBridge = ctx.decksAt(wx, wz).some(({ value: b }) => isPointOnBridgeDeck(b, wx, wz));
  const ownedByCurrent = ctx.roadDist[nIdx]! < 1e8;
  const blockedPad = Boolean(
    ctx.lockedPads[nIdx] && !ownedByCurrent && ctx.roadMask[nIdx]! >= 0.85,
  );
  const lockedSlopeConflict = blockedPad && Math.abs(ctx.heights[nIdx]! - sample.targetY) > 0.6;
  if (!inBridge && !lockedSlopeConflict && sample.mask >= ctx.roadMask[nIdx]!) {
    ctx.roadMask[nIdx] = sample.mask;
    ctx.roadSurface[nIdx] = sample.surface;
  }
  if (blockedPad || dist >= ctx.roadDist[nIdx]!) return;
  if (isSwitchbackSpilloverBlocked(ctx, nIdx, segIdx, dist, sample.targetY)) return;
  const flood = ctx.floodFloor?.[nIdx] ?? -1e6;
  const localWl = ctx.waterLevel[nIdx]! > -1e5 ? ctx.waterLevel[nIdx]! + 1.0 : -1e6;
  const dryDatum = Math.max(flood, localWl, ctx.seaLevel + 1.0);
  const rawGraded =
    ctx.baseHeights[nIdx]! * (1 - sample.heightWeight) + sample.targetY * sample.heightWeight;
  ctx.heights[nIdx] = Math.max(rawGraded, dryDatum);
  ctx.roadDist[nIdx] = dist;
  ctx.roadSegIdx[nIdx] = segIdx;
  ctx.roadCoreY[nIdx] = py;
};

const segmentDiagonalPad = (vx: number, vz: number, cellSize: number): number => {
  const len = Math.hypot(vx, vz);
  if (len <= 1e-4) return 0;
  return 0.22 * ((Math.abs(vx) + Math.abs(vz)) / len - 1) * cellSize;
};

type ReadonlyRoadPoint = readonly [number, number, number];

const gradeBounds = (
  a: ReadonlyRoadPoint,
  b: ReadonlyRoadPoint,
  ctx: Pick<RoadStampContext, 'profile' | 'size' | 'cellSize' | 'gridSize'>,
) => {
  const [vx, vz] = [b[0] - a[0], b[2] - a[2]];
  const diagPad = segmentDiagonalPad(vx, vz, ctx.cellSize);
  const totalW =
    ctx.profile.coreHalfWidth +
    Math.max(ctx.profile.curbWidth, ctx.profile.vergeWidth) +
    ctx.profile.embankmentWidth +
    diagPad;
  const half = ctx.size * 0.5;
  const maxG = ctx.gridSize - 1;
  const minX = Math.max(0, Math.floor((Math.min(a[0], b[0]) - totalW + half) / ctx.cellSize));
  const maxX = Math.min(maxG, Math.ceil((Math.max(a[0], b[0]) + totalW + half) / ctx.cellSize));
  const minZ = Math.max(0, Math.floor((Math.min(a[2], b[2]) - totalW + half) / ctx.cellSize));
  const maxZ = Math.min(maxG, Math.ceil((Math.max(a[2], b[2]) + totalW + half) / ctx.cellSize));
  return { minX, maxX, minZ, maxZ, totalW, diagPad };
};

/** Stamps exact linear cross-section road/trail grading (core + continuous curb/shoulder + embankment). */
const stampRoadProfileSegment = (
  a: readonly [number, number, number],
  b: readonly [number, number, number],
  segIdx: number,
  ctx: RoadStampContext,
): void => {
  const [vx, vz] = [b[0] - a[0], b[2] - a[2]];
  const len2 = vx * vx + vz * vz;
  const { minX, maxX, minZ, maxZ, totalW, diagPad } = gradeBounds(a, b, ctx);
  for (let nz = minZ; nz <= maxZ; nz += 1) {
    const wz = gridWorldCoord(nz, ctx.gridSize, ctx.size);
    const rowBase = nz * ctx.gridSize;
    for (let nx = minX; nx <= maxX; nx += 1) {
      const wx = gridWorldCoord(nx, ctx.gridSize, ctx.size);
      const t = len2 > 1e-8 ? clamp01(((wx - a[0]) * vx + (wz - a[2]) * vz) / len2) : 0;
      const dist = Math.hypot(wx - (a[0] + vx * t), wz - (a[2] + vz * t));
      if (dist > totalW) continue;
      stampBandCell(rowBase + nx, wx, wz, dist, a[1] + (b[1] - a[1]) * t, segIdx, diagPad, ctx);
    }
  }
};

interface RoadWater {
  readonly riverMask: Float32Array;
  readonly waterLevel: Float32Array;
  readonly lakes?: readonly WorldLake[];
  readonly floodFloor?: Float32Array;
}

interface RoutedEntry extends RoadPath {
  readonly waypoints: readonly Xz[];
  readonly pts2d: readonly Xz[];
  readonly blocked: (index: number) => boolean;
  readonly repelled: (index: number) => boolean;
}

interface RoadCompileCtx {
  readonly source: WorldSourceUnit;
  readonly profiles: import('./biome').CivilProfiles;
  readonly bridges: ReturnType<typeof indexRoadBridges>;
  readonly regions: ReadonlyMap<string, Xz>;
  readonly settlements: ReadonlyMap<string, WorldCompiledSettlement>;
  readonly buildings: Uint8Array;
  readonly tightBuildings: Uint8Array;
  readonly heights: Float32Array;
  readonly roadMask: Float32Array;
  readonly roadSurface: Uint8Array;
  readonly water: RoadWater;
  readonly lockedPads: Uint8Array;
  readonly gridSize: number;
  readonly cellSize: number;
  readonly file: string;
  readonly caveTunnels: readonly TunnelShortcutEdge[];
}

const buildRouteOpts = (
  ctx: RoadCompileCtx,
  path: RoadPath,
  waypoints: readonly Xz[],
  bridgeCount: number,
  blocked: (index: number) => boolean,
  repelled: (index: number) => boolean,
) => {
  const { item } = path;
  const { kind, routeKind, isModern, surfaceIndex, grade } = roadTraits(path);
  return {
    name: item.name,
    kind,
    ...(routeKind ? { routeKind } : {}),
    isModern,
    waypoints,
    width: item.width,
    maxSlope: bridgeCount > 0 ? item.maxSlope * 0.94 : item.maxSlope,
    surface: item.surface,
    surfaceIndex,
    gradeTerrain: grade,
    heights: ctx.heights,
    roadMask: ctx.roadMask,
    roadSurface: ctx.roadSurface,
    riverMask: ctx.water.riverMask,
    waterLevel: ctx.water.waterLevel,
    ...(ctx.water.floodFloor ? { floodFloor: ctx.water.floodFloor } : {}),
    lockedPads: ctx.lockedPads,
    blocked,
    repelled,
    ...(ctx.caveTunnels.length > 0 ? { caveTunnels: ctx.caveTunnels } : {}),
    seaLevel: ctx.source.terrain.seaLevel,
    gridSize: ctx.gridSize,
    size: ctx.source.terrain.size,
    cellSize: ctx.cellSize,
  };
};

const buildBridgeWaterEnv = (ctx: RoadCompileCtx) => ({
  chunkSize: ctx.source.terrain.chunkSize,
  heights: ctx.heights,
  waterLevel: ctx.water.waterLevel,
  riverMask: ctx.water.riverMask,
  ...(ctx.water.floodFloor ? { floodFloor: ctx.water.floodFloor } : {}),
  lockedPads: ctx.lockedPads,
  lakes: ctx.water.lakes ?? [],
  seaLevel: ctx.source.terrain.seaLevel,
  gridSize: ctx.gridSize,
  size: ctx.source.terrain.size,
  cellSize: ctx.cellSize,
  ...(ctx.caveTunnels.length > 0
    ? {
        isUnderTunnel: (wx: number, wz: number) =>
          isInsideTunnelOverburden(ctx.caveTunnels, wx, wz),
      }
    : {}),
});

const buildSwitchbackOpts = (ctx: RoadCompileCtx, entry: RoutedEntry) => ({
  waypoints: entry.waypoints,
  maxSlope: entry.item.maxSlope,
  roadWidth: entry.item.width,
  seaLevel: ctx.source.terrain.seaLevel,
  heights: ctx.heights,
  riverMask: ctx.water.riverMask,
  waterLevel: ctx.water.waterLevel,
  ...(ctx.water.floodFloor ? { floodFloor: ctx.water.floodFloor } : {}),
  lockedPads: ctx.lockedPads,
  roadMask: ctx.roadMask,
  blocked: entry.blocked,
  repelled: entry.repelled,
  nearOtherDeck: (x: number, z: number) => ctx.bridges.detour(entry.item.name, x, z),
  zones: ctx.source.zones.map((z) => z.bounds),
  gridSize: ctx.gridSize,
  size: ctx.source.terrain.size,
  cellSize: ctx.cellSize,
});

const alignEntryBridgesAndSwitchbacks = (
  ctx: RoadCompileCtx,
  entry: RoutedEntry,
  allBridges: ResolvedBridgePlan[],
) => {
  const { item, theme, pts2d } = entry;
  const { grade } = roadTraits(entry);
  const waterEnv = buildBridgeWaterEnv(ctx);
  const select = ctx.profiles.forRoad(theme);
  const owned = ctx.bridges.owned(item.name);
  const plans = prepareRoadBridgesAndBanks(
    owned,
    item.name,
    item.width,
    grade,
    pts2d,
    waterEnv,
    select,
  );
  ctx.bridges.reserveAligned(item, ctx.file, plans);
  const guard = {
    buildings: ctx.tightBuildings,
    gridSize: ctx.gridSize,
    size: ctx.source.terrain.size,
    cellSize: ctx.cellSize,
  };
  const straightened = straightenBridgeDeckPoints(pts2d, plans, guard);
  const alignedPts2d = !grade
    ? straightened
    : ensureGentleSpans(straightened, plans, buildSwitchbackOpts(ctx, entry));
  const finalPlans = !grade
    ? plans
    : prepareRoadBridgesAndBanks(
        owned,
        item.name,
        item.width,
        grade,
        alignedPts2d,
        waterEnv,
        select,
      );
  if (grade) ctx.bridges.reserveAligned(item, ctx.file, finalPlans);
  const deckReady =
    finalPlans.length > 0
      ? straightenBridgeDeckPoints(alignedPts2d, finalPlans, guard)
      : alignedPts2d;
  allBridges.push(...finalPlans);
  return { plans: finalPlans, alignedPts2d: deckReady };
};

const createRoadGradeScratch = (sampleCount: number, ctx: RoadCompileCtx) => ({
  charge: createRoadBudget(
    { size: ctx.source.terrain.size, gridSize: ctx.gridSize, cellSize: ctx.cellSize },
    ctx.file,
  ),
  generation: 0,
  tags: new Uint32Array(sampleCount),
  baseHeights: new Float32Array(sampleCount),
  roadDist: new Float32Array(sampleCount),
  roadSegIdx: new Int32Array(sampleCount),
  roadCoreY: new Float32Array(sampleCount),
});

type RoadGradeScratch = ReturnType<typeof createRoadGradeScratch>;

const buildRoadStampContext = (
  entry: RoutedEntry,
  opts: ReturnType<typeof buildRouteOpts>,
  decks: readonly BridgeDeckFootprint[],
  scratch: RoadGradeScratch,
): RoadStampContext => {
  if (scratch.generation === 0xffffffff) {
    scratch.tags.fill(0);
    scratch.generation = 0;
  }
  scratch.generation++;
  return {
    ...scratch,
    profile: roadProfile(entry, opts.cellSize),
    gradeTerrain: opts.gradeTerrain,
    surfaceIndex: opts.surfaceIndex,
    seaLevel: opts.seaLevel,
    heights: opts.heights,
    roadMask: opts.roadMask,
    roadSurface: opts.roadSurface,
    riverMask: opts.riverMask,
    waterLevel: opts.waterLevel,
    ...(opts.floodFloor ? { floodFloor: opts.floodFloor } : {}),
    lockedPads: opts.lockedPads,
    blocked: opts.blocked,
    ...(opts.caveTunnels?.length
      ? {
          tunnelSkip: (wx: number, wz: number) =>
            isInsideTunnelOverburden(opts.caveTunnels, wx, wz),
        }
      : {}),
    decksAt: indexGradeDecks(decks),
    gridSize: opts.gridSize,
    size: opts.size,
    cellSize: opts.cellSize,
  };
};

/** Samples/clamps road polyline elevations and 3-band grades terrain with switchback & flood-floor guards. */
const gradeRoutedPolyline = (
  entry: RoutedEntry,
  pts2d: readonly (readonly [number, number])[],
  opts: ReturnType<typeof buildRouteOpts>,
  decks: readonly BridgeDeckFootprint[],
  scratch: RoadGradeScratch | undefined,
  fixedPads: Uint8Array,
) => {
  scratch?.charge(entry, pts2d, 'resolved');
  const { points, constraints } = sampleAndClampPolyline(pts2d, opts, fixedPads);
  const stampCtx = scratch ? buildRoadStampContext(entry, opts, decks, scratch) : undefined;
  let actualMaxSlope = 0;
  for (let i = 1; i < points.length; i += 1) {
    const a = points[i - 1]!;
    const b = points[i]!;
    const ds = Math.hypot(b[0] - a[0], b[2] - a[2]);
    if (ds > 1e-4) actualMaxSlope = Math.max(actualMaxSlope, Math.abs(b[1] - a[1]) / ds);
    if (stampCtx) stampRoadProfileSegment(a, b, i, stampCtx);
  }
  return { points, actualMaxSlope, constraints };
};

// The road compile context is local to one network and does not outlive grading.
const gradeScratchByCompile = new WeakMap<RoadCompileCtx, RoadGradeScratch>();

const getRoadGradeScratch = (ctx: RoadCompileCtx) => {
  const existing = gradeScratchByCompile.get(ctx);
  if (existing) return existing;
  const scratch = createRoadGradeScratch(ctx.heights.length, ctx);
  gradeScratchByCompile.set(ctx, scratch);
  return scratch;
};

/** Grades a routed road or trail entry along its bridge-aligned and switchback-adjusted path. */
const gradeSingleRoutedEntry = (
  ctx: RoadCompileCtx,
  entry: RoutedEntry,
  allBridges: ResolvedBridgePlan[],
  approaches: Map<string, ApproachConstraints>,
  fixedPads = ctx.lockedPads,
): WorldCompiledRoad => {
  const { item, waypoints } = entry;
  const { kind, routeKind } = roadTraits(entry);
  const { plans, alignedPts2d } = alignEntryBridgesAndSwitchbacks(ctx, entry, allBridges);
  const opts = buildRouteOpts(ctx, entry, waypoints, plans.length, entry.blocked, entry.repelled);
  const graded = gradeRoutedPolyline(
    entry,
    alignedPts2d,
    opts,
    toDeckFootprints(plans),
    opts.gradeTerrain ? getRoadGradeScratch(ctx) : undefined,
    fixedPads,
  );
  if (plans.length) approaches.set(item.name, graded.constraints);
  return {
    name: item.name,
    kind,
    ...(routeKind ? { routeKind } : {}),
    surface: item.surface,
    width: item.width,
    maxSlopeLimit: item.maxSlope,
    actualMaxSlope: graded.actualMaxSlope,
    points: graded.points,
  };
};

type RoadItem = RoadPath['item'];

// Index waypoint centres, never the cells in their disks. Clear terrain needs no overrides.
const routeBlocker = (ctx: RoadCompileCtx, item: RoadItem, waypoints: readonly Xz[]) => {
  const { gridSize, cellSize, buildings, bridges } = ctx;
  const half = ctx.source.terrain.size * 0.5;
  const radius = Math.max(1.5, item.width * 0.4);
  const cells = Math.ceil(radius / cellSize);
  const cell = (v: number) =>
    Math.max(0, Math.min(gridSize - 1, Math.round((v + half) / cellSize)));
  const exemptions = new WorldSpatialBins<Xz>(cells);
  for (const [x, z] of waypoints) {
    const cx = cell(x),
      cz = cell(z);
    exemptions.add(radiusBounds(cx, cz, cells), [cx, cz]);
  }
  return (index: number) => {
    const x = index % gridSize,
      z = (index - x) / gridSize;
    if (
      buildings[index] !== 1 &&
      !bridges.blocked(item.name, x * cellSize - half, z * cellSize - half)
    )
      return false;
    return !exemptions
      .at(x, z)
      ?.some(({ value: [cx, cz] }) => Math.hypot(x - cx, z - cz) * cellSize <= radius);
  };
};

interface RoadSlabsInput {
  readonly settlements: readonly WorldCompiledSettlement[];
  readonly bridges: readonly WorldCompiledBridge[];
  readonly roads: readonly WorldCompiledRoad[];
  readonly caves?: readonly WorldCompiledCave[];
  readonly heights: Float32Array;
  readonly roadMask: Float32Array;
  readonly roadSurface: Uint8Array;
  readonly roadBindings: import('./biome').RoadBindings;
  readonly riverMask: Float32Array;
  readonly waterLevel: Float32Array;
  readonly seaLevel: number;
  readonly cavePortalMask?: Uint8Array;
  readonly gridSize: number;
  readonly size: number;
  readonly chunkSize: number;
}

interface RoadColInfo {
  readonly ix: number;
  readonly iz: number;
  readonly colY: number;
  readonly tile: WorldZ3TileRole;
  readonly ownerId: string;
}

const CARDINAL_STEPS: readonly (readonly [number, number])[] = [
  [1, 0],
  [-1, 0],
  [0, 1],
  [0, -1],
];

const NEIGHBOR_8_STEPS: readonly (readonly [number, number])[] = [
  [1, 0],
  [-1, 0],
  [0, 1],
  [0, -1],
  [1, 1],
  [1, -1],
  [-1, 1],
  [-1, -1],
];

const sampleColY = (input: RoadSlabsInput, wx: number, wz: number): number =>
  sampleVoxelColumnElevation(input.heights, input.gridSize, input.size, input.chunkSize, wx, wz);

const colKey = (ix: number, iz: number): string => `${ix},${iz}`;

const nearestGridIdx = (input: RoadSlabsInput, wx: number, wz: number): number => {
  const half = input.size * 0.5;
  const cellSize = input.size / (input.gridSize - 1);
  const maxG = input.gridSize - 1;
  const gx = Math.max(0, Math.min(maxG, Math.round((wx + half) / cellSize)));
  const gz = Math.max(0, Math.min(maxG, Math.round((wz + half) / cellSize)));
  return gz * input.gridSize + gx;
};

const isWetOrPortal = (input: RoadSlabsInput, gIdx: number, wx: number, wz: number): boolean => {
  if (input.riverMask[gIdx]! > 0.2) return true;
  if (input.heights[gIdx]! <= input.seaLevel) return true;
  if (input.waterLevel[gIdx]! > input.heights[gIdx]! + 0.05) return true;
  if (((input.cavePortalMask?.[gIdx] ?? 0) & 1) !== 0) return true;
  return Boolean(input.caves?.length && sampleRoadTunnelFloorAt(input.caves, wx, wz) !== null);
};

const ABUTMENT_PAD = 1.6;

const FOOTPRINT_PAD = 0.55;

const DOOR_RADIUS = 1.8;

const EDGE_PAD = 1e-9;

type PointTest = (x: number, z: number) => boolean;

interface SlabObstacles {
  readonly occupiedCols: ReadonlySet<string>;
  readonly blocked: PointTest;
}

const indexSettlementObstacles = (settlements: readonly WorldCompiledSettlement[]): PointTest => {
  if (!settlements.length) return () => false;
  const index = new WorldBoundsIndex<PointTest>();
  for (const s of settlements) {
    const reach = s.radius + 36;
    const within: PointTest = (x, z) =>
      Math.abs(x - s.at[0]) <= reach && Math.abs(z - s.at[1]) <= reach;
    for (const p of s.placements) {
      index.add(
        placementBounds(growPlacementBox(p, FOOTPRINT_PAD + EDGE_PAD)),
        (x, z) => within(x, z) && isPointInPlacement(p, x, z, FOOTPRINT_PAD),
      );
      if (!p.doorThreshold) continue;
      const [dx, dz] = p.doorThreshold;
      index.add(
        radiusBounds(dx, dz, DOOR_RADIUS + EDGE_PAD),
        (x, z) => within(x, z) && Math.hypot(x - dx, z - dz) <= DOOR_RADIUS,
      );
    }
  }
  return (x, z) => {
    for (const entry of index.query(radiusBounds(x, z, 0))) {
      if (entry.value(x, z)) return true;
    }
    return false;
  };
};

const indexSlabObstacles = (input: RoadSlabsInput): PointTest => {
  const nearby = deckCandidates(input.bridges, ABUTMENT_PAD + EDGE_PAD);
  const blockedBySettlement = indexSettlementObstacles(input.settlements);
  return (wx, wz) => {
    for (const { value: b } of nearby(wx, wz)) {
      const dx = wx - b.position[0];
      const dz = wz - b.position[2];
      const along = Math.abs(dx * b.direction[0] + dz * b.direction[1]);
      const across = Math.abs(-dx * b.direction[1] + dz * b.direction[0]);
      if (along <= b.span * 0.5 + ABUTMENT_PAD && across <= b.width * 0.5 + 1.5) return true;
    }
    return blockedBySettlement(wx, wz);
  };
};

const isColumnBlocked = (
  input: RoadSlabsInput,
  ix: number,
  iz: number,
  obstacles: SlabObstacles,
): boolean => {
  if (obstacles.occupiedCols.has(colKey(ix, iz))) return true;
  const [wx, wz] = [ix + 0.5, iz + 0.5];
  const gIdx = nearestGridIdx(input, wx, wz);
  if (isWetOrPortal(input, gIdx, wx, wz)) return true;
  return obstacles.blocked(wx, wz);
};

const tryAddRoadCol = (
  ix: number,
  iz: number,
  ownerId: string,
  input: RoadSlabsInput,
  obstacles: SlabObstacles,
  roadCols: Map<string, RoadColInfo>,
): void => {
  const key = colKey(ix, iz);
  if (roadCols.has(key) || obstacles.occupiedCols.has(key)) return;
  const [wx, wz] = [ix + 0.5, iz + 0.5];
  const gIdx = nearestGridIdx(input, wx, wz);
  const maskVal = input.roadMask[gIdx]!;
  if (maskVal < 0.52 || isWetOrPortal(input, gIdx, wx, wz) || obstacles.blocked(wx, wz)) return;
  roadCols.set(key, {
    ix,
    iz,
    colY: sampleColY(input, wx, wz),
    tile: resolveRoadSlopeTile(input.roadBindings, input.roadSurface[gIdx]!, maskVal),
    ownerId,
  });
};

const collectPolylineRoadCols = (
  points: readonly (readonly [number, number, number])[],
  reach: number,
  ownerId: string,
  input: RoadSlabsInput,
  obstacles: SlabObstacles,
  roadCols: Map<string, RoadColInfo>,
): void => {
  for (let i = 1; i < points.length; i += 1) {
    const a = points[i - 1]!;
    const b = points[i]!;
    const { minX, maxX, minZ, maxZ } = slabBounds(a, b, reach, input.size);
    for (let iz = minZ; iz <= maxZ; iz += 1) {
      for (let ix = minX; ix <= maxX; ix += 1) {
        tryAddRoadCol(ix, iz, ownerId, input, obstacles, roadCols);
      }
    }
  }
};

const markCenterlineCells = (
  points: readonly (readonly [number, number, number])[],
  polylineCols: Set<string>,
): void => {
  for (let i = 1; i < points.length; i += 1) {
    const a = points[i - 1]!;
    const b = points[i]!;
    const steps = Math.max(1, Math.ceil(Math.hypot(b[0] - a[0], b[2] - a[2]) * 2));
    for (let s = 0; s <= steps; s += 1) {
      const t = s / steps;
      polylineCols.add(
        colKey(Math.floor(a[0] + (b[0] - a[0]) * t), Math.floor(a[2] + (b[2] - a[2]) * t)),
      );
    }
  }
};

const collectAllRoadCols = (
  input: RoadSlabsInput,
  getObstacles: () => SlabObstacles,
): { readonly roadCols: Map<string, RoadColInfo>; readonly polylineCols: Set<string> } => {
  const roadCols = new Map<string, RoadColInfo>();
  const polylineCols = new Set<string>();
  for (const road of input.roads) {
    if (road.routeKind === 'ferry') continue;
    markCenterlineCells(road.points, polylineCols);
    collectPolylineRoadCols(
      road.points,
      roadSlabReach(road.width),
      `road:${road.name}`,
      input,
      getObstacles(),
      roadCols,
    );
  }
  for (const s of input.settlements) {
    for (const lane of s.village?.lanes ?? []) {
      markCenterlineCells(lane.points, polylineCols);
      const reach = lane.width * 0.5 + (lane.sidewalkWidthM ?? 0) + 1.3;
      collectPolylineRoadCols(lane.points, reach, lane.id, input, getObstacles(), roadCols);
    }
  }
  return { roadCols, polylineCols };
};

const uphillFacingDeg = (dx: number, dz: number): 0 | 90 | 180 | 270 => {
  if (Math.abs(dx) >= Math.abs(dz)) return dx >= 0 ? 90 : 270;
  return dz > 0 ? 180 : 0;
};

const degToCardinal = (deg: 0 | 90 | 180 | 270): CardinalFacing =>
  deg === 90 ? 'east' : deg === 270 ? 'west' : deg === 180 ? 'south' : 'north';

const hasUphillContinuation = (
  col: RoadColInfo,
  roadCols: ReadonlyMap<string, RoadColInfo>,
): boolean => {
  for (const [dx, dz] of CARDINAL_STEPS) {
    const nb = roadCols.get(colKey(col.ix + dx, col.iz + dz));
    if (nb && nb.colY === col.colY + 1) return true;
  }
  return false;
};

interface SlopeEmitCtx {
  readonly input: RoadSlabsInput;
  readonly roadCols: ReadonlyMap<string, RoadColInfo>;
  readonly polylineCols: ReadonlySet<string>;
  readonly obstacles: SlabObstacles;
  readonly curbSeen: Set<string>;
  readonly stairs: WorldZ3VoxelStep[];
  readonly roadShoulders: WorldZ3BlockColumn[];
  readonly blocks: WorldZ3VoxelBlock[];
}

const emitFlankingRetainingCurbs = (
  col: RoadColInfo,
  facing: 0 | 90 | 180 | 270,
  ctx: SlopeEmitCtx,
): void => {
  const [px, pz] = facing === 90 || facing === 270 ? [0, 1] : [1, 0];
  for (const side of [-1, 1] as const) {
    const [sx, sz] = [col.ix + px * side, col.iz + pz * side];
    const sKey = colKey(sx, sz);
    if (
      ctx.roadCols.has(sKey) ||
      ctx.curbSeen.has(sKey) ||
      isColumnBlocked(ctx.input, sx, sz, ctx.obstacles)
    ) {
      continue;
    }
    const sideY = sampleColY(ctx.input, sx + 0.5, sz + 0.5);
    const isCut = sideY >= col.colY + 2;
    if (!isCut && sideY > col.colY) continue;
    ctx.curbSeen.add(sKey);
    const [minY, maxY] = isCut ? [col.colY, sideY - 1] : [Math.max(sideY, col.colY - 3), col.colY];
    ctx.roadShoulders.push({
      x: sx,
      z: sz,
      minY,
      maxY,
      kind: 'retaining_shoulder',
      ownerId: col.ownerId,
    });
    for (let y = minY; y <= maxY; y += 1) {
      ctx.blocks.push({
        x: sx,
        y,
        z: sz,
        shape: 'full',
        tile: ctx.input.roadBindings.masonry,
        facing: 0,
        kind: 'retaining_wall',
        ownerId: col.ownerId,
      });
    }
  }
};

const classifyRoadColSlope = (
  col: RoadColInfo,
  roadCols: ReadonlyMap<string, RoadColInfo>,
): { readonly kind: 'flat' | 'slab' | 'stair'; readonly upDx: number; readonly upDz: number } => {
  let [upDx, upDz, upCount, downCount] = [0, 0, 0, 0];
  let upContinues = false;
  for (const [dx, dz] of CARDINAL_STEPS) {
    const nb = roadCols.get(colKey(col.ix + dx, col.iz + dz));
    if (!nb) continue;
    if (nb.colY === col.colY + 1) {
      upDx += dx;
      upDz += dz;
      upCount += 1;
      if (hasUphillContinuation(nb, roadCols)) upContinues = true;
    } else if (nb.colY === col.colY - 1) {
      downCount += 1;
    }
  }
  if (upCount === 0) return { kind: 'flat', upDx: 0, upDz: 0 };
  const isSteep = (downCount > 0 || upContinues) && (upDx !== 0 || upDz !== 0);
  return { kind: isSteep ? 'stair' : 'slab', upDx, upDz };
};

interface SlopePlan {
  kind: 'flat' | 'slab' | 'stair';
  readonly upDx: number;
  readonly upDz: number;
}

const planTopY = (col: RoadColInfo, plan: SlopePlan): number => {
  if (plan.kind === 'stair') return col.colY + 0.75;
  return plan.kind === 'slab' ? col.colY + 0.5 : col.colY;
};

const neighborWalkTopY = (
  ix: number,
  iz: number,
  ctx: SlopeEmitCtx,
  plans: ReadonlyMap<string, SlopePlan>,
): number | undefined => {
  const key = colKey(ix, iz);
  const nb = ctx.roadCols.get(key);
  if (nb) return planTopY(nb, plans.get(key)!);
  const [wx, wz] = [ix + 0.5, iz + 0.5];
  if (!ctx.polylineCols.has(key) && ctx.input.roadMask[nearestGridIdx(ctx.input, wx, wz)]! < 0.35) {
    return undefined;
  }
  const deck = findBridgeDeckAt(ctx.input.bridges, wx, wz);
  if (deck) return bridgeDeckHeightAt(deck, wx, wz);
  const tun = ctx.input.caves?.length ? sampleRoadTunnelFloorAt(ctx.input.caves, wx, wz) : null;
  return tun ?? sampleColY(ctx.input, wx, wz);
};

const minRoadNeighborTopY = (
  col: RoadColInfo,
  ctx: SlopeEmitCtx,
  plans: ReadonlyMap<string, SlopePlan>,
): number => {
  let minNb = Infinity;
  for (const [dx, dz] of NEIGHBOR_8_STEPS) {
    const ny = neighborWalkTopY(col.ix + dx, col.iz + dz, ctx, plans);
    if (ny !== undefined && ny < minNb) minNb = ny;
  }
  return minNb;
};

const enqueueNonFlatNeighbors = (
  col: RoadColInfo,
  plans: ReadonlyMap<string, SlopePlan>,
  queue: string[],
  inQueue: Set<string>,
): void => {
  for (const [dx, dz] of NEIGHBOR_8_STEPS) {
    const nKey = colKey(col.ix + dx, col.iz + dz);
    if (inQueue.has(nKey)) continue;
    const nPlan = plans.get(nKey);
    if (!nPlan || nPlan.kind === 'flat') continue;
    inQueue.add(nKey);
    queue.push(nKey);
  }
};

const demoteUnsafeSlopePlans = (ctx: SlopeEmitCtx, plans: Map<string, SlopePlan>): void => {
  const queue: string[] = [];
  const inQueue = new Set<string>();
  for (const [key, plan] of plans) {
    if (plan.kind === 'flat') continue;
    queue.push(key);
    inQueue.add(key);
  }
  for (let head = 0; head < queue.length; head += 1) {
    const key = queue[head]!;
    inQueue.delete(key);
    const plan = plans.get(key)!;
    if (plan.kind === 'flat') continue;
    const col = ctx.roadCols.get(key)!;
    const minNb = minRoadNeighborTopY(col, ctx, plans);
    if (planTopY(col, plan) - minNb <= 1.0 + 1e-4) continue;
    plan.kind = plan.kind === 'stair' && col.colY + 0.5 - minNb <= 1.0 + 1e-4 ? 'slab' : 'flat';
    enqueueNonFlatNeighbors(col, plans, queue, inQueue);
  }
};

const emitPlannedSlopeCol = (col: RoadColInfo, slope: SlopePlan, ctx: SlopeEmitCtx): void => {
  if (slope.kind === 'flat') return;
  if (slope.kind === 'slab') {
    ctx.blocks.push({
      x: col.ix,
      y: col.colY,
      z: col.iz,
      shape: 'slab',
      half: 'bottom',
      tile: col.tile,
      facing: 0,
      kind: 'road_slope',
      ownerId: col.ownerId,
    });
    return;
  }
  const facing = uphillFacingDeg(slope.upDx, slope.upDz);
  ctx.stairs.push({
    x: col.ix,
    y: col.colY,
    z: col.iz,
    facing: degToCardinal(facing),
    ownerId: col.ownerId,
  });
  ctx.blocks.push({
    x: col.ix,
    y: col.colY,
    z: col.iz,
    shape: 'stair',
    half: 'bottom',
    tile: col.tile,
    facing,
    kind: 'staircase',
    ownerId: col.ownerId,
  });
  emitFlankingRetainingCurbs(col, facing, ctx);
};

/**
 * Emits matching road-material `0.5m` half-block (`slab`) steps on gentle road/lane slopes
 * and uphill-oriented `stair` blocks flanked by masonry retaining curbs on steep grades.
 */
export const collectRoadSlopeBlocks = (
  input: RoadSlabsInput,
  buildOccupied: () => ReadonlySet<string>,
  stairs: WorldZ3VoxelStep[],
  roadShoulders: WorldZ3BlockColumn[],
  blocks: WorldZ3VoxelBlock[],
): void => {
  const getObstacles = createLazyValue(() => ({
    occupiedCols: buildOccupied(),
    blocked: indexSlabObstacles(input),
  }));
  const { roadCols, polylineCols } = collectAllRoadCols(input, getObstacles);
  if (roadCols.size === 0) return;
  const ctx: SlopeEmitCtx = {
    input,
    roadCols,
    polylineCols,
    obstacles: getObstacles(),
    curbSeen: new Set<string>(),
    stairs,
    roadShoulders,
    blocks,
  };
  const plans = new Map<string, SlopePlan>();
  for (const [key, col] of roadCols) {
    const s = classifyRoadColSlope(col, roadCols);
    plans.set(key, { kind: s.kind, upDx: s.upDx, upDz: s.upDz });
  }
  demoteUnsafeSlopePlans(ctx, plans);
  for (const [key, col] of roadCols) emitPlannedSlopeCol(col, plans.get(key)!, ctx);
};

const guardRadius = (b: RoadBridge, margin: number) => b.span * 0.5 + b.width * 0.5 + margin;

// Before routing a coarse column holds at most ceil(step) unit offsets along each axis.
const estimateDeck = ({ step }: DeckGrid, bridge: RoadBridge) => {
  const perColumn = Math.ceil(step);
  return Math.ceil(bridge.span / perColumn) * Math.ceil(bridge.width / perColumn);
};

const alignedDeck = (columns: DeckGrid, plan: ResolvedBridgePlan) => {
  if (columns.step <= 1) return plan.span * plan.width;
  const b = deckBounds(columns, plan);
  return (b.maxX - b.minX + 1) * (b.maxZ - b.minZ + 1);
};

// Commit only after every plan fits, so a failed realignment preserves all reservations.
const createDeckBudget = (columns: DeckGrid) => {
  let remaining = WORLD_BRIDGE_MAX_STAMPS;
  const costs = new Map<string, number>();
  const reservation =
    <T extends { readonly name: string }>(cells: (columns: DeckGrid, plan: T) => number) =>
    (item: RoadPath['item'], file: string, plans: readonly T[]) => {
      const previous = costs.get(item.name);
      const available = remaining + (previous ?? 0);
      if (!plans.length) {
        costs.delete(item.name);
        remaining = available;
        return 0;
      }
      let cost = 0;
      for (const plan of plans) {
        cost += cells(columns, plan);
        if (cost > available) failWorldBounds(file, item.span, bridgeStampLimit, plan.name);
      }
      remaining = available - cost;
      costs.set(item.name, cost);
      return cost;
    };
  return { reserveEstimate: reservation(estimateDeck), reserveAligned: reservation(alignedDeck) };
};

/** Resolve dimensions once for routing and synthesis. The larger detour disk covers both guard queries. */
const indexRoadBridges = (
  source: WorldSourceUnit,
  gridSize: number,
  profiles: CivilProfiles,
  file: string,
) => {
  const owners = new Map<string, number>();
  if (source.bridges.length) {
    for (const road of source.roads) owners.set(road.name, road.width);
    for (const route of source.routes) owners.set(route.name, route.width);
  }
  const byRoad = new Map<string, RoadBridge[]>();
  const guards = new WorldReachTieredBins<RoadBridge>(1);
  for (const {
    name,
    onRoad,
    at: [x, z],
    span,
    width,
    style,
  } of source.bridges) {
    const bridge = {
      name,
      onRoad,
      x,
      z,
      span: snapEvenBridgeSpan(span),
      width: deckWidth(width ?? owners.get(onRoad)!),
      profile: profiles.authored(file, style),
    };
    const group = byRoad.get(onRoad);
    if (group) group.push(bridge);
    else byRoad.set(onRoad, [bridge]);
    guards.add(x, z, guardRadius(bridge, 4), bridge);
  }
  const nearOther = (owner: string, x: number, z: number, margin: number) =>
    source.bridges.length > 0 &&
    !(byRoad.size === 1 && byRoad.has(owner)) &&
    guards.someNear(
      x,
      z,
      0,
      (b) => b.onRoad !== owner && Math.hypot(x - b.x, z - b.z) <= guardRadius(b, margin),
    );
  return {
    ...createDeckBudget(
      deckGrid({ size: source.terrain.size, chunkSize: source.terrain.chunkSize, gridSize }),
    ),
    owned: (name: string): readonly RoadBridge[] => byRoad.get(name) ?? [],
    blocked: (owner: string, x: number, z: number) => nearOther(owner, x, z, 3),
    detour: (owner: string, x: number, z: number) => nearOther(owner, x, z, 4),
  };
};

/** The full span is the broad phase for both inclusive A* tests. */
const indexBridgeReach = (bridges: readonly RoadBridgeZone[]) => {
  const bins = new WorldReachTieredBins<RoadBridgeZone>(1);
  for (const b of bridges) bins.add(b.x, b.z, b.span, b);
  const within = (x: number, z: number, scale: number) =>
    bins.someNear(x, z, 0, (b) => Math.hypot(x - b.x, z - b.z) <= b.span * scale);
  return {
    edge: bridges.length ? (x: number, z: number) => within(x, z, 0.55) : null,
    corridor: (x: number, z: number) => bridges.length > 0 && within(x, z, 1),
  };
};

/** Final water state the crossing pass reads (the same arrays the nav and water mesh read). */
interface WorldCrossingWater {
  readonly heights: Float32Array;
  readonly waterLevel: Float32Array;
  readonly riverMask: Float32Array;
  readonly seaLevel: number;
  readonly gridSize: number;
  readonly size: number;
  readonly cellSize: number;
  readonly rivers: readonly WorldRiver[];
  readonly lakes: readonly WorldLake[];
  readonly caves?: readonly WorldCompiledCave[];
}

const RIVER_CHANNEL_MASK = 0.22;

const nearestRiverId = (rivers: readonly WorldRiver[], x: number, z: number): string | null => {
  let bestId: string | null = null;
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

const resolveWaterBodyId = (water: WorldCrossingWater, x: number, z: number, idx: number) => {
  if (water.riverMask[idx]! >= RIVER_CHANNEL_MASK) {
    const riverId = nearestRiverId(water.rivers, x, z);
    if (riverId) return riverId;
  }
  let lakeId: string | null = null;
  let bestDist = Infinity;
  let nearestAny: string | null = null;
  let bestAnyDist = Infinity;
  for (const lake of water.lakes) {
    const d = Math.hypot(lake.center[0] - x, lake.center[1] - z) - lake.radius;
    if (d < bestAnyDist) {
      bestAnyDist = d;
      nearestAny = lake.id;
    }
    if (d < bestDist && d <= water.cellSize * 2) {
      bestDist = d;
      lakeId = lake.id;
    }
  }
  if (lakeId) return lakeId;
  if (nearestAny && water.waterLevel[idx]! > water.seaLevel + 0.9) return nearestAny;
  return 'sea';
};

interface PendingCrossing {
  readonly start: number;
  readonly end: number;
  readonly bridged: boolean;
  readonly riverId: string;
}

const MERGE_GRAVEL_BAR_GAP_M = 6.0;

const flushCrossing = (
  road: WorldCompiledRoad,
  run: PendingCrossing,
  markers: WorldRoadCrossing[],
): void => {
  const p = road.points[run.start]!;
  const prev = road.points[Math.max(0, run.start - 1)]!;
  const next = road.points[Math.min(road.points.length - 1, run.start + 1)]!;
  const [dx, dz] = [next[0] - prev[0], next[2] - prev[2]];
  const len = Math.max(1e-4, Math.hypot(dx, dz));
  markers.push({
    id: `${road.name}_crossing_${markers.length + 1}`,
    roadName: road.name,
    riverId: run.riverId,
    position: [p[0], p[1] + 0.5, p[2]],
    direction: [dx / len, dz / len],
    spanWidth: road.width + 1.5,
    bridged: run.bridged,
  });
};

const collectRawRuns = (
  road: WorldCompiledRoad,
  bridges: readonly WorldCompiledBridge[],
  water: WorldCrossingWater,
): PendingCrossing[] => {
  const runs: PendingCrossing[] = [];
  let open = null as PendingCrossing | null;
  for (let i = 0; i < road.points.length; i += 1) {
    const p = road.points[i]!;
    const idx = worldGridIndex(water, p[0], p[2]);
    const inTunnel =
      water.caves &&
      water.caves.length > 0 &&
      sampleRoadTunnelFloorAt(water.caves, p[0], p[2]) !== null;
    if (inTunnel || !isWaterCell(water.heights, water.waterLevel, water.seaLevel, idx)) {
      if (open) {
        runs.push(open);
        open = null;
      }
      continue;
    }
    const decked = Boolean(findBridgeDeckAt(bridges, p[0], p[2]));
    if (open) open = { ...open, end: i, bridged: open.bridged && decked };
    else
      open = {
        start: i,
        end: i,
        bridged: decked,
        riverId: resolveWaterBodyId(water, p[0], p[2], idx),
      };
  }
  if (open) runs.push(open);
  return runs;
};

const detectRoadRuns = (
  road: WorldCompiledRoad,
  bridges: readonly WorldCompiledBridge[],
  water: WorldCrossingWater,
): WorldRoadCrossing[] => {
  const raw = collectRawRuns(road, bridges, water);
  const merged: PendingCrossing[] = [];
  for (const r of raw) {
    const prev = merged[merged.length - 1];
    if (prev) {
      const a = road.points[prev.end]!;
      const b = road.points[r.start]!;
      const gap = Math.hypot(b[0] - a[0], b[2] - a[2]);
      if (gap <= MERGE_GRAVEL_BAR_GAP_M && prev.riverId === r.riverId) {
        merged[merged.length - 1] = {
          start: prev.start,
          end: r.end,
          bridged: prev.bridged && r.bridged,
          riverId: prev.riverId,
        };
        continue;
      }
    }
    merged.push(r);
  }
  const markers: WorldRoadCrossing[] = [];
  for (const run of merged) flushCrossing(road, run, markers);
  return markers;
};

/**
 * Detects every road/water crossing on the final graded terrain: each contiguous run of road
 * points over river, lake, or sea water is one crossing, bridged only when a deck spans the whole
 * run. Ferry routes cross water by design and are skipped.
 */
export const detectRoadCrossings = (
  roads: readonly WorldCompiledRoad[],
  bridges: readonly WorldCompiledBridge[],
  water: WorldCrossingWater,
): readonly WorldRoadCrossing[] =>
  roads.flatMap((road) => (road.routeKind === 'ferry' ? [] : detectRoadRuns(road, bridges, water)));
interface TunnelShortcutEdge {
  readonly name: string;
  readonly p0: readonly [number, number];
  readonly p1: readonly [number, number];
  readonly spine2d: readonly (readonly [number, number])[];
  readonly spine3d: readonly (readonly [number, number, number])[];
  readonly portalRadius: number;
  readonly lengthM: number;
}

const polylineDistAndCost = (
  pts: readonly (readonly [number, number])[],
  heights: Float32Array,
  gridSize: number,
  size: number,
  maxSlope: number,
): number => {
  if (!pts.length) return Infinity;
  let total = 0;
  let prevH = sampleGridBilinear(heights, gridSize, size, pts[0]![0], pts[0]![1]);
  for (let i = 1; i < pts.length; i += 1) {
    const dx = pts[i]![0] - pts[i - 1]![0];
    const dz = pts[i]![1] - pts[i - 1]![1];
    const ds = Math.hypot(dx, dz);
    const h = sampleGridBilinear(heights, gridSize, size, pts[i]![0], pts[i]![1]);
    const slope = ds > 1e-4 ? Math.abs(h - prevH) / ds : 0;
    const slopePen = slope > maxSlope ? (slope - maxSlope) * 40 : slope * 1.4;
    total += ds * (1 + slopePen);
    prevH = h;
  }
  return total;
};

const shortcuts = new WeakMap<readonly WorldCompiledCave[], readonly TunnelShortcutEdge[]>();

// Keep the original segments for exact distance and floor queries on compiled spines.
const spineSegments = new WeakMap<TunnelShortcutEdge['spine3d'], readonly WorldCaveSegment[]>();

/** Extracts bidirectional portal shortcut edges for `connect_roads = true` through-tunnels. */
export const buildCaveTunnelShortcuts = (
  caves: readonly WorldCompiledCave[],
): readonly TunnelShortcutEdge[] => {
  const cached = shortcuts.get(caves);
  if (cached) return cached;
  const out: TunnelShortcutEdge[] = [];
  for (const c of caves) {
    if (!c.connectRoads || !c.exit) continue;
    const mainSegs = c.segments.filter((s) => !s.branchId);
    if (mainSegs.length < 2) continue;
    let lengthM = 0;
    for (let i = 1; i < mainSegs.length; i += 1) {
      const a = mainSegs[i - 1]!.center;
      const b = mainSegs[i]!.center;
      lengthM += Math.hypot(b[0] - a[0], b[2] - a[2]);
    }
    const spine3d = mainSegs.map((s) => [s.center[0], s.floorY, s.center[2]] as const);
    spineSegments.set(spine3d, mainSegs);
    out.push({
      name: c.name,
      p0: [c.entrance[0], c.entrance[2]],
      p1: [c.exit[0], c.exit[2]],
      spine2d: mainSegs.map((s) => [s.center[0], s.center[2]] as const),
      spine3d,
      portalRadius: c.radius,
      lengthM,
    });
  }
  shortcuts.set(caves, out);
  return out;
};

/** Returns interpolated tunnel floor Y if `(wx, wz)` lies inside a road through-tunnel corridor. */
const sampleTunnelElevAt = (
  tunnels: readonly TunnelShortcutEdge[] | undefined,
  wx: number,
  wz: number,
): number | null => {
  return tunnels?.length ? tunnelSampler(tunnels)(wx, wz, 'route') : null;
};

const isInsideSpineHalfPlanes = (
  wx: number,
  wz: number,
  p0: readonly [number, number],
  next0: readonly [number, number],
  p1: readonly [number, number],
  prev1: readonly [number, number],
  margin = 0.5,
): boolean => {
  const d0x = next0[0] - p0[0];
  const d0z = next0[1] - p0[1];
  const l0 = Math.hypot(d0x, d0z) || 1;
  if (((wx - p0[0]) * d0x + (wz - p0[1]) * d0z) / l0 <= margin) return false;
  const d1x = prev1[0] - p1[0];
  const d1z = prev1[1] - p1[1];
  const l1 = Math.hypot(d1x, d1z) || 1;
  return ((wx - p1[0]) * d1x + (wz - p1[1]) * d1z) / l1 > margin;
};

/** True strictly under tunnel roof (past portal thresholds) so road stamping keeps overburden rock. */
export const isInsideTunnelOverburden = (
  tunnels: readonly TunnelShortcutEdge[] | undefined,
  wx: number,
  wz: number,
): boolean => {
  return !!tunnels?.length && tunnelSampler(tunnels)(wx, wz, 'grade') !== null;
};

type TunnelQuery = 'route' | 'grade' | 'floor';

type RoadTunnelFloorSampler = (wx: number, wz: number) => number | null;

type TunnelSampler = (wx: number, wz: number, query: TunnelQuery) => number | null;

interface RoadTunnelSample {
  readonly order: number;
  readonly tunnel: TunnelShortcutEdge;
  readonly segment: Pick<WorldCaveSegment, 'center' | 'floorY'>;
}

const insidePortals = (t: TunnelShortcutEdge, x: number, z: number, query: TunnelQuery) => {
  if (query === 'route') return true;
  const pts = t.spine2d;
  if (pts.length < 2) return false;
  const grade = query === 'grade';
  return isInsideSpineHalfPlanes(
    x,
    z,
    grade ? t.p0 : pts[0]!,
    pts[1]!,
    grade ? t.p1 : pts[pts.length - 1]!,
    pts[pts.length - 2]!,
    grade ? 0.5 : 0,
  );
};

const sampleTunnelIndex = (
  bins: WorldReachTieredBins<RoadTunnelSample>,
  spans: readonly number[],
  wx: number,
  wz: number,
  query: TunnelQuery,
): number | null => {
  let bestOrder = Infinity;
  let bestD = Infinity;
  let bestY: number | null = null;
  for (const span of spans) {
    const candidates = bins.queryTier(span, {
      minX: wx - span,
      maxX: wx + span,
      minZ: wz - span,
      maxZ: wz + span,
    });
    for (const { order, tunnel, segment } of candidates) {
      if (order > bestOrder) continue;
      const [x, , z] = segment.center;
      const d = Math.hypot(wx - x, wz - z);
      if (!(d <= tunnel.portalRadius + 2.5) || (order === bestOrder && d >= bestD)) continue;
      if (!insidePortals(tunnel, wx, wz, query)) continue;
      // Cave precedence is authored order, not nearest cave. Within a cave the
      // tier's stable insertion order preserves the first sample on a distance tie.
      bestOrder = order;
      bestD = d;
      bestY = segment.floorY;
    }
  }
  return bestY;
};

const samplers = new WeakMap<readonly TunnelShortcutEdge[], TunnelSampler>();

// The shortcut and cave inventories share the same immutable main-spine index.
const tunnelSampler = (tunnels: readonly TunnelShortcutEdge[]): TunnelSampler => {
  const cached = samplers.get(tunnels);
  if (cached) return cached;
  const bins = new WorldReachTieredBins<RoadTunnelSample>(16);
  for (const [order, tunnel] of tunnels.entries()) {
    const segments = spineSegments.get(tunnel.spine3d);
    for (const [i, point] of tunnel.spine3d.entries()) {
      const segment = segments?.[i] ?? { center: point, floorY: point[1] };
      bins.add(point[0], point[2], tunnel.portalRadius + 2.5, {
        order,
        tunnel,
        segment,
      });
    }
  }
  const spans = bins.spansFrom(0);
  const sample: TunnelSampler = (wx, wz, query) => sampleTunnelIndex(bins, spans, wx, wz, query);
  samplers.set(tunnels, sample);
  return sample;
};

const floors = new WeakMap<readonly WorldCompiledCave[], RoadTunnelFloorSampler>();

export const getRoadTunnelFloorSampler = (
  caves: readonly WorldCompiledCave[],
): RoadTunnelFloorSampler => {
  const cached = floors.get(caves);
  if (cached) return cached;
  const sample = tunnelSampler(buildCaveTunnelShortcuts(caves));
  const floor: RoadTunnelFloorSampler = (x, z) => sample(x, z, 'floor');
  floors.set(caves, floor);
  return floor;
};

/** Samples compiled cave floor Y across `connectRoads` through-tunnels. */
export const sampleRoadTunnelFloorAt = (
  caves: readonly WorldCompiledCave[],
  wx: number,
  wz: number,
): number | null => getRoadTunnelFloorSampler(caves)(wx, wz);

type Spine = TunnelShortcutEdge['spine3d'];

const matchesSpine = (
  points: WorldCompiledRoad['points'],
  start: number,
  spine: Spine,
  reverse: boolean,
) =>
  spine.every(([x, y, z], j) => {
    const point = points[start + (reverse ? spine.length - 1 - j : j)]!;
    return point[0] === x && point[1] === y && point[2] === z;
  });

/** joinRoadLeg inserts the complete locked spine in either direction. Match all three
 * coordinates so that a road crossing above a tunnel keeps its surface navigation. */
export const indexTunnelSpines = (caves: readonly WorldCompiledCave[]) => {
  const portals = new Map<string, Spine[]>();
  for (const { spine3d } of buildCaveTunnelShortcuts(caves)) {
    for (const portal of [spine3d[0]!, spine3d[spine3d.length - 1]!]) {
      const key = portal.join(',');
      const candidates = portals.get(key) ?? [];
      candidates.push(spine3d);
      portals.set(key, candidates);
    }
  }
  if (!portals.size) return null;
  return (points: WorldCompiledRoad['points'], i: number) =>
    portals
      .get(points[i]!.join(','))
      ?.find(
        (s) =>
          i + s.length <= points.length &&
          (matchesSpine(points, i, s, false) || matchesSpine(points, i, s, true)),
      )?.length ?? 0;
};

interface TunnelCandidate {
  readonly inLeg: [number, number][];
  readonly spine: readonly (readonly [number, number])[];
  readonly outLeg: [number, number][];
  readonly rev: boolean;
  readonly cost: number;
}

const evalTunnelDirection = (
  start: readonly [number, number],
  goal: readonly [number, number],
  t: TunnelShortcutEdge,
  rev: boolean,
  directDist: number,
  bestCost: number,
  runLeg: (a: readonly [number, number], b: readonly [number, number]) => [number, number][] | null,
  heights: Float32Array,
  gridSize: number,
  size: number,
  maxSlope: number,
): TunnelCandidate | null => {
  const inP = rev ? t.p1 : t.p0;
  const outP = rev ? t.p0 : t.p1;
  const exitDistance = Math.hypot(goal[0] - outP[0], goal[1] - outP[1]);
  const detour = Math.hypot(inP[0] - start[0], inP[1] - start[1]) + exitDistance;
  const tunnelCost = t.lengthM * 0.55;
  // Each slope penalty is nonnegative. Allow for roundoff when summing up to gridSize² steps.
  const ceiling = bestCost * (1 + 4 * Number.EPSILON * gridSize * gridSize);
  if (detour > directDist * 1.45 + 48 || detour + tunnelCost > ceiling) return null;
  const inLeg = runLeg(start, inP);
  if (!inLeg?.length) return null;
  const partial = polylineDistAndCost(inLeg, heights, gridSize, size, maxSlope) + tunnelCost;
  if (partial + exitDistance > ceiling) return null;
  const outLeg = runLeg(outP, goal);
  if (!outLeg?.length) return null;
  const cost = partial + polylineDistAndCost(outLeg, heights, gridSize, size, maxSlope);
  return { inLeg, spine: t.spine2d, outLeg, cost, rev };
};

const tryPickTunnelShortcut = (
  start: readonly [number, number],
  goal: readonly [number, number],
  directRaw: readonly (readonly [number, number])[] | null,
  tunnels: readonly TunnelShortcutEdge[] | undefined,
  runLeg: (a: readonly [number, number], b: readonly [number, number]) => [number, number][] | null,
  heights: Float32Array,
  gridSize: number,
  size: number,
  maxSlope: number,
): {
  readonly inLeg: [number, number][];
  readonly spine: readonly (readonly [number, number])[];
  readonly outLeg: [number, number][];
} | null => {
  if (!tunnels?.length) return null;
  let bestCost = polylineDistAndCost(directRaw ?? [], heights, gridSize, size, maxSlope) * 0.92;
  const directDist = Math.hypot(goal[0] - start[0], goal[1] - start[1]);
  let bestChoice: TunnelCandidate | null = null;
  for (const t of tunnels) {
    for (const rev of [false, true]) {
      const cand = evalTunnelDirection(
        start,
        goal,
        t,
        rev,
        directDist,
        bestCost,
        runLeg,
        heights,
        gridSize,
        size,
        maxSlope,
      );
      if (cand && cand.cost < bestCost) {
        bestCost = cand.cost;
        bestChoice = cand;
      }
    }
  }
  if (!bestChoice) return null;
  const { rev, inLeg, outLeg, spine } = bestChoice;
  return { inLeg, outLeg, spine: rev ? [...spine].reverse() : spine };
};

const pointSegDistSq = (
  p: readonly [number, number],
  a: readonly [number, number],
  b: readonly [number, number],
): number => {
  const vx = b[0] - a[0];
  const vz = b[1] - a[1];
  const len2 = vx * vx + vz * vz;
  if (len2 <= 1e-8) return (p[0] - a[0]) ** 2 + (p[1] - a[1]) ** 2;
  const t = Math.max(0, Math.min(1, ((p[0] - a[0]) * vx + (p[1] - a[1]) * vz) / len2));
  const dx = p[0] - (a[0] + vx * t);
  const dz = p[1] - (a[1] + vz * t);
  return dx * dx + dz * dz;
};

const markDouglasPeucker = (
  pts: readonly (readonly [number, number])[],
  start: number,
  end: number,
  epsSq: number,
  keep: Uint8Array,
): void => {
  if (end <= start + 1) return;
  let bestIdx = -1;
  let bestDistSq = 0;
  const a = pts[start]!;
  const b = pts[end]!;
  for (let i = start + 1; i < end; i += 1) {
    const d2 = pointSegDistSq(pts[i]!, a, b);
    if (d2 > bestDistSq) {
      bestDistSq = d2;
      bestIdx = i;
    }
  }
  if (bestIdx >= 0 && bestDistSq > epsSq) {
    keep[bestIdx] = 1;
    markDouglasPeucker(pts, start, bestIdx, epsSq, keep);
    markDouglasPeucker(pts, bestIdx, end, epsSq, keep);
  }
};

const simplifyAndSubdivide2d = (
  raw: readonly (readonly [number, number])[],
  eps: number,
  maxCtrlSpan: number,
): [number, number][] => {
  const dedup: [number, number][] = [];
  for (const [x, z] of raw) {
    const prev = dedup[dedup.length - 1];
    if (!prev || Math.hypot(x - prev[0], z - prev[1]) > 1e-4) dedup.push([x, z]);
  }
  if (dedup.length <= 2) return dedup;
  const keep = new Uint8Array(dedup.length);
  keep[0] = 1;
  keep[dedup.length - 1] = 1;
  markDouglasPeucker(dedup, 0, dedup.length - 1, eps * eps, keep);
  const simplified: [number, number][] = [];
  for (let i = 0; i < dedup.length; i += 1) {
    if (keep[i]) simplified.push(dedup[i]!);
  }
  const out: [number, number][] = [simplified[0]!];
  for (let i = 1; i < simplified.length; i += 1) {
    const a = simplified[i - 1]!;
    const b = simplified[i]!;
    const len = Math.hypot(b[0] - a[0], b[1] - a[1]);
    const splits = Math.max(1, Math.ceil(len / maxCtrlSpan));
    for (let s = 1; s <= splits; s += 1) {
      const t = s / splits;
      out.push([a[0] + (b[0] - a[0]) * t, a[1] + (b[1] - a[1]) * t]);
    }
  }
  return out;
};

const evalCentripetalCatmullRom = (
  p0: readonly [number, number],
  p1: readonly [number, number],
  p2: readonly [number, number],
  p3: readonly [number, number],
  u: number,
): [number, number] => {
  const dt0 = Math.max(1e-3, Math.sqrt(Math.hypot(p1[0] - p0[0], p1[1] - p0[1])));
  const dt1 = Math.max(1e-3, Math.sqrt(Math.hypot(p2[0] - p1[0], p2[1] - p1[1])));
  const dt2 = Math.max(1e-3, Math.sqrt(Math.hypot(p3[0] - p2[0], p3[1] - p2[1])));
  const t1 = dt0;
  const t2 = t1 + dt1;
  const t3 = t2 + dt2;
  const t = t1 + u * dt1;
  const lerp2 = (
    a: readonly [number, number],
    b: readonly [number, number],
    ta: number,
    tb: number,
  ): [number, number] => {
    const w = (t - ta) / Math.max(1e-5, tb - ta);
    return [a[0] + (b[0] - a[0]) * w, a[1] + (b[1] - a[1]) * w];
  };
  const a1 = lerp2(p0, p1, 0, t1);
  const a2 = lerp2(p1, p2, t1, t2);
  const a3 = lerp2(p2, p3, t2, t3);
  const b1 = lerp2(a1, a2, 0, t2);
  const b2 = lerp2(a2, a3, t1, t3);
  return lerp2(b1, b2, t1, t2);
};

const sampleCatmullRomCurve = (
  ctrl: readonly (readonly [number, number])[],
  cellSize: number,
): [number, number][] => {
  if (ctrl.length <= 2) return ctrl.map(([x, z]) => [x, z]);
  const n = ctrl.length;
  const head: [number, number] = [ctrl[0]![0] * 2 - ctrl[1]![0], ctrl[0]![1] * 2 - ctrl[1]![1]];
  const tail: [number, number] = [
    ctrl[n - 1]![0] * 2 - ctrl[n - 2]![0],
    ctrl[n - 1]![1] * 2 - ctrl[n - 2]![1],
  ];
  const dense: [number, number][] = [[ctrl[0]![0], ctrl[0]![1]]];
  const stepHint = Math.max(0.45, Math.min(1.5, cellSize * 0.4));
  for (let i = 0; i < n - 1; i += 1) {
    const p0 = i === 0 ? head : ctrl[i - 1]!;
    const p1 = ctrl[i]!;
    const p2 = ctrl[i + 1]!;
    const p3 = i + 2 >= n ? tail : ctrl[i + 2]!;
    const steps = Math.max(4, Math.ceil(Math.hypot(p2[0] - p1[0], p2[1] - p1[1]) / stepHint));
    for (let s = 1; s <= steps; s += 1) {
      dense.push(evalCentripetalCatmullRom(p0, p1, p2, p3, s / steps));
    }
  }
  return dense;
};

const roadSegmentCount = (length: number, cellSize: number) => {
  const step = Math.max(1.25, Math.min(Math.max(2.5, cellSize * 0.5), length / 180));
  return Math.max(1, Math.round(length / step));
};

const resampleByArcLength2d = (
  dense: readonly (readonly [number, number])[],
  cellSize: number,
): [number, number][] => {
  if (dense.length <= 2) return dense.map(([x, z]) => [x, z]);
  const arc = new Float64Array(dense.length);
  for (let i = 1; i < dense.length; i += 1) {
    const a = dense[i - 1]!;
    const b = dense[i]!;
    arc[i] = arc[i - 1]! + Math.hypot(b[0] - a[0], b[1] - a[1]);
  }
  const totalLen = arc[dense.length - 1]!;
  if (totalLen <= 1e-4) return [[dense[0]![0], dense[0]![1]]];
  const count = roadSegmentCount(totalLen, cellSize) + 1;
  const out: [number, number][] = [[dense[0]![0], dense[0]![1]]];
  let cursor = 1;
  for (let k = 1; k < count - 1; k += 1) {
    const targetS = (k / (count - 1)) * totalLen;
    while (cursor < dense.length - 1 && arc[cursor]! < targetS) cursor += 1;
    const prevS = arc[cursor - 1]!;
    const span = Math.max(1e-6, arc[cursor]! - prevS);
    const t = Math.max(0, Math.min(1, (targetS - prevS) / span));
    const a = dense[cursor - 1]!;
    const b = dense[cursor]!;
    out.push([a[0] + (b[0] - a[0]) * t, a[1] + (b[1] - a[1]) * t]);
  }
  const last = dense[dense.length - 1]!;
  out.push([last[0], last[1]]);
  return out;
};

const relaxControlPoints2d = (pts: [number, number][], passes: number): [number, number][] => {
  const out: [number, number][] = pts.map(([x, z]) => [x, z]);
  for (let p = 0; p < passes; p += 1) {
    for (let i = 1; i < out.length - 1; i += 1) {
      const a = out[i - 1]!;
      const b = out[i]!;
      const c = out[i + 1]!;
      out[i] = [a[0] * 0.25 + b[0] * 0.5 + c[0] * 0.25, a[1] * 0.25 + b[1] * 0.5 + c[1] * 0.25];
    }
  }
  return out;
};

const isSegmentBlocked = (
  a: readonly [number, number],
  b: readonly [number, number],
  isBlocked: (x: number, z: number) => boolean,
  step: number,
): boolean => {
  const len = Math.hypot(b[0] - a[0], b[1] - a[1]);
  const n = Math.max(1, Math.ceil(len / step));
  for (let s = 0; s <= n; s += 1) {
    const t = s / n;
    if (isBlocked(a[0] + (b[0] - a[0]) * t, a[1] + (b[1] - a[1]) * t)) return true;
  }
  return false;
};

const isPolylineBlocked = (
  pts: readonly (readonly [number, number])[],
  isBlocked: (x: number, z: number) => boolean,
  cellSize: number,
): boolean => {
  const step = Math.max(0.5, cellSize * 0.5);
  for (let i = 0; i < pts.length; i += 1) {
    if (isBlocked(pts[i]![0], pts[i]![1])) return true;
    if (i > 0 && isSegmentBlocked(pts[i - 1]!, pts[i]!, isBlocked, step)) return true;
  }
  return false;
};

// Walk grid boundaries so a short crossing near a cell corner cannot fall between samples.
export const crossesSolid = (
  a: readonly [number, number],
  b: readonly [number, number],
  cellSize: number,
  size: number,
  solid: (x: number, z: number) => boolean,
) => {
  const grid = (v: number) => (v + size / 2) / cellSize;
  const x = grid(a[0]),
    z = grid(a[1]);
  const dx = grid(b[0]) - x,
    dz = grid(b[1]) - z;
  const sx = Math.sign(dx),
    sz = Math.sign(dz);
  let gx = Math.round(x),
    gz = Math.round(z);
  const endX = Math.round(grid(b[0])),
    endZ = Math.round(grid(b[1]));
  while (gx !== endX || gz !== endZ) {
    const tx = gx === endX ? Infinity : (gx + sx * 0.5 - x) / dx;
    const tz = gz === endZ ? Infinity : (gz + sz * 0.5 - z) / dz;
    if (tx <= tz) gx += sx;
    if (tz <= tx) gz += sz;
    if (solid(gx * cellSize - size / 2, gz * cellSize - size / 2)) return true;
  }
  return false;
};

/** Converts a 16-dir A* polyline into a Douglas-Peucker + Centripetal Catmull-Rom + arc-length resampled spline. */
const smoothLegToSpline = (
  raw: readonly (readonly [number, number])[],
  cellSize: number,
  width: number,
  isBlocked: (x: number, z: number) => boolean,
  solid: (x: number, z: number) => boolean,
  size: number,
): [number, number][] | null => {
  const clear = (pts: readonly (readonly [number, number])[]) =>
    pts.length > 0 &&
    !solid(...pts[0]!) &&
    pts.every((p, i) => !i || !crossesSolid(pts[i - 1]!, p, cellSize, size, solid));
  const eps = Math.max(2.0, Math.min(cellSize * 2.8, width * 0.7));
  const maxCtrlSpan = Math.max(12, cellSize * 7);
  const ctrl = relaxControlPoints2d(simplifyAndSubdivide2d(raw, eps, maxCtrlSpan), 2);
  const smoothed = resampleByArcLength2d(sampleCatmullRomCurve(ctrl, cellSize), cellSize);
  if (!isPolylineBlocked(smoothed, isBlocked, cellSize) && clear(smoothed)) return smoothed;
  const tightCtrl = simplifyAndSubdivide2d(
    raw,
    Math.min(1.0, cellSize * 0.6),
    Math.max(8, cellSize * 4),
  );
  const tight = resampleByArcLength2d(sampleCatmullRomCurve(tightCtrl, cellSize), cellSize);
  if (!isPolylineBlocked(tight, isBlocked, cellSize) && clear(tight)) return tight;
  // Repulsion and water are soft costs. Only solid obstacles invalidate the original route.
  const resampled = resampleByArcLength2d(raw, cellSize);
  if (clear(resampled)) return resampled;
  return clear(raw) ? raw.map(([x, z]) => [x, z]) : null;
};

type Xz = readonly [number, number];

const failMissingAnchor = (name: string): never => {
  throw new Error(`Unresolved world waypoint anchor: ${name}`);
};

const refCenter = (
  ref: WorldWaypointRef,
  regions: ReadonlyMap<string, Xz>,
  settlements: ReadonlyMap<string, WorldCompiledSettlement>,
): Xz =>
  ref.kind === 'point'
    ? ref.at
    : (settlements.get(ref.name)?.at ?? regions.get(ref.name) ?? failMissingAnchor(ref.name));

const pickBestGate = (
  s: WorldCompiledSettlement,
  roadName: string,
  toward: Xz,
): WorldGatePortal | undefined => {
  const gates = s.gates ?? [];
  if (gates.length === 0) return undefined;
  const dx = toward[0] - s.at[0];
  const dz = toward[1] - s.at[1];
  const len = Math.hypot(dx, dz);
  if (len < 1e-4) {
    return gates.find((g) => g.roadName === roadName) ?? gates[0];
  }
  const ux = dx / len;
  const uz = dz / len;
  let best = gates[0]!;
  let bestScore = -Infinity;
  for (const g of gates) {
    const align = ux * g.outwardDir[0] + uz * g.outwardDir[1];
    const bonus = g.roadName === roadName ? 0.35 : 0;
    const score = align + bonus;
    if (score > bestScore) {
      bestScore = score;
      best = g;
    }
  }
  return best;
};

const gateXz = (g: WorldGatePortal): Xz => [g.position[0], g.position[2]];

interface Waypoint {
  readonly at: Xz;
  readonly kind: WorldWaypointRef['kind'];
}

const pushUniquePt = (out: Waypoint[], pt: Xz, kind: Waypoint['kind'] = 'anchor'): void => {
  const prev = out[out.length - 1];
  if (prev && Math.hypot(prev.at[0] - pt[0], prev.at[1] - pt[1]) < 0.25) {
    if (kind === 'anchor' && prev.kind === 'point') out[out.length - 1] = { at: pt, kind };
    return;
  }
  out.push({ at: pt, kind });
};

const pushSettlementRef = (
  out: Waypoint[],
  s: WorldCompiledSettlement,
  roadName: string,
  prevCenter: Xz | undefined,
  nextCenter: Xz | undefined,
  isFerry: boolean,
): void => {
  if (isFerry && s.village?.quays?.length) {
    const q = s.village.quays[0]!;
    pushUniquePt(out, [(q.start[0] + q.end[0]) * 0.5, (q.start[1] + q.end[1]) * 0.5]);
    return;
  }
  const fallback = s.village?.plazaCenter ?? s.at;
  if (prevCenter) {
    const entry = pickBestGate(s, roadName, prevCenter);
    pushUniquePt(out, entry ? gateXz(entry) : fallback);
  }
  if (prevCenter && nextCenter) pushUniquePt(out, fallback);
  if (nextCenter) {
    const exit = pickBestGate(s, roadName, nextCenter);
    pushUniquePt(out, exit ? gateXz(exit) : fallback);
  }
};

const isBacktrackPoint = (gate: Xz, sCenter: Xz, pt: Xz, other: Xz): boolean => {
  const gDist = Math.hypot(gate[0] - sCenter[0], gate[1] - sCenter[1]);
  const pDist = Math.hypot(pt[0] - sCenter[0], pt[1] - sCenter[1]);
  if (pDist > gDist + 1.0) return false;
  return (pt[0] - gate[0]) * (other[0] - pt[0]) + (pt[1] - gate[1]) * (other[1] - pt[1]) < 0;
};

/** Drops authored points inside an end settlement that would turn the road back past its gate. */
const pruneEndpointBacktracks = (
  out: Waypoint[],
  refs: readonly WorldWaypointRef[],
  settlements: ReadonlyMap<string, WorldCompiledSettlement>,
): Xz[] => {
  if (out.length < 3) return out.map((p) => p.at);
  const first = refs[0]!;
  const last = refs[refs.length - 1]!;
  const start = first.kind === 'anchor' ? settlements.get(first.name) : undefined;
  const end = last.kind === 'anchor' ? settlements.get(last.name) : undefined;
  const head = out[0]!.at;
  const tail = out[out.length - 1]!.at;
  let left = 1;
  let right = out.length - 2;
  while (
    start &&
    left <= right &&
    out[left]!.kind === 'point' &&
    isBacktrackPoint(head, start.at, out[left]!.at, out[left + 1]!.at)
  )
    left++;
  while (
    end &&
    right >= left &&
    out[right]!.kind === 'point' &&
    isBacktrackPoint(tail, end.at, out[right]!.at, right === left ? head : out[right - 1]!.at)
  )
    right--;
  const points = [head];
  for (let i = left; i <= right; i++) points.push(out[i]!.at);
  points.push(tail);
  return points;
};

/**
 * Resolves settlement anchors onto best-facing Gate Portals `(x, y, z)` along `outwardDir`.
 */
const resolveRoadWaypoints = (
  refs: readonly WorldWaypointRef[],
  roadName: string,
  regions: ReadonlyMap<string, Xz>,
  settlements: ReadonlyMap<string, WorldCompiledSettlement>,
  isFerry: boolean,
): Xz[] => {
  const centers = refs.map((r) => refCenter(r, regions, settlements));
  const out: Waypoint[] = [];
  refs.forEach((ref, i) => {
    const s = ref.kind === 'anchor' ? settlements.get(ref.name) : undefined;
    if (!s) {
      pushUniquePt(out, centers[i]!, ref.kind);
      return;
    }
    pushSettlementRef(
      out,
      s,
      roadName,
      i > 0 ? centers[i - 1] : undefined,
      i < refs.length - 1 ? centers[i + 1] : undefined,
      isFerry,
    );
  });
  return pruneEndpointBacktracks(out, refs, settlements);
};

function* roadBuildings(settlements: readonly WorldCompiledSettlement[]) {
  for (const site of settlements) {
    for (const placement of site.placements) yield { site, placement };
  }
}

const indexRoadBuildings = (settlements: readonly WorldCompiledSettlement[]) =>
  indexPlacements(roadBuildings(settlements), 0);

const assertWaypointsClearOfBuildings = (
  road: { readonly name: string; readonly span: SourceSpan },
  waypoints: readonly Xz[],
  buildingAt: ReturnType<typeof indexRoadBuildings>,
  file: string,
): void => {
  for (const [x, z] of waypoints) {
    const hit = buildingAt(x, z);
    if (hit)
      failWorldLayout(
        file,
        road.span,
        `road ${road.name} waypoint clear of placed structures`,
        `(${x}, ${z}) inside ${hit.site.name}.${hit.placement.alias}`,
      );
  }
};

const ROAD_MARGIN = 1.35;

const ALIGNMENT_MARGIN = 0.4;

interface BuildingMasks {
  readonly buildings: Uint8Array;
  readonly tightBuildings: Uint8Array;
}

const markPlacementCells = (
  out: BuildingMasks,
  p: PlacementBox,
  gridSize: number,
  size: number,
): void => {
  // Pad in local space before rotating so the outer corners survive the broad phase.
  const bounds = placementBounds({
    position: p.position,
    facingDeg: p.facingDeg,
    footprint: [p.footprint[0] + 2 * ROAD_MARGIN, p.footprint[1] + 2 * ROAD_MARGIN],
  });
  const grid = (v: number) => ((v + size / 2) * (gridSize - 1)) / size;
  const x0 = Math.max(0, Math.floor(grid(bounds.minX)));
  const x1 = Math.min(gridSize - 1, Math.ceil(grid(bounds.maxX)));
  const z0 = Math.max(0, Math.floor(grid(bounds.minZ)));
  const z1 = Math.min(gridSize - 1, Math.ceil(grid(bounds.maxZ)));
  for (let gz = z0; gz <= z1; gz += 1) {
    const wz = gridWorldCoord(gz, gridSize, size);
    for (let gx = x0; gx <= x1; gx += 1) {
      const wx = gridWorldCoord(gx, gridSize, size);
      if (!isPointInPlacement(p, wx, wz, ROAD_MARGIN)) continue;
      const index = gz * gridSize + gx;
      out.buildings[index] = 1;
      if (isPointInPlacement(p, wx, wz, ALIGNMENT_MARGIN)) out.tightBuildings[index] = 1;
    }
  }
};

const markFortCells = (
  out: BuildingMasks,
  s: Pick<WorldCompiledSettlement, 'village'>,
  gridSize: number,
  size: number,
): void => {
  for (const t of s.village?.fortification?.towers ?? []) {
    markPlacementCells(
      out,
      {
        position: [t.pos[0], t.baseY, t.pos[1]],
        facingDeg: 0,
        footprint: [t.radius * 2, t.radius * 2],
      },
      gridSize,
      size,
    );
  }
  for (const w of s.village?.fortification?.wallSegments ?? []) {
    const len = Math.hypot(w.end[0] - w.start[0], w.end[1] - w.start[1]);
    const yaw =
      ((Math.atan2(w.end[0] - w.start[0], w.end[1] - w.start[1]) * 180) / Math.PI + 360) % 360;
    markPlacementCells(
      out,
      {
        position: [(w.start[0] + w.end[0]) * 0.5, w.baseY, (w.start[1] + w.end[1]) * 0.5],
        facingDeg: yaw,
        footprint: [w.thickness, len],
      },
      gridSize,
      size,
    );
  }
};

/** Marks cells covered by any placed structure, tower, or wall segment. */
const markBuildingCells = (
  settlements: readonly {
    readonly placements: readonly PlacementBox[];
    readonly village?: WorldCompiledSettlement['village'];
  }[],
  gridSize: number,
  size: number,
): BuildingMasks => {
  const out = {
    buildings: new Uint8Array(gridSize * gridSize),
    tightBuildings: new Uint8Array(gridSize * gridSize),
  };
  for (const s of settlements) {
    for (const p of s.placements) markPlacementCells(out, p, gridSize, size);
    markFortCells(out, s, gridSize, size);
  }
  return out;
};

const visitDisk = (
  visit: (index: number) => void,
  wx: number,
  wz: number,
  rad: number,
  gridSize: number,
  size: number,
): void => {
  const half = size * 0.5;
  const cellSize = size / (gridSize - 1);
  const rCells = Math.ceil(rad / cellSize);
  const cx = Math.max(0, Math.min(gridSize - 1, Math.round((wx + half) / cellSize)));
  const cz = Math.max(0, Math.min(gridSize - 1, Math.round((wz + half) / cellSize)));
  for (let gz = Math.max(0, cz - rCells); gz <= Math.min(gridSize - 1, cz + rCells); gz += 1) {
    const z = gridWorldCoord(gz, gridSize, size);
    for (let gx = Math.max(0, cx - rCells); gx <= Math.min(gridSize - 1, cx + rCells); gx += 1) {
      const x = gridWorldCoord(gx, gridSize, size);
      if (Math.hypot(x - wx, z - wz) <= rad) visit(gz * gridSize + gx);
    }
  }
};

/** Rasterize once per network. Only exemptions overlapping a repeller survive routing. */
const createRoadRepulsion = (source: WorldSourceUnit, gridSize: number) => {
  const size = source.terrain.size;
  const empty = () => false;
  if (!source.pois.length && !source.caves.length && !source.landmarks.length) return () => empty;
  const mask = new Uint8Array(gridSize * gridSize);
  const mark = (index: number) => {
    mask[index] = 1;
  };
  for (const p of source.pois) visitDisk(mark, p.at[0], p.at[2], 1.5, gridSize, size);
  for (const c of source.caves)
    visitDisk(mark, c.entrance[0], c.entrance[2], c.radius + 2, gridSize, size);
  for (const l of source.landmarks) visitDisk(mark, l.at[0], l.at[1], 2, gridSize, size);
  const repelled = (index: number) => mask[index] === 1;
  return (waypoints: readonly Xz[]) => {
    const exempt = new Set<number>();
    const clear = (index: number) => {
      if (repelled(index)) exempt.add(index);
    };
    for (const [x, z] of waypoints) visitDisk(clear, x, z, 2.8, gridSize, size);
    return exempt.size ? (index: number) => repelled(index) && !exempt.has(index) : repelled;
  };
};

type Pt2 = readonly [number, number];

interface SwitchbackOpts {
  readonly waypoints: readonly Pt2[];
  readonly maxSlope: number;
  readonly roadWidth: number;
  readonly seaLevel: number;
  readonly heights: Float32Array;
  readonly riverMask: Float32Array;
  readonly waterLevel: Float32Array;
  readonly floodFloor?: Float32Array;
  readonly lockedPads: Uint8Array;
  readonly roadMask?: Float32Array;
  readonly blocked: (index: number) => boolean;
  readonly repelled: (index: number) => boolean;
  readonly nearOtherDeck: (x: number, z: number) => boolean;
  readonly zones?: readonly {
    readonly minX: number;
    readonly minZ: number;
    readonly maxX: number;
    readonly maxZ: number;
  }[];
  readonly gridSize: number;
  readonly size: number;
  readonly cellSize: number;
}

const isNearBridge = (p: Pt2, b: ResolvedBridgePlan): boolean => {
  const dx = p[0] - b.at[0];
  const dz = p[1] - b.at[1];
  const along = Math.abs(dx * b.direction[0] + dz * b.direction[1]);
  const across = Math.abs(-dx * b.direction[1] + dz * b.direction[0]);
  return along <= b.span * 0.5 + 2.5 && across <= b.width * 0.5 + 2.5;
};

const arcLength2d = (pts: readonly Pt2[]): number => {
  let sum = 0;
  for (let i = 1; i < pts.length; i += 1) {
    sum += Math.hypot(pts[i]![0] - pts[i - 1]![0], pts[i]![1] - pts[i - 1]![1]);
  }
  return sum;
};

const sampleSafeElev = (p: Pt2, opts: SwitchbackOpts): number => {
  const idx = worldGridIndex(opts, p[0], p[1]);
  const raw = sampleGridBilinear(opts.heights, opts.gridSize, opts.size, p[0], p[1]);
  const wet = isWaterCell(opts.heights, opts.waterLevel, opts.seaLevel, idx);
  if (wet) return raw;
  const wl = opts.waterLevel[idx]! > -1e5 ? opts.waterLevel[idx]! + 1.0 : -1e6;
  const floor = Math.max(opts.floodFloor?.[idx] ?? -1e6, wl, opts.seaLevel + 1.0);
  return Math.max(raw, floor);
};

const isCellClearForDetour = (
  x: number,
  z: number,
  maxBandY: number,
  plans: readonly ResolvedBridgePlan[],
  opts: SwitchbackOpts,
): boolean => {
  const lim = opts.size * 0.5 - 8;
  if (Math.abs(x) > lim || Math.abs(z) > lim) return false;
  if (plans.some((b) => isNearBridge([x, z], b))) return false;
  if (
    opts.zones?.some(
      (zn) => x >= zn.minX - 2 && x <= zn.maxX + 2 && z >= zn.minZ - 2 && z <= zn.maxZ + 2,
    )
  ) {
    return false;
  }
  const idx = worldGridIndex(opts, x, z);
  if (
    opts.blocked(idx) ||
    opts.lockedPads[idx] === 1 ||
    opts.repelled(idx) ||
    (opts.roadMask?.[idx] ?? 0) >= 0.5
  ) {
    return false;
  }
  if (isWaterCell(opts.heights, opts.waterLevel, opts.seaLevel, idx)) return false;
  if ((opts.floodFloor?.[idx] ?? -1e6) > maxBandY) return false;
  return opts.riverMask[idx]! < 0.08;
};

const isRoadBandClear = (
  px: number,
  pz: number,
  maxBandY: number,
  opts: SwitchbackOpts,
): boolean => {
  const radCells = Math.max(1, Math.ceil((opts.roadWidth * 0.45) / opts.cellSize));
  const half = opts.size * 0.5;
  const gx = Math.round((px + half) / opts.cellSize);
  const gz = Math.round((pz + half) / opts.cellSize);
  for (let dz = -radCells; dz <= radCells; dz += 1) {
    const nz = Math.max(0, Math.min(opts.gridSize - 1, gz + dz));
    const wz = gridWorldCoord(nz, opts.gridSize, opts.size);
    for (let dx = -radCells; dx <= radCells; dx += 1) {
      const nx = Math.max(0, Math.min(opts.gridSize - 1, gx + dx));
      const wx = gridWorldCoord(nx, opts.gridSize, opts.size);
      if (Math.hypot(wx - px, wz - pz) > opts.roadWidth * 0.45) continue;
      const nIdx = nz * opts.gridSize + nx;
      if (
        opts.blocked(nIdx) ||
        opts.lockedPads[nIdx] === 1 ||
        opts.repelled(nIdx) ||
        (opts.roadMask?.[nIdx] ?? 0) >= 0.5 ||
        isWaterCell(opts.heights, opts.waterLevel, opts.seaLevel, nIdx) ||
        (opts.floodFloor?.[nIdx] ?? -1e6) > maxBandY
      ) {
        return false;
      }
    }
  }
  return true;
};

type RouteBlocked = (point: Pt2, start: Pt2, end: Pt2) => boolean;

const isDetourStepClear = (
  pt: Pt2,
  startPt: Pt2,
  endPt: Pt2,
  endGuard: number,
  maxBandY: number,
  blocked: RouteBlocked,
  plans: readonly ResolvedBridgePlan[],
  opts: SwitchbackOpts,
): 'skip' | 'ok' | 'bad' => {
  const [px, pz] = pt;
  if (opts.nearOtherDeck(px, pz)) return 'bad';
  if (
    Math.hypot(px - startPt[0], pz - startPt[1]) < endGuard ||
    Math.hypot(px - endPt[0], pz - endPt[1]) < endGuard
  ) {
    return 'skip';
  }
  if (plans.some((b) => isNearBridge(pt, b))) return 'bad';
  if (!isCellClearForDetour(px, pz, maxBandY, plans, opts)) return 'bad';
  if (blocked(pt, startPt, endPt)) return 'bad';
  return isRoadBandClear(px, pz, maxBandY, opts) ? 'ok' : 'bad';
};

const scoreDetourPts = (
  cand: readonly Pt2[],
  yA: number,
  yB: number,
  blocked: RouteBlocked,
  plans: readonly ResolvedBridgePlan[],
  opts: SwitchbackOpts,
): number | null => {
  const endGuard = opts.roadWidth * 0.8 + 2.5;
  const maxBandY = Math.max(yA, yB) + 2.5;
  const [startPt, endPt] = [cand[0]!, cand[cand.length - 1]!];
  let [maxDev, lockedPen] = [0, 0];
  for (let i = 1; i < cand.length - 1; i += 1) {
    const status = isDetourStepClear(
      cand[i]!,
      startPt,
      endPt,
      endGuard,
      maxBandY,
      blocked,
      plans,
      opts,
    );
    if (status === 'bad') return null;
    if (status === 'skip') continue;
    const [px, pz] = cand[i]!;
    const yCur = sampleSafeElev(cand[i]!, opts);
    if (opts.lockedPads[worldGridIndex(opts, px, pz)] === 1) lockedPen += 25;
    maxDev = Math.max(maxDev, Math.abs(yCur - (yA + (yB - yA) * (i / (cand.length - 1)))));
  }
  return maxDev + lockedPen;
};

const buildBentCandidate = (
  span: readonly Pt2[],
  nx: number,
  nz: number,
  waves: number,
  amp: number,
): Pt2[] => {
  const n = span.length - 1;
  return span.map((p, i) => {
    if (i === 0 || i === n) return p;
    const t = i / n;
    const s = Math.sin(Math.PI * t);
    const off = amp * s * s * Math.sin(waves * Math.PI * t);
    return [p[0] + nx * off, p[1] + nz * off] as const;
  });
};

const buildChordCurve = (
  span: readonly Pt2[],
  nx: number,
  nz: number,
  waves: number,
  amp: number,
  oneSided = false,
): Pt2[] => {
  const [a, b] = [span[0]!, span[span.length - 1]!];
  const n = Math.max(
    span.length - 1,
    Math.ceil((Math.hypot(b[0] - a[0], b[1] - a[1]) + Math.abs(amp) * 2.8) / 1.25),
  );
  const out: Pt2[] = [a];
  for (let i = 1; i < n; i += 1) {
    const t = i / n;
    const s = Math.sin(Math.PI * t);
    const wave =
      oneSided && waves >= 3
        ? 0.5 - 0.5 * Math.cos(2 * waves * Math.PI * t)
        : oneSided
          ? 0.55 - 0.45 * Math.cos(2 * waves * Math.PI * t)
          : Math.sin(waves * Math.PI * t);
    const off = amp * (oneSided && waves >= 3 ? s : s * s) * wave;
    out.push([a[0] + (b[0] - a[0]) * t + nx * off, a[1] + (b[1] - a[1]) * t + nz * off]);
  }
  out.push(b);
  return out;
};

const resolveAmpConfig = (
  chord: number,
  maxSlope: number,
): { readonly maxAmp: number; readonly amps: readonly number[] } => {
  if (maxSlope > 0.3) {
    return {
      maxAmp: Math.max(18, chord * 0.95),
      amps: [6, 10, 14, 16, 18, 22, 28, 36, 44],
    };
  }
  if (maxSlope < 0.3) {
    return {
      maxAmp: Math.max(56, Math.min(80, chord * 2.6)),
      amps: [6, 10, 14, 18, 22, 28, 34, 40, 44, 47, 50, 53, 56, 62, 70, 80],
    };
  }
  return { maxAmp: 44, amps: [6, 10, 14, 16, 18, 22, 28, 36, 44] };
};

const buildAmpCandidates = (
  span: readonly Pt2[],
  nx: number,
  nz: number,
  waves: number,
  amp: number,
  maxSlope: number,
): readonly Pt2[][] => {
  if (maxSlope > 0.3) {
    return [
      buildChordCurve(span, nx, nz, waves, amp),
      buildBentCandidate(span, nx, nz, waves, amp),
    ];
  }
  if (maxSlope === 0.3) return [buildBentCandidate(span, nx, nz, waves, amp)];
  if (waves >= 3) return [buildChordCurve(span, nx, nz, waves, amp, true)];
  const base = [
    buildBentCandidate(span, nx, nz, waves, amp),
    buildChordCurve(span, nx, nz, waves, amp),
  ];
  return waves === 2 ? [...base, buildChordCurve(span, nx, nz, waves, amp, true)] : base;
};

const pickAmpCandidate = (
  span: readonly Pt2[],
  nx: number,
  nz: number,
  waves: number,
  neededLen: number,
  yA: number,
  yB: number,
  blocked: RouteBlocked,
  plans: readonly ResolvedBridgePlan[],
  opts: SwitchbackOpts,
): { readonly cand: readonly Pt2[]; readonly score: number } | null => {
  const [a, b] = [span[0]!, span[span.length - 1]!];
  const { maxAmp, amps } = resolveAmpConfig(Math.hypot(b[0] - a[0], b[1] - a[1]), opts.maxSlope);
  for (const amp of amps) {
    if (amp > maxAmp) break;
    for (const cand of buildAmpCandidates(span, nx, nz, waves, amp, opts.maxSlope)) {
      if (arcLength2d(cand) < neededLen) continue;
      const score = scoreDetourPts(cand, yA, yB, blocked, plans, opts);
      if (score !== null) return { cand, score };
    }
  }
  return null;
};

const searchWaves = (
  span: readonly Pt2[],
  neededLen: number,
  yA: number,
  yB: number,
  blocked: RouteBlocked,
  plans: readonly ResolvedBridgePlan[],
  opts: SwitchbackOpts,
  waveList: readonly number[],
): readonly Pt2[] | null => {
  const [a, b] = [span[0]!, span[span.length - 1]!];
  const chord = Math.hypot(b[0] - a[0], b[1] - a[1]) || 1;
  const [ux, uz] = [-(b[1] - a[1]) / chord, (b[0] - a[0]) / chord];
  let bestSpan: readonly Pt2[] | null = null;
  let bestScore = Infinity;
  for (const waves of waveList) {
    for (const sign of [1, -1]) {
      const pick = pickAmpCandidate(
        span,
        ux * sign,
        uz * sign,
        waves,
        neededLen,
        yA,
        yB,
        blocked,
        plans,
        opts,
      );
      if (pick && pick.score < bestScore) {
        bestScore = pick.score;
        bestSpan = pick.cand;
      }
    }
  }
  return bestSpan;
};

/** Selects the lowest-deviation dry S-curve or switchback detour meeting `neededLen`. */
const pickGentleDetour = (
  span: readonly Pt2[],
  neededLen: number,
  yA: number,
  yB: number,
  blocked: RouteBlocked,
  plans: readonly ResolvedBridgePlan[],
  opts: SwitchbackOpts,
): readonly Pt2[] =>
  searchWaves(span, neededLen, yA, yB, blocked, plans, opts, [1, 2]) ??
  (opts.maxSlope < 0.3 ? searchWaves(span, neededLen, yA, yB, blocked, plans, opts, [3]) : null) ??
  span;

const isGateCliffUnlocked = (
  p: Pt2,
  pts: readonly Pt2[],
  opts: SwitchbackOpts,
  firstEndY: number,
  lastEndY: number,
): boolean => {
  if (opts.maxSlope <= 0.3) return false;
  const curY = sampleSafeElev(p, opts);
  const nearFirst =
    Math.hypot(p[0] - pts[0]![0], p[1] - pts[0]![1]) <= 6.5 && Math.abs(curY - firstEndY) > 1.5;
  const nearLast =
    Math.hypot(p[0] - pts[pts.length - 1]![0], p[1] - pts[pts.length - 1]![1]) <= 6.5 &&
    Math.abs(curY - lastEndY) > 1.5;
  return nearFirst || nearLast;
};

const buildAnchorMask = (
  pts: readonly Pt2[],
  plans: readonly ResolvedBridgePlan[],
  opts: SwitchbackOpts,
  route: RouteIndex,
): boolean[] => {
  const firstEndY = sampleSafeElev(pts[0]!, opts);
  const lastEndY = sampleSafeElev(pts[pts.length - 1]!, opts);
  return pts.map((p, i) => {
    if (i === 0 || i === pts.length - 1) return true;
    const idx = worldGridIndex(opts, p[0], p[1]);
    if (opts.lockedPads[idx] === 1) {
      return opts.blocked(idx) || !isGateCliffUnlocked(p, pts, opts, firstEndY, lastEndY);
    }
    if (isWaterCell(opts.heights, opts.waterLevel, opts.seaLevel, idx)) return true;
    if (opts.riverMask[idx]! >= 0.08 || plans.some((b) => isNearBridge(p, b))) return true;
    return route.anchored(p, i);
  });
};

const findSlopeBottleNeckAnchor = (
  pts2d: readonly Pt2[],
  i: number,
  j: number,
  limitSlope: number,
  opts: SwitchbackOpts,
): number => {
  if (opts.maxSlope <= 0.3 || j - i < 10) return j;
  const yB = sampleSafeElev(pts2d[j]!, opts);
  let [bestK, bestExcess, remLen] = [j, 0, 0];
  for (let k = j - 1; k > i + 2; k -= 1) {
    remLen += Math.hypot(pts2d[k + 1]![0] - pts2d[k]![0], pts2d[k + 1]![1] - pts2d[k]![1]);
    const chordK = Math.hypot(pts2d[j]![0] - pts2d[k]![0], pts2d[j]![1] - pts2d[k]![1]);
    if (remLen < 12 || chordK < 14) continue;
    const excess = Math.abs(yB - sampleSafeElev(pts2d[k]!, opts)) / remLen - limitSlope;
    if (excess > bestExcess) {
      bestExcess = excess;
      bestK = k;
    }
  }
  return bestK;
};

const findStraightSubSpanEnd = (span: readonly Pt2[]): number => {
  let bestIdx = Math.floor(span.length * 0.5);
  let bestChord = 0;
  for (let m = Math.floor(span.length * 0.35); m <= Math.floor(span.length * 0.72); m += 1) {
    const chord = Math.hypot(span[m]![0] - span[0]![0], span[m]![1] - span[0]![1]);
    if (chord > bestChord) {
      bestChord = chord;
      bestIdx = m;
    }
  }
  return bestIdx;
};

const sampleDeckEndElev = (
  pt: Pt2,
  raw: number,
  plans: readonly ResolvedBridgePlan[],
  opts: SwitchbackOpts,
): number => {
  const hit = plans.find((pl) => isNearBridge(pt, pl));
  if (!hit) return raw;
  const dot = (pt[0] - hit.at[0]) * hit.direction[0] + (pt[1] - hit.at[1]) * hit.direction[1];
  const half = hit.span * 0.5 * (dot >= 0 ? 1 : -1);
  return sampleSafeElev(
    [hit.at[0] + hit.direction[0] * half, hit.at[1] + hit.direction[1] * half],
    opts,
  );
};

const anchorSpanElevs = (
  a: Pt2,
  b: Pt2,
  plans: readonly ResolvedBridgePlan[],
  opts: SwitchbackOpts,
): readonly [number, number] => {
  const [rawA, rawB] = [sampleSafeElev(a, opts), sampleSafeElev(b, opts)];
  const [da, db] = [
    sampleDeckEndElev(a, rawA, plans, opts),
    sampleDeckEndElev(b, rawB, plans, opts),
  ];
  return Math.abs(db - da) > Math.abs(rawB - rawA) ? [da, db] : [rawA, rawB];
};

interface DetourSearch {
  readonly targetSlope: number;
  readonly goalSlope: number;
  readonly plans: readonly ResolvedBridgePlan[];
  readonly opts: SwitchbackOpts;
  readonly route: RouteIndex;
}

const measureSpan = (pts: readonly Pt2[], i: number, j: number, search: DetourSearch) => {
  const span = pts.slice(i, j + 1);
  const len = arcLength2d(span);
  const [yStart, yEnd] = anchorSpanElevs(pts[i]!, pts[j]!, search.plans, search.opts);
  return { span, i, j, len, yStart, yEnd, dy: Math.abs(yEnd - yStart) };
};

const lengthenSteepSpan = (
  measured: ReturnType<typeof measureSpan>,
  dy: number,
  search: DetourSearch,
): readonly Pt2[] => {
  const { span, i, j, len, yStart, yEnd } = measured;
  const { targetSlope, goalSlope, plans, opts, route } = search;
  const others = route.excluding(i, j);
  const fullGoal = pickGentleDetour(span, dy / goalSlope, yStart, yEnd, others, plans, opts);
  if (fullGoal !== span || opts.maxSlope === 0.3) return fullGoal;
  const full = pickGentleDetour(span, dy / targetSlope, yStart, yEnd, others, plans, opts);
  if (full !== span || opts.maxSlope <= 0.3) return full;
  const m = findStraightSubSpanEnd(span);
  if (m < 5 || len >= dy / (opts.maxSlope * 0.96)) return span;
  const sub = span.slice(0, m + 1);
  const subLen = arcLength2d(sub);
  const extraNeed = dy / targetSlope - (len - subLen);
  const subOthers = route.excluding(i, j, i + m + 6);
  const bent = pickGentleDetour(
    sub,
    Math.max(subLen + 4, extraNeed),
    sampleSafeElev(sub[0]!, opts),
    sampleSafeElev(sub[sub.length - 1]!, opts),
    subOthers,
    plans,
    opts,
  );
  return bent === sub ? span : [...bent, ...span.slice(m + 1)];
};

const tryLengthenSuffix = (
  pts2d: readonly Pt2[],
  start: number,
  end: number,
  search: DetourSearch,
): boolean => {
  const { targetSlope, goalSlope, plans, opts, route } = search;
  if (end - start < 4) return false;
  const sub = pts2d.slice(start, end + 1);
  const subLen = arcLength2d(sub);
  if (subLen < 4) return false;
  const [yA, yB] = [sampleSafeElev(sub[0]!, opts), sampleSafeElev(sub[sub.length - 1]!, opts)];
  const dy = Math.max(Math.abs(yB - yA), subLen * targetSlope * 1.15);
  const others = route.excluding(start, end);
  return (
    pickGentleDetour(sub, dy / goalSlope, yA, yB, others, plans, opts) !== sub ||
    pickGentleDetour(sub, dy / targetSlope, yA, yB, others, plans, opts) !== sub
  );
};

const pickSteepSplit = (
  split: number,
  pts2d: readonly Pt2[],
  i: number,
  j: number,
  search: DetourSearch,
): number => {
  for (const k of [split, Math.floor((i + split) * 0.5)]) {
    if (k > i && tryLengthenSuffix(pts2d, k, j, search)) {
      return k;
    }
  }
  return j;
};

const appendGentleSpan = (
  pts2d: readonly Pt2[],
  i: number,
  anchors: readonly boolean[],
  search: DetourSearch,
  out: Pt2[],
): number => {
  const { opts, targetSlope } = search;
  let j = i + 1;
  while (j < pts2d.length - 1 && !anchors[j]) j += 1;
  let measured = measureSpan(pts2d, i, j, search);
  let forceDetour = false;
  if (measured.len > 0 && measured.dy / measured.len <= targetSlope) {
    const split = findSlopeBottleNeckAnchor(pts2d, i, j, opts.maxSlope * 1.02, opts);
    if (split < j) {
      const next = pickSteepSplit(split, pts2d, i, j, search);
      forceDetour = next === j;
      if (!forceDetour) measured = measureSpan(pts2d, i, next, search);
    }
  }
  const { span, len, dy } = measured;
  const effDy = forceDetour ? Math.max(dy, len * targetSlope * 1.2) : dy;
  let samples: readonly Pt2[] = span;
  if (measured.j - i >= 4 && len >= 4 && effDy / len > targetSlope) {
    const bent = lengthenSteepSpan(measured, effDy, search);
    if (bent !== span) samples = resampleByArcLength2d(bent, Math.max(1, opts.cellSize));
  }
  out.push(...samples.slice(1));
  return measured.j;
};

/** Lengthens over-steep overland spans between locked portals/bridges via dry S-curve switchbacks. */
const ensureGentleSpans = (
  pts2d: readonly Pt2[],
  plans: readonly ResolvedBridgePlan[],
  opts: SwitchbackOpts,
): readonly Pt2[] => {
  if (pts2d.length < 6) return pts2d;
  const route = indexRoute(pts2d, opts);
  const anchors = buildAnchorMask(pts2d, plans, opts, route);
  const out: Pt2[] = [pts2d[0]!];
  const targetSlope = Math.max(0.05, opts.maxSlope * 0.94);
  const goalSlope = Math.max(0.045, opts.maxSlope * 0.8);
  const search = { opts, plans, route, targetSlope, goalSlope };
  let i = 0;
  while (i < pts2d.length - 1) {
    i = appendGentleSpan(pts2d, i, anchors, search, out);
    route.accept(out);
  }
  return out;
};

const JUNCTION_MIN_BIN_SPAN_M = 8;

const SPATIAL_QUERY_EPS_M = 1e-6;

interface RoadPath2d {
  readonly pts2d: readonly Xz[];
  readonly width: number;
  readonly grade: boolean;
}

interface JunctionPt {
  readonly x: number;
  readonly z: number;
  readonly rad: number;
}

interface JunctionSample {
  readonly pathIndex: number;
  readonly width: number;
  readonly x: number;
  readonly z: number;
}

const isGradedRoad = (path: RoadPath2d): boolean => path.grade && path.pts2d.length > 4;

const junctionReach = (width: number): number => width * 0.85;

/** Every graded sample lands in one bin of a reach-sized tier: O(samples) insertion for any width. */
const indexRoadSamples = (paths: readonly RoadPath2d[]): WorldReachTieredBins<JunctionSample> => {
  const index = new WorldReachTieredBins<JunctionSample>(JUNCTION_MIN_BIN_SPAN_M);
  for (let j = 0; j < paths.length; j += 1) {
    const path = paths[j]!;
    if (!isGradedRoad(path)) continue;
    const reach = junctionReach(path.width);
    for (let i = 2; i < path.pts2d.length - 2; i += 2) {
      const pt = path.pts2d[i]!;
      index.add(pt[0], pt[1], reach, { pathIndex: j, width: path.width, x: pt[0], z: pt[1] });
    }
  }
  return index;
};

/** Groups a path's samples by tier bin so each occupied bin queries its neighbourhood once. */
const groupSamplesByBin = (path: RoadPath2d, span: number): Map<string, Xz[]> => {
  const groups = new Map<string, Xz[]>();
  for (let i = 2; i < path.pts2d.length - 2; i += 2) {
    const pt = path.pts2d[i]!;
    const key = `${Math.floor(pt[0] / span)},${Math.floor(pt[1] / span)}`;
    const group = groups.get(key);
    if (group) group.push(pt);
    else groups.set(key, [pt]);
  }
  return groups;
};

const groupQueryBounds = (group: readonly Xz[], pad: number): WorldXzBounds => {
  let minX = Infinity;
  let maxX = -Infinity;
  let minZ = Infinity;
  let maxZ = -Infinity;
  for (const pt of group) {
    minX = Math.min(minX, pt[0]);
    maxX = Math.max(maxX, pt[0]);
    minZ = Math.min(minZ, pt[1]);
    maxZ = Math.max(maxZ, pt[1]);
  }
  return { minX: minX - pad, maxX: maxX + pad, minZ: minZ - pad, maxZ: maxZ + pad };
};

const collectGroupPartners = (
  partners: Map<number, Set<number>>,
  index: WorldReachTieredBins<JunctionSample>,
  span: number,
  group: readonly Xz[],
  pathIndex: number,
  width: number,
): void => {
  const bounds = groupQueryBounds(group, span + SPATIAL_QUERY_EPS_M);
  for (const pb of index.queryTier(span, bounds)) {
    if (pb.pathIndex === pathIndex) continue;
    const lo = Math.min(pathIndex, pb.pathIndex);
    const hi = Math.max(pathIndex, pb.pathIndex);
    let set = partners.get(lo);
    if (set?.has(hi)) continue;
    const hitDist = junctionReach(Math.max(width, pb.width));
    if (!group.some((pa) => Math.hypot(pa[0] - pb.x, pa[1] - pb.z) <= hitDist)) continue;
    if (!set) {
      set = new Set();
      partners.set(lo, set);
    }
    set.add(hi);
  }
};

/**
 * Finds unordered path pairs with any sample pair within max(width) * 0.85. A pair is discovered
 * from its narrower (or equal) tier side: that path queries every tier at least as wide as its
 * own, and each tier span bounds both reaches, so a padded neighbourhood is exact and bounded.
 */
const collectPartnerPaths = (
  paths: readonly RoadPath2d[],
  index: WorldReachTieredBins<JunctionSample>,
): ReadonlyMap<number, ReadonlySet<number>> => {
  const partners = new Map<number, Set<number>>();
  for (let i = 0; i < paths.length; i += 1) {
    const path = paths[i]!;
    if (!isGradedRoad(path)) continue;
    for (const span of index.spansFrom(junctionReach(path.width))) {
      for (const group of groupSamplesByBin(path, span).values()) {
        collectGroupPartners(partners, index, span, group, i, path.width);
      }
    }
  }
  return partners;
};

const appendPairJunctions = (pathA: RoadPath2d, pathB: RoadPath2d, joints: JunctionPt[]): void => {
  const rad = Math.max(pathA.width, pathB.width);
  const hitDist = junctionReach(rad);
  const queryPad = hitDist + SPATIAL_QUERY_EPS_M;
  const bBins = new WorldSpatialBins<Xz>(Math.max(JUNCTION_MIN_BIN_SPAN_M, hitDist));
  for (let ib = 2; ib < pathB.pts2d.length - 2; ib += 2) {
    const pb = pathB.pts2d[ib]!;
    bBins.addPoint(pb[0], pb[1], pb);
  }
  for (let ia = 2; ia < pathA.pts2d.length - 2; ia += 2) {
    const pa = pathA.pts2d[ia]!;
    // Legacy order: the first B sample (by index) within reach wins for this A sample.
    const pb = bBins.findFirst(
      {
        minX: pa[0] - queryPad,
        maxX: pa[0] + queryPad,
        minZ: pa[1] - queryPad,
        maxZ: pa[1] + queryPad,
      },
      (b) => Math.hypot(pa[0] - b[0], pa[1] - b[1]) <= hitDist,
    );
    if (!pb) continue;
    const hit: JunctionPt = { x: (pa[0] + pb[0]) * 0.5, z: (pa[1] + pb[1]) * 0.5, rad };
    if (!joints.some((k) => Math.hypot(k.x - hit.x, k.z - hit.z) < Math.max(8, k.rad + rad + 6))) {
      joints.push(hit);
    }
  }
};

const collectJunctionPoints = (paths: readonly RoadPath2d[]): readonly JunctionPt[] => {
  let gradedCount = 0;
  for (const path of paths) {
    if (isGradedRoad(path)) gradedCount += 1;
  }
  if (gradedCount < 2) return [];

  const partners = collectPartnerPaths(paths, indexRoadSamples(paths));
  const joints: JunctionPt[] = [];
  for (const i of [...partners.keys()].sort((a, b) => a - b)) {
    for (const j of [...partners.get(i)!].sort((a, b) => a - b)) {
      appendPairJunctions(paths[i]!, paths[j]!, joints);
    }
  }
  return joints;
};

const stampPlateauDisk = (
  jt: JunctionPt,
  heights: Float32Array,
  waterLevel: Float32Array,
  riverMask: Float32Array,
  floodFloor: Float32Array | undefined,
  lockedPads: Uint8Array,
  gridSize: number,
  size: number,
  cellSize: number,
  seaLevel: number,
): void => {
  const cIdx = worldGridIndex({ gridSize, size, cellSize }, jt.x, jt.z);
  if (
    riverMask[cIdx]! >= 0.15 ||
    waterLevel[cIdx]! > heights[cIdx]! + 0.05 ||
    heights[cIdx]! <= seaLevel
  ) {
    return;
  }
  const jy = Math.max(
    floodFloorAt(floodFloor, cIdx, seaLevel),
    sampleGridBilinear(heights, gridSize, size, jt.x, jt.z),
  );
  const half = size * 0.5;
  const rc = Math.ceil(jt.rad / cellSize);
  const cx = Math.max(0, Math.min(gridSize - 1, Math.round((jt.x + half) / cellSize)));
  const cz = Math.max(0, Math.min(gridSize - 1, Math.round((jt.z + half) / cellSize)));
  for (let gz = Math.max(0, cz - rc); gz <= Math.min(gridSize - 1, cz + rc); gz += 1) {
    const wz = gridWorldCoord(gz, gridSize, size);
    for (let gx = Math.max(0, cx - rc); gx <= Math.min(gridSize - 1, cx + rc); gx += 1) {
      const wx = gridWorldCoord(gx, gridSize, size);
      if (Math.hypot(wx - jt.x, wz - jt.z) > jt.rad) continue;
      const idx = gz * gridSize + gx;
      if (riverMask[idx]! >= 0.15 || waterLevel[idx]! > heights[idx]! + 0.05 || lockedPads[idx]) {
        continue;
      }
      heights[idx] = jy;
      lockedPads[idx] = 1;
    }
  }
};

/** Flattens & locks horizontal plateaus at non-ferry road-road intersections before vertical grading. */
const lockJunctionPlateaus = (
  paths: readonly RoadPath2d[],
  heights: Float32Array,
  waterLevel: Float32Array,
  riverMask: Float32Array,
  floodFloor: Float32Array | undefined,
  lockedPads: Uint8Array,
  gridSize: number,
  size: number,
  cellSize: number,
  seaLevel: number,
): void => {
  const joints = collectJunctionPoints(paths);
  for (const jt of joints) {
    stampPlateauDisk(
      jt,
      heights,
      waterLevel,
      riverMask,
      floodFloor,
      lockedPads,
      gridSize,
      size,
      cellSize,
      seaLevel,
    );
  }
};

const PLACEMENT_BIN_M = 16;

/** Fails when placement aliases duplicate within a settlement or footprints overlap / leave bounds. */
export const assertPlacementLayout = (
  all: readonly {
    readonly placement: WorldCompiledPlacement;
    readonly span: SourceSpan;
  }[],
  size: number,
  file: string,
): void => {
  const seenAliases = new Set<string>();
  const prior = new WorldSpatialBins<{
    readonly bounds: WorldXzBounds;
    readonly placement: WorldCompiledPlacement;
  }>(PLACEMENT_BIN_M);
  for (const a of all) {
    const aliasKey = `${a.placement.settlement}\0${a.placement.alias}`;
    if (seenAliases.has(aliasKey)) {
      failWorldLayout(
        file,
        a.span,
        `unique placement alias in ${a.placement.settlement}`,
        a.placement.alias,
      );
    }
    seenAliases.add(aliasKey);
    const outside = placementCorners(a.placement).find(
      ([x, z]) => !isInsideWorldSquare(x, z, size),
    );
    if (outside) {
      failWorldBounds(
        file,
        a.span,
        `place ${a.placement.alias} footprint inside the ${size}m terrain square`,
        `corner (${outside[0].toFixed(2)}, ${outside[1].toFixed(2)})`,
      );
    }
    const bounds = placementBounds(a.placement);
    const b = prior.findFirst(
      bounds,
      (candidate) =>
        boundsOverlap(bounds, candidate.bounds) &&
        placementsOverlap(a.placement, candidate.placement),
    );
    if (b) {
      failWorldLayout(
        file,
        a.span,
        `place ${a.placement.alias} clear of ${b.placement.settlement}.${b.placement.alias}`,
        `overlapping ${a.placement.footprint[0]}x${a.placement.footprint[1]} and ${b.placement.footprint[0]}x${b.placement.footprint[1]} footprints`,
      );
    }
    prior.add(bounds, { bounds, placement: a.placement });
  }
};

const anchorTheme = (
  refs: readonly WorldWaypointRef[],
  settlements: ReadonlyMap<string, WorldCompiledSettlement>,
): SettlementTheme | undefined => {
  for (const r of refs) {
    if (r.kind !== 'anchor') continue;
    const reg = settlements.get(r.name)?.theme;
    if (reg) return reg;
  }
  return undefined;
};

interface RoutingContext extends RoadCompileCtx {
  readonly buildingAt: ReturnType<typeof indexRoadBuildings>;
  readonly route: ReturnType<typeof createRoadRouter>;
  readonly repulsion: ReturnType<typeof createRoadRepulsion>;
}

const resolveEntryPath = (
  ctx: RoutingContext,
  entry: RoadPath,
  waypoints: readonly Xz[],
  estimate: ReturnType<typeof createRoadBudget>,
) => {
  const { item } = entry;
  const { kind, grade } = roadTraits(entry);
  const bridges = ctx.bridges.owned(item.name);
  const bridgeReach = indexBridgeReach(bridges);
  const plan = (points: readonly Xz[]) => {
    const repelled = ctx.repulsion(points);
    const blocked = routeBlocker(ctx, item, points);
    const spline = ctx.route({
      ...buildRouteOpts(ctx, entry, points, bridges.length, blocked, repelled),
      bridgeReach,
    });
    if (!spline)
      return failWorldLayout(
        ctx.file,
        item.span,
        `clear path for ${kind} ${item.name}`,
        `unreachable waypoints ${points.map((p) => p.join(', ')).join(' to ')}`,
      );
    return { waypoints: points, ...spline, repelled, blocked };
  };
  const first = plan(waypoints);
  const adjusted = grade ? insertMissedBridgeWaypoints(first, waypoints, bridges) : null;
  if (!adjusted) return first;
  estimate(entry, adjusted, 'waypoints');
  assertWaypointsClearOfBuildings(item, adjusted, ctx.buildingAt, ctx.file);
  return plan(adjusted);
};

type PreparationContext = Omit<RoutingContext, 'bridges'>;

const prepareEntry = (ctx: PreparationContext, item: RoadItem) => {
  const refs = [item.from, ...item.through, item.to];
  const theme = ctx.profiles.themes.road(item.surface) ?? anchorTheme(refs, ctx.settlements);
  const { grade } = roadTraits({ item, theme });
  const initWaypoints = resolveRoadWaypoints(refs, item.name, ctx.regions, ctx.settlements, !grade);
  assertWaypointsClearOfBuildings(item, initWaypoints, ctx.buildingAt, ctx.file);
  return {
    item,
    theme,
    waypoints: initWaypoints,
    width: item.width,
    grade,
  };
};

// The parser stores roads and routes separately. Merge their source positions for
// diagnostics while retaining roads-first order for routing, grading and output.
const prepareNetwork = (ctx: PreparationContext, estimate: ReturnType<typeof createRoadBudget>) => {
  const { roads, routes } = ctx.source;
  const entries: ReturnType<typeof prepareEntry>[] = [];
  let i = 0,
    j = 0;
  while (i < roads.length || j < routes.length) {
    const road = roads[i],
      route = routes[j];
    const nextRoad = road && (!route || road.span.start.offset <= route.span.start.offset);
    const entry = prepareEntry(ctx, nextRoad ? roads[i++]! : routes[j++]!);
    estimate(entry, entry.waypoints, 'waypoints');
    entries[nextRoad ? i - 1 : roads.length + j - 1] = entry;
  }
  return entries;
};

const routeNetwork = (base: PreparationContext) => {
  const { source, gridSize, cellSize, file } = base;
  const grid = { size: source.terrain.size, gridSize, cellSize };
  const estimate = createRoadBudget(grid, file);
  const resolved = createRoadBudget(grid, file);
  const entries = prepareNetwork(base, estimate);
  const ctx = { ...base, bridges: indexRoadBridges(source, gridSize, base.profiles, base.file) };
  for (const { item } of entries)
    ctx.bridges.reserveEstimate(item, file, ctx.bridges.owned(item.name));
  const routed = entries.map((entry) => {
    const path = resolveEntryPath(ctx, entry, entry.waypoints, estimate);
    resolved(entry, path.pts2d, 'resolved');
    return { ...entry, ...path };
  });
  return { ctx, routed };
};

const buildRoadCompileCtx = (
  source: WorldSourceUnit,
  settlements: readonly WorldCompiledSettlement[],
  lockedPads: Uint8Array,
  heights: Float32Array,
  roadMask: Float32Array,
  roadSurface: Uint8Array,
  water: RoadWater,
  gridSize: number,
  cellSize: number,
  file: string,
  profiles: RoadCompileCtx['profiles'],
  caves: readonly WorldCompiledCave[],
): PreparationContext => ({
  profiles,
  buildingAt: indexRoadBuildings(settlements),
  route: createRoadRouter(gridSize),
  repulsion: createRoadRepulsion(source, gridSize),
  source,
  regions: new Map<string, Xz>(source.regions.map((r) => [r.name, r.at])),
  settlements: new Map(settlements.map((s) => [s.name, s])),
  ...markBuildingCells(settlements, gridSize, source.terrain.size),
  heights,
  roadMask,
  roadSurface,
  water,
  lockedPads,
  gridSize,
  cellSize,
  file,
  caveTunnels: buildCaveTunnelShortcuts(caves),
});

export const hasRoadNetwork = (source: WorldSourceUnit): boolean =>
  source.roads.length > 0 || source.routes.length > 0;

/** Routes paths to Gate Portals, locks junctions, synthesizes crossings, and 3-band grades roads. */
export const compileRoadNetwork = (
  source: WorldSourceUnit,
  settlements: readonly WorldCompiledSettlement[],
  lockedPads: Uint8Array,
  heights: Float32Array,
  roadMask: Float32Array,
  roadSurface: Uint8Array,
  water: RoadWater,
  gridSize: number,
  cellSize: number,
  file: string,
  profiles: RoadCompileCtx['profiles'],
  caves: readonly WorldCompiledCave[] = [],
): {
  readonly roads: readonly WorldCompiledRoad[];
  readonly bridgePlans: readonly ResolvedBridgePlan[];
  readonly approaches: ReadonlyMap<string, ApproachConstraints>;
} => {
  const approaches = new Map<string, ApproachConstraints>();
  if (!hasRoadNetwork(source)) return { roads: [], bridgePlans: [], approaches };
  const base = buildRoadCompileCtx(
    source,
    settlements,
    lockedPads,
    heights,
    roadMask,
    roadSurface,
    water,
    gridSize,
    cellSize,
    file,
    profiles,
    caves,
  );
  const { ctx, routed } = routeNetwork(base);
  lockJunctionPlateaus(
    routed,
    heights,
    water.waterLevel,
    water.riverMask,
    water.floodFloor,
    lockedPads,
    gridSize,
    source.terrain.size,
    cellSize,
    source.terrain.seaLevel,
  );
  const bridgePlans: ResolvedBridgePlan[] = [];
  // Bank locks guide initial grading only. Connected decks can later raise those banks.
  const grading = { ...ctx, lockedPads: lockedPads.slice() };
  const roads = routed.map((entry) =>
    gradeSingleRoutedEntry(grading, entry, bridgePlans, approaches, lockedPads),
  );
  return { roads, bridgePlans, approaches };
};
