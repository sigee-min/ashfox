import type {
  WorldCompiledBridge,
  WorldCompiledSettlement,
  WorldHeightfield,
  WorldZ3VoxelBlock,
} from './contract';
import { bridgeDeckHeightAt, findBridgeDeckAt } from './bridgeDeck';
import { isPointInPlacement, placementBounds } from './footprint';
import { gridWorldCoord, sampleVoxelColumnElevation } from './noise';

/** Water surface must exceed the ground by this much before a cell counts as submerged. */
const WATER_SURFACE_EPS = 0.05;
/** Road mask at or above this value (core and verge bands) is graded, walkable road. */
const ROAD_WALK_MASK = 0.35;
/** Minimum surface normal Y for off-road walkable ground. */
const NAV_MIN_NORMAL_Y = 0.72;

/** The single submerged-cell test: sea, lake, pond, and river water all come from `waterLevel`. */
export const isWaterCell = (
  heights: Float32Array,
  waterLevel: Float32Array,
  seaLevel: number,
  idx: number,
): boolean => heights[idx]! <= seaLevel || waterLevel[idx]! >= heights[idx]! + WATER_SURFACE_EPS;

/** Nearest heightfield cell index for a world-space XZ point. */
export const worldGridIndex = (
  hf: Pick<WorldHeightfield, 'size' | 'gridSize' | 'cellSize'>,
  wx: number,
  wz: number,
): number => {
  const half = hf.size * 0.5;
  const gx = Math.max(0, Math.min(hf.gridSize - 1, Math.round((wx + half) / hf.cellSize)));
  const gz = Math.max(0, Math.min(hf.gridSize - 1, Math.round((wz + half) / hf.cellSize)));
  return gz * hf.gridSize + gx;
};

/** World-space origin of a chunk along either axis. */
export const worldChunkOrigin = (
  hf: Pick<WorldHeightfield, 'size' | 'chunksPerAxis'>,
  chunk: number,
): number => gridWorldCoord(chunk, hf.chunksPerAxis + 1, hf.size);

/** Chunk owning a world-space coordinate, clamped to the terrain extent. */
export const worldChunkIndex = (
  hf: Pick<WorldHeightfield, 'size' | 'chunksPerAxis' | 'chunkSize'>,
  coordinate: number,
): number =>
  Math.max(
    0,
    Math.min(
      hf.chunksPerAxis - 1,
      Math.floor((coordinate - worldChunkOrigin(hf, 0)) / hf.chunkSize),
    ),
  );

/** Compiled world state every walkability query reads. */
export interface WorldWalkContext {
  readonly heightfield: WorldHeightfield;
  readonly settlements: readonly WorldCompiledSettlement[];
  readonly bridges: readonly WorldCompiledBridge[];
  readonly civilBlocks?: readonly WorldZ3VoxelBlock[];
}

const ROAD_SLOPE_TOP_CACHE = new WeakMap<
  readonly WorldZ3VoxelBlock[],
  ReadonlyMap<string, number>
>();

const roadSlopeBlockTop = (b: WorldZ3VoxelBlock): number | undefined => {
  if (b.kind !== 'road_slope' && !(b.kind === 'staircase' && b.half !== undefined)) {
    return undefined;
  }
  if (b.shape === 'slab') return b.y + (b.half === 'top' ? 1 : 0.5);
  return b.shape === 'stair' ? b.y + 0.75 : undefined;
};

const getRoadSlopeTopMap = (blocks: readonly WorldZ3VoxelBlock[]): ReadonlyMap<string, number> => {
  const cached = ROAD_SLOPE_TOP_CACHE.get(blocks);
  if (cached) return cached;
  const tops = new Map<string, number>();
  for (const b of blocks) {
    const top = roadSlopeBlockTop(b);
    if (top === undefined) continue;
    const key = `${b.x},${b.z}`;
    const prev = tops.get(key);
    if (prev === undefined || top > prev) tops.set(key, top);
  }
  ROAD_SLOPE_TOP_CACHE.set(blocks, tops);
  return tops;
};

