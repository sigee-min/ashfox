import { createLazyValue } from '../../lazy';
import type { CardinalFacing } from '../../project/structure/contract';
import { bridgeDeckHeightAt, findBridgeDeckAt, isPointOnBridgeDeck } from './bridgeDeck';
import type {
  WorldCompiledBridge,
  WorldCompiledCave,
  WorldCompiledRoad,
  WorldCompiledSettlement,
  WorldZ3BlockColumn,
  WorldZ3TileRole,
  WorldZ3VoxelBlock,
  WorldZ3VoxelStep,
} from './contract';
import { isPointInPlacement } from './footprint';
import { sampleVoxelColumnElevation } from './noise';
import { sampleRoadTunnelFloorAt } from './tunnelRoute';

interface RoadSlabsInput {
  readonly settlements: readonly WorldCompiledSettlement[];
  readonly bridges: readonly WorldCompiledBridge[];
  readonly roads: readonly WorldCompiledRoad[];
  readonly caves?: readonly WorldCompiledCave[];
  readonly heights: Float32Array;
  readonly roadMask: Float32Array;
  readonly roadSurface: Uint8Array;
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

const ASPHALT_SLOPE_SURFACES = new Set([5, 7, 8, 12, 14, 15, 16, 17]);
const CONCRETE_SLOPE_SURFACES = new Set([6, 9, 10, 11, 13, 18, 19]);

const resolveRoadSlopeTile = (surfaceIdx: number, maskVal: number): WorldZ3TileRole => {
  if (surfaceIdx === 1) return maskVal >= 0.6 ? 'dirt_path' : 'dirt';
  if (surfaceIdx === 2) return 'bridge_arch';
  if (surfaceIdx === 3) return maskVal >= 0.6 ? 'riverbed_pebble' : 'dirt_path';
  if (surfaceIdx === 4) return maskVal >= 0.6 ? 'beach_sand' : 'dirt_path';
  if (ASPHALT_SLOPE_SURFACES.has(surfaceIdx)) {
    return maskVal >= 0.72 ? 'asphalt_road' : 'concrete_slab';
  }
  if (CONCRETE_SLOPE_SURFACES.has(surfaceIdx)) return 'concrete_slab';
  return maskVal >= 0.52 ? 'cobble_road' : 'bridge_arch';
};

const isWetOrPortal = (input: RoadSlabsInput, gIdx: number, wx: number, wz: number): boolean => {
  if (input.riverMask[gIdx]! > 0.2) return true;
  if (input.heights[gIdx]! <= input.seaLevel) return true;
  if (input.waterLevel[gIdx]! > input.heights[gIdx]! + 0.05) return true;
  if (((input.cavePortalMask?.[gIdx] ?? 0) & 1) !== 0) return true;
  return Boolean(input.caves?.length && sampleRoadTunnelFloorAt(input.caves, wx, wz) !== null);
};

const isNearBridgeOrAbutment = (
  bridges: readonly WorldCompiledBridge[],
  wx: number,
  wz: number,
): boolean => {
  for (const b of bridges) {
    if (isPointOnBridgeDeck(b, wx, wz)) return true;
    const dx = wx - b.position[0];
    const dz = wz - b.position[2];
    const along = Math.abs(dx * b.direction[0] + dz * b.direction[1]);
    const across = Math.abs(-dx * b.direction[1] + dz * b.direction[0]);
    if (along <= b.span * 0.5 + 1.6 && across <= b.width * 0.5 + 1.5) return true;
  }
  return false;
};

const isBlockedBySingleSettlement = (
  s: WorldCompiledSettlement,
  wx: number,
  wz: number,
): boolean => {
  const reach = s.radius + 36;
  if (Math.abs(wx - s.at[0]) > reach || Math.abs(wz - s.at[1]) > reach) return false;
  for (const p of s.placements) {
    if (isPointInPlacement(p, wx, wz, 0.55)) return true;
    if (p.doorThreshold && Math.hypot(wx - p.doorThreshold[0], wz - p.doorThreshold[1]) <= 1.8) {
      return true;
    }
  }
  return false;
};

const isBlockedBySettlement = (
  settlements: readonly WorldCompiledSettlement[],
  wx: number,
  wz: number,
): boolean => settlements.some((s) => isBlockedBySingleSettlement(s, wx, wz));

const isColumnBlocked = (
  input: RoadSlabsInput,
  ix: number,
  iz: number,
  occupiedCols: ReadonlySet<string>,
): boolean => {
  if (occupiedCols.has(colKey(ix, iz))) return true;
  const [wx, wz] = [ix + 0.5, iz + 0.5];
  const gIdx = nearestGridIdx(input, wx, wz);
  if (isWetOrPortal(input, gIdx, wx, wz)) return true;
  if (isNearBridgeOrAbutment(input.bridges, wx, wz)) return true;
  return isBlockedBySettlement(input.settlements, wx, wz);
};

const tryAddRoadCol = (
  ix: number,
  iz: number,
  ownerId: string,
  input: RoadSlabsInput,
  occupiedCols: ReadonlySet<string>,
  roadCols: Map<string, RoadColInfo>,
): void => {
  const key = colKey(ix, iz);
  if (roadCols.has(key) || occupiedCols.has(key)) return;
  const [wx, wz] = [ix + 0.5, iz + 0.5];
  const gIdx = nearestGridIdx(input, wx, wz);
  const maskVal = input.roadMask[gIdx]!;
  if (maskVal < 0.52 || isColumnBlocked(input, ix, iz, occupiedCols)) return;
  roadCols.set(key, {
    ix,
    iz,
    colY: sampleColY(input, wx, wz),
    tile: resolveRoadSlopeTile(input.roadSurface[gIdx]!, maskVal),
    ownerId,
  });
};

const collectPolylineRoadCols = (
  points: readonly (readonly [number, number, number])[],
  reach: number,
  ownerId: string,
  input: RoadSlabsInput,
  occupiedCols: ReadonlySet<string>,
  roadCols: Map<string, RoadColInfo>,
): void => {
  const half = input.size * 0.5;
  const loBound = Math.ceil(-half) + 1;
  const hiBound = Math.floor(half) - 2;
  for (let i = 1; i < points.length; i += 1) {
    const a = points[i - 1]!;
    const b = points[i]!;
    const minX = Math.max(loBound, Math.floor(Math.min(a[0], b[0]) - reach));
    const maxX = Math.min(hiBound, Math.ceil(Math.max(a[0], b[0]) + reach));
    const minZ = Math.max(loBound, Math.floor(Math.min(a[2], b[2]) - reach));
    const maxZ = Math.min(hiBound, Math.ceil(Math.max(a[2], b[2]) + reach));
    for (let iz = minZ; iz <= maxZ; iz += 1) {
      for (let ix = minX; ix <= maxX; ix += 1) {
        tryAddRoadCol(ix, iz, ownerId, input, occupiedCols, roadCols);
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
  getOccupied: () => ReadonlySet<string>,
): { readonly roadCols: Map<string, RoadColInfo>; readonly polylineCols: Set<string> } => {
  const roadCols = new Map<string, RoadColInfo>();
  const polylineCols = new Set<string>();
  for (const road of input.roads) {
    if (road.routeKind === 'ferry') continue;
    markCenterlineCells(road.points, polylineCols);
    collectPolylineRoadCols(
      road.points,
      road.width * 0.5 + 1.4,
      `road:${road.name}`,
      input,
      getOccupied(),
      roadCols,
    );
  }
  for (const s of input.settlements) {
    for (const lane of s.village?.lanes ?? []) {
      markCenterlineCells(lane.points, polylineCols);
      const reach = lane.width * 0.5 + (lane.sidewalkWidthM ?? 0) + 1.3;
      collectPolylineRoadCols(lane.points, reach, lane.id, input, getOccupied(), roadCols);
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
  readonly occupiedCols: ReadonlySet<string>;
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
      isColumnBlocked(ctx.input, sx, sz, ctx.occupiedCols)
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
        tile: 'stone_brick',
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
 * and uphill-oriented `stair` blocks flanked by `stone_brick` retaining curbs on steep grades.
 */
export const collectRoadSlopeBlocks = (
  input: RoadSlabsInput,
  buildOccupied: () => ReadonlySet<string>,
  stairs: WorldZ3VoxelStep[],
  roadShoulders: WorldZ3BlockColumn[],
  blocks: WorldZ3VoxelBlock[],
): void => {
  const getOccupied = createLazyValue(buildOccupied);
  const { roadCols, polylineCols } = collectAllRoadCols(input, getOccupied);
  if (roadCols.size === 0) return;
  const ctx: SlopeEmitCtx = {
    input,
    roadCols,
    polylineCols,
    occupiedCols: getOccupied(),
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
