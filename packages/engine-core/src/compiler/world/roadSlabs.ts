import { compareText } from '@ashfox/internal-contracts';
import { roadSlabReach, slabBounds } from './roadRaster';
import { resolveRoadColumnTile, roadSurfaceAt } from './roadSurface';
import { createLazyValue } from '../../lazy';
import type { CardinalFacing } from '../../project/structure/contract';
import { bridgeDeckHeightAt, findBridgeDeckAt, deckCandidates } from './bridgeDeck';
import type {
  WorldCompiledBridge,
  WorldCompiledCave,
  WorldCompiledRoad,
  WorldCompiledSettlement,
  WorldHeightfield,
  WorldZ3BlockColumn,
  WorldZ3TileRole,
  WorldZ3VoxelBlock,
  WorldZ3VoxelStep,
} from './contract';
import { growPlacementBox } from './siteGeometry';
import { radiusBounds, WorldBoundsIndex } from './spatialBins';
import { distPointToSeg, isPointInPlacement, placementBounds } from './footprint';
import { sampleVoxelColumnElevation } from './noise';
import { sampleRoadTunnelFloorAt } from './tunnelRoute';
import {
  CLEARANCE_STEP,
  isCorridorHardProtected,
  markCorridorClearanceCell,
} from './corridorClearance';

export interface RoadSlabsInput {
  readonly settlements: readonly WorldCompiledSettlement[];
  readonly bridges: readonly WorldCompiledBridge[];
  readonly roads: readonly WorldCompiledRoad[];
  readonly caves?: readonly WorldCompiledCave[];
  readonly heights: Float32Array;
  readonly roadMask: Float32Array;
  readonly roadSurface: Uint8Array;
  readonly roadTiles?: WorldHeightfield['roadTiles'];
  readonly roadBindings: import('./biomeProfiles').RoadBindings;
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
  readonly dist: number;
}

const OWNER_TIE_EPS = 1e-6;

const CARDINAL_STEPS: readonly (readonly [number, number])[] = [
  [1, 0],
  [-1, 0],
  [0, 1],
  [0, -1],
];
const NEIGHBOR_8_STEPS: readonly (readonly [number, number])[] = [
  ...CARDINAL_STEPS,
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
  return (
    Math.max(0, Math.min(maxG, Math.round((wz + half) / cellSize))) * input.gridSize +
    Math.max(0, Math.min(maxG, Math.round((wx + half) / cellSize)))
  );
};

const isWetOrPortal = (input: RoadSlabsInput, gIdx: number, wx: number, wz: number): boolean =>
  input.riverMask[gIdx]! > 0.2 ||
  input.heights[gIdx]! <= input.seaLevel ||
  input.waterLevel[gIdx]! > input.heights[gIdx]! + 0.05 ||
  ((input.cavePortalMask?.[gIdx] ?? 0) & 1) !== 0 ||
  Boolean(input.caves?.length && sampleRoadTunnelFloorAt(input.caves, wx, wz) !== null);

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

const winsRoadCol = (prev: RoadColInfo | undefined, dist: number, ownerId: string): boolean => {
  if (!prev) return true;
  if (dist < prev.dist - OWNER_TIE_EPS) return true;
  if (dist > prev.dist + OWNER_TIE_EPS) return false;
  return compareText(ownerId, prev.ownerId) < 0;
};

const tryAddRoadCol = (
  ix: number,
  iz: number,
  dist: number,
  ownerId: string,
  input: RoadSlabsInput,
  obstacles: SlabObstacles,
  roadCols: Map<string, RoadColInfo>,
): void => {
  const key = colKey(ix, iz);
  if (obstacles.occupiedCols.has(key) || !winsRoadCol(roadCols.get(key), dist, ownerId)) return;
  const [wx, wz] = [ix + 0.5, iz + 0.5];
  const gIdx = nearestGridIdx(input, wx, wz);
  const maskVal = input.roadMask[gIdx]!;
  if (maskVal < 0.52 || isWetOrPortal(input, gIdx, wx, wz) || obstacles.blocked(wx, wz)) return;
  const code = input.roadSurface[gIdx]!;
  const tile = resolveRoadColumnTile(input.roadBindings, maskVal, code, input.roadTiles?.[gIdx]);
  if (!tile) return;
  roadCols.set(key, {
    ix,
    iz,
    colY: sampleColY(input, wx, wz),
    tile,
    ownerId,
    dist,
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
        const dist = distPointToSeg(ix + 0.5, iz + 0.5, a[0], a[2], b[0], b[2]);
        if (dist <= reach) tryAddRoadCol(ix, iz, dist, ownerId, input, obstacles, roadCols);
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
): boolean =>
  CARDINAL_STEPS.some(
    ([dx, dz]) => roadCols.get(colKey(col.ix + dx, col.iz + dz))?.colY === col.colY + 1,
  );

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

const isRoadOccupiedFlank = (sx: number, sz: number, ctx: SlopeEmitCtx): boolean => {
  const sKey = colKey(sx, sz);
  if (ctx.roadCols.has(sKey) || ctx.polylineCols.has(sKey) || ctx.curbSeen.has(sKey)) return true;
  const gIdx = nearestGridIdx(ctx.input, sx + 0.5, sz + 0.5);
  if (isCorridorHardProtected(ctx.input.roadMask, gIdx)) return true;
  const edgeMin = roadSurfaceAt(ctx.input.roadSurface[gIdx]!).slope.edgeMin;
  return ctx.input.roadMask[gIdx]! >= edgeMin;
};

const emitFlankingRetainingCurbs = (
  col: RoadColInfo,
  facing: 0 | 90 | 180 | 270,
  ctx: SlopeEmitCtx,
): void => {
  const [px, pz] = facing === 90 || facing === 270 ? [0, 1] : [1, 0];
  for (const side of [-1, 1] as const) {
    const [sx, sz] = [col.ix + px * side, col.iz + pz * side];
    if (isRoadOccupiedFlank(sx, sz, ctx) || isColumnBlocked(ctx.input, sx, sz, ctx.obstacles)) {
      continue;
    }
    const sideY = sampleColY(ctx.input, sx + 0.5, sz + 0.5);
    const isCut = sideY >= col.colY + 2;
    const isDrop = sideY < col.colY;
    if (!isCut && !isDrop) continue;
    ctx.curbSeen.add(colKey(sx, sz));
    const [minY, maxY] = isCut
      ? [col.colY, sideY - 1]
      : [Math.max(sideY, col.colY - 3), col.colY - 1];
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
  markCorridorClearanceCell(
    ctx.input.roadMask,
    nearestGridIdx(ctx.input, col.ix + 0.5, col.iz + 0.5),
    CLEARANCE_STEP,
    col.colY,
    col.ownerId,
  );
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
  const orderedCols = [...roadCols.entries()].sort(([, a], [, b]) => a.iz - b.iz || a.ix - b.ix);
  const plans = new Map<string, SlopePlan>();
  for (const [key, col] of orderedCols) {
    const s = classifyRoadColSlope(col, roadCols);
    plans.set(key, { kind: s.kind, upDx: s.upDx, upDz: s.upDz });
  }
  demoteUnsafeSlopePlans(ctx, plans);
  for (const [key, col] of orderedCols) emitPlannedSlopeCol(col, plans.get(key)!, ctx);
};