const sampleRoadSlopeTopY = (
  blocks: readonly WorldZ3VoxelBlock[] | undefined,
  wx: number,
  wz: number,
): number | undefined => {
  if (!blocks || blocks.length === 0) return undefined;
  return getRoadSlopeTopMap(blocks).get(`${Math.floor(wx)},${Math.floor(wz)}`);
};

const BLOCKER_CELL_SIZE = 16;
const BLOCKER_CELL_BIAS = 32768;
const BLOCKER_CELL_STRIDE = 65536;

type SettlementPlacement = WorldCompiledSettlement['placements'][number];
type FortTower = NonNullable<
  NonNullable<WorldCompiledSettlement['village']>['fortification']
>['towers'][number];
type FortWall = NonNullable<
  NonNullable<WorldCompiledSettlement['village']>['fortification']
>['wallSegments'][number];

interface PlacementBlocker {
  readonly placement: SettlementPlacement;
  readonly settlement: WorldCompiledSettlement;
}

interface BlockerCell {
  readonly placements: PlacementBlocker[];
  readonly towers: FortTower[];
  readonly walls: FortWall[];
}

const BLOCKER_GRID_CACHE = new WeakMap<
  readonly WorldCompiledSettlement[],
  ReadonlyMap<number, BlockerCell>
>();

const blockerCellKey = (gx: number, gz: number): number =>
  (gx + BLOCKER_CELL_BIAS) * BLOCKER_CELL_STRIDE + (gz + BLOCKER_CELL_BIAS);

const ensureBlockerCell = (grid: Map<number, BlockerCell>, key: number): BlockerCell => {
  let cell = grid.get(key);
  if (!cell) {
    cell = { placements: [], towers: [], walls: [] };
    grid.set(key, cell);
  }
  return cell;
};

const addToBlockerRect = (
  grid: Map<number, BlockerCell>,
  minX: number,
  maxX: number,
  minZ: number,
  maxZ: number,
  push: (cell: BlockerCell) => void,
): void => {
  const x0 = Math.floor(minX / BLOCKER_CELL_SIZE);
  const x1 = Math.floor(maxX / BLOCKER_CELL_SIZE);
  const z0 = Math.floor(minZ / BLOCKER_CELL_SIZE);
  const z1 = Math.floor(maxZ / BLOCKER_CELL_SIZE);
  for (let gz = z0; gz <= z1; gz += 1) {
    for (let gx = x0; gx <= x1; gx += 1) push(ensureBlockerCell(grid, blockerCellKey(gx, gz)));
  }
};

const getBlockerGrid = (
  settlements: readonly WorldCompiledSettlement[],
): ReadonlyMap<number, BlockerCell> => {
  const cached = BLOCKER_GRID_CACHE.get(settlements);
  if (cached) return cached;
  const grid = new Map<number, BlockerCell>();
  for (const s of settlements) {
    for (const p of s.placements) {
      const b = placementBounds(p);
      const blocker = { placement: p, settlement: s };
      addToBlockerRect(grid, b.minX, b.maxX, b.minZ, b.maxZ, (c) => c.placements.push(blocker));
    }
    const fort = s.village?.fortification;
    if (!fort) continue;
    for (const t of fort.towers) {
      addToBlockerRect(
        grid,
        t.pos[0] - t.radius,
        t.pos[0] + t.radius,
        t.pos[1] - t.radius,
        t.pos[1] + t.radius,
        (c) => c.towers.push(t),
      );
    }
    for (const w of fort.wallSegments) {
      const pad = w.thickness * 0.5;
      addToBlockerRect(
        grid,
        Math.min(w.start[0], w.end[0]) - pad,
        Math.max(w.start[0], w.end[0]) + pad,
        Math.min(w.start[1], w.end[1]) - pad,
        Math.max(w.start[1], w.end[1]) + pad,
        (c) => c.walls.push(w),
      );
    }
  }
  BLOCKER_GRID_CACHE.set(settlements, grid);
  return grid;
};

