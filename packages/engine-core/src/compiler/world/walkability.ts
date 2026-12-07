import type {
  WorldCompiledBridge,
  WorldCompiledSettlement,
  WorldHeightfield,
  WorldZ3VoxelBlock,
} from './contract';
import { bridgeDeckHeightAt, findBridgeDeckAt } from './bridgeDeck';
import { isPointInPlacement } from './footprint';
import { sampleVoxelColumnElevation } from './noise';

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

const distToSeg2 = (
  wx: number,
  wz: number,
  a: readonly [number, number],
  b: readonly [number, number],
): number => {
  const [vx, vz] = [b[0] - a[0], b[1] - a[1]];
  const len2 = vx * vx + vz * vz;
  const t =
    len2 > 1e-6 ? Math.max(0, Math.min(1, ((wx - a[0]) * vx + (wz - a[1]) * vz) / len2)) : 0;
  return Math.hypot(wx - (a[0] + vx * t), wz - (a[1] + vz * t));
};

const isCellBlockedByBuilding = (
  wx: number,
  wz: number,
  settlements: readonly WorldCompiledSettlement[],
): boolean => {
  for (const s of settlements) {
    if (s.placements.some((p) => isPointInPlacement(p, wx, wz))) return true;
    const v = s.village;
    if (!v) continue;
    if (
      v.synthBuildings?.some((b) =>
        isPointInPlacement(
          { position: b.position, facingDeg: b.facingDeg, footprint: b.footprint },
          wx,
          wz,
        ),
      )
    ) {
      return true;
    }
    if (v.fortification?.towers.some((t) => Math.hypot(wx - t.pos[0], wz - t.pos[1]) <= t.radius)) {
      return true;
    }
    if (
      v.fortification?.wallSegments.some(
        (w) => distToSeg2(wx, wz, w.start, w.end) <= w.thickness * 0.5,
      )
    ) {
      return true;
    }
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

/** Full walkability (`nav.bin` authority): terrain walkability minus building footprints. */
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