const blockerCellAt = (grid: ReadonlyMap<number, BlockerCell>, wx: number, wz: number) =>
  grid.get(blockerCellKey(Math.floor(wx / BLOCKER_CELL_SIZE), Math.floor(wz / BLOCKER_CELL_SIZE)));

const hasPlacementBlocker = (
  cell: BlockerCell,
  wx: number,
  wz: number,
  insetM: number,
  settlement?: WorldCompiledSettlement,
): boolean => {
  for (const blocker of cell.placements) {
    if (
      (!settlement || blocker.settlement === settlement) &&
      isPointInPlacement(blocker.placement, wx, wz, -insetM)
    ) {
      return true;
    }
  }
  return false;
};

/** Reuses the nav blocker grid for inward-toleranced footprint tests, excluding fortifications. */
export const createPlacementBlockerQuery = (
  settlements: readonly WorldCompiledSettlement[],
  insetM: number,
): ((wx: number, wz: number, settlement?: WorldCompiledSettlement) => boolean) => {
  if (!(insetM >= 0)) throw new RangeError('Placement blocker inset must be nonnegative.');
  const grid = getBlockerGrid(settlements);
  return (wx, wz, settlement) => {
    const cell = blockerCellAt(grid, wx, wz);
    return cell !== undefined && hasPlacementBlocker(cell, wx, wz, insetM, settlement);
  };
};

const distToSeg2Sq = (
  wx: number,
  wz: number,
  a: readonly [number, number],
  b: readonly [number, number],
): number => {
  const vx = b[0] - a[0];
  const vz = b[1] - a[1];
  const len2 = vx * vx + vz * vz;
  const t =
    len2 > 1e-6 ? Math.max(0, Math.min(1, ((wx - a[0]) * vx + (wz - a[1]) * vz) / len2)) : 0;
  const dx = wx - (a[0] + vx * t);
  const dz = wz - (a[1] + vz * t);
  return dx * dx + dz * dz;
};

const isCellBlockedByBuilding = (
  wx: number,
  wz: number,
  settlements: readonly WorldCompiledSettlement[],
): boolean => {
  if (settlements.length === 0) return false;
  const cell = blockerCellAt(getBlockerGrid(settlements), wx, wz);
  if (!cell) return false;
  if (hasPlacementBlocker(cell, wx, wz, 0)) return true;
  for (let i = 0; i < cell.towers.length; i += 1) {
    const t = cell.towers[i]!;
    const dx = wx - t.pos[0];
    const dz = wz - t.pos[1];
    if (dx * dx + dz * dz <= t.radius * t.radius) return true;
  }
  for (let i = 0; i < cell.walls.length; i += 1) {
    const w = cell.walls[i]!;
    const half = w.thickness * 0.5;
    if (distToSeg2Sq(wx, wz, w.start, w.end) <= half * half) return true;
  }
  return false;
};

/** True when the XZ point is submerged and no bridge deck spans it. */
export const isPointInOpenWater = (ctx: WorldWalkContext, wx: number, wz: number): boolean => {
  const hf = ctx.heightfield;
  const idx = worldGridIndex(hf, wx, wz);
  return (
    isWaterCell(hf.heights, hf.waterLevel, hf.seaLevel, idx) &&
    !findBridgeDeckAt(ctx.bridges, wx, wz)
  );
};

/** Ground walkability ignoring buildings: deck, then water, then road/portal, then slope. */
export const isTerrainWalkable = (ctx: WorldWalkContext, wx: number, wz: number): boolean => {
  if (findBridgeDeckAt(ctx.bridges, wx, wz)) return true;
  const hf = ctx.heightfield;
  const idx = worldGridIndex(hf, wx, wz);
  if (isWaterCell(hf.heights, hf.waterLevel, hf.seaLevel, idx)) return false;
  if (hf.roadMask[idx]! >= ROAD_WALK_MASK || (hf.cavePortalMask[idx]! & 1) !== 0) return true;
  return hf.normals[idx * 3 + 1]! >= NAV_MIN_NORMAL_Y;
};

/**
 * Exterior terrain walkability for `nav.bin`. The footprint excludes ground routes
 * under buildings. Interior movement uses the placement-transformed structure collision geometry.
 */
export const isPointWalkable = (ctx: WorldWalkContext, wx: number, wz: number): boolean =>
  !isCellBlockedByBuilding(wx, wz, ctx.settlements) && isTerrainWalkable(ctx, wx, wz);

/** Straight-line link test: both endpoints stand on walkable ground, the interior is fully walkable. */
export const isWalkableLink = (
  ctx: WorldWalkContext,
  ax: number,
  az: number,
  bx: number,
  bz: number,
  stepFactor = 1,
): boolean => {
  if (!isTerrainWalkable(ctx, ax, az) || !isTerrainWalkable(ctx, bx, bz)) return false;
  const span = Math.hypot(bx - ax, bz - az);
  if (span <= 1e-3) return true;
  const steps = Math.max(2, Math.ceil(span / Math.max(0.5, ctx.heightfield.cellSize * stepFactor)));
  for (let i = 1; i < steps; i += 1) {
    const t = i / steps;
    if (!isPointWalkable(ctx, ax + (bx - ax) * t, az + (bz - az) * t)) return false;
  }
  return true;
};

/** The single nav surface height: bridge deck, else voxel column top elevated by road slope slabs/stairs. */
export const navSurfaceY = (ctx: WorldWalkContext, wx: number, wz: number): number => {
  const deck = findBridgeDeckAt(ctx.bridges, wx, wz);
  if (deck) return bridgeDeckHeightAt(deck, wx, wz);
  const hf = ctx.heightfield;
  const baseY = sampleVoxelColumnElevation(hf.heights, hf.gridSize, hf.size, hf.chunkSize, wx, wz);
  const slopeY = sampleRoadSlopeTopY(ctx.civilBlocks, wx, wz);
  return slopeY !== undefined && slopeY > baseY && slopeY <= baseY + 1 ? slopeY : baseY;
};

const isWalkableCandidate = (
  ctx: WorldWalkContext,
  px: number,
  pz: number,
  half: number,
  dist: number,
  radius: number,
  bestDist: number,
): boolean =>
  dist <= radius &&
  dist < bestDist &&
  Math.abs(px) <= half &&
  Math.abs(pz) <= half &&
  isPointWalkable(ctx, px, pz);

/**
 * Nearest fully walkable cell centre within `radius` metres of `(wx, wz)`, grounded on the nav
 * surface, or `null` when none exists.
 */
export const snapToWalkable = (
  ctx: WorldWalkContext,
  wx: number,
  wz: number,
  radius: number,
): readonly [number, number, number] | null => {
  if (isPointWalkable(ctx, wx, wz)) return [wx, navSurfaceY(ctx, wx, wz), wz];
  const { cellSize, size } = ctx.heightfield;
  const rad = Math.ceil(radius / cellSize);
  let best: readonly [number, number] | null = null;
  let bestDist = Infinity;
  for (let dz = -rad; dz <= rad; dz += 1) {
    for (let dx = -rad; dx <= rad; dx += 1) {
      const [px, pz] = [wx + dx * cellSize, wz + dz * cellSize];
      const dist = Math.hypot(dx, dz) * cellSize;
      if (!isWalkableCandidate(ctx, px, pz, size * 0.5, dist, radius, bestDist)) continue;
      best = [px, pz];
      bestDist = dist;
    }
  }
  return best ? [best[0], navSurfaceY(ctx, best[0], best[1]), best[1]] : null;
};
