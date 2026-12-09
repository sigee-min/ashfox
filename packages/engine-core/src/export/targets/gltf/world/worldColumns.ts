import type { WorldProduct } from '../../../../compiler/world/contract';
import { sampleGridBilinear } from '../../../../compiler/world/noise';
import { computeWorldBaseStep } from '../../../../project/world/limits';
import {
  BIOME_TILE_IDX,
  DEFAULT_BIOME_IDX,
  classifyWaterBand,
  resolveColumnSurface,
  worldWaterBands,
} from './worldSurfaceTable';

export interface ChunkColumnScratch {
  capacity: number;
  heights: Float32Array;
  biomes: Uint8Array;
  tiles: Uint8Array;
  slots: Uint8Array;
  flags: Uint8Array;
  keys: Uint32Array;
  waterTops: Float32Array;
  visited: Uint8Array;
  waterBands: Int8Array;
  /** World seed of the last fill: the block hash input next to integer world coordinates. */
  seed: number;
}

const PORTAL_CELL_FLAG = 1;
const SKYLIGHT_CELL_FLAG = 4;
export const PORTAL_OR_SKYLIGHT_FLAG = PORTAL_CELL_FLAG | SKYLIGHT_CELL_FLAG;
export const ROAD_CELL_FLAG = 2;

export const ensureChunkColumnScratch = (
  current: ChunkColumnScratch | null,
  cellCount: number,
): ChunkColumnScratch => {
  if (current && current.capacity >= cellCount) return current;
  return {
    capacity: cellCount,
    heights: new Float32Array(cellCount),
    biomes: new Uint8Array(cellCount),
    tiles: new Uint8Array(cellCount),
    slots: new Uint8Array(cellCount),
    flags: new Uint8Array(cellCount),
    keys: new Uint32Array(cellCount),
    waterTops: new Float32Array(cellCount),
    visited: new Uint8Array(cellCount),
    waterBands: new Int8Array(cellCount),
    seed: 0,
  };
};

/** Flush 7/8-block water offset on each 1m unit step (`dryShoreBlockTop - 0.12m`). */
export const WATER_FLUSH_OFFSET = 0.88;
const WATER_LEVEL_QUANTUM = WATER_FLUSH_OFFSET;
/** Raw water must clear the quantized terrain top by more than this to count as standing water. */
const WET_CLEARANCE = 0.05;
/** Sentinel water level for a dry column. */
const DRY_WATER_LEVEL = -1e6;

/**
 * The single wet rule: raw water stands on a column when it clears the column's quantized terrain
 * top by more than `WET_CLEARANCE`. Its surface is then lifted onto the flush `k + 0.88`
 * (`7/8`-block) water grid, so a wet column's resolved level always clears that top.
 */
const hasStandingWater = (rawLevel: number, quantizedTop: number): boolean =>
  rawLevel > quantizedTop + WET_CLEARANCE;

/** Whether a resolved column (quantized top, resolved water level) carries a water surface. */
export const isWetColumn = (height: number, waterLevel: number): boolean =>
  waterLevel >= height + WATER_LEVEL_QUANTUM - 1e-4;

const clampGridCoord = (val: number, maxGrid: number): number =>
  val < 0 ? 0 : val > maxGrid ? maxGrid : val;

/**
 * The single authority for a column's flush `7/8`-block water level (`k + 0.88m`):
 * `hasStandingWater` decides wetness and the surface snaps to `k + 0.88m` (`dryShoreBlockTop - 0.12m`).
 * Dry columns resolve to `DRY_WATER_LEVEL`.
 */
const resolveColumnWaterLevel = (
  hf: WorldProduct['heightfield'],
  idx: number,
  height: number,
): number => {
  const raw = hf.waterLevel[idx]!;
  if (!hasStandingWater(raw, height)) return DRY_WATER_LEVEL;
  const step = Math.ceil(raw - WATER_FLUSH_OFFSET - 1e-4);
  return Math.max(height + WATER_FLUSH_OFFSET, step + WATER_FLUSH_OFFSET);
};

/**
 * QA colour band of a resolved column (-1 = dry). Wetness is the column rule above; the band
 * comes from the full-resolution `worldWaterBands` grid, so the QA map agrees across chunks. A
 * column the quantized top leaves wet where the raw grid is dry is a shallow margin. The GLB
 * water mesh carries no band: engines shade depth.
 */
const resolveColumnWaterBand = (
  hf: WorldProduct['heightfield'],
  idx: number,
  height: number,
  waterLevel: number,
): number => {
  if (!isWetColumn(height, waterLevel)) return -1;
  const band = worldWaterBands(hf)[idx]!;
  return band >= 0 ? band : classifyWaterBand(waterLevel - height, true);
};

/**
 * The LOD0 voxel column grid of every chunk: `n x n` columns of `step` metres. It is the one
 * authority shared by the LOD0 mesher and the chunk `.height.bin` sidecar.
 */
export const worldLod0ColumnGrid = (
  hf: WorldProduct['heightfield'],
): { readonly baseStep: number; readonly n: number; readonly step: number } => {
  const baseStep = computeWorldBaseStep(hf.size, hf.chunkSize, hf.gridSize);
  const n = Math.max(1, Math.round(hf.chunkSize / baseStep));
  return { baseStep, n, step: hf.chunkSize / n };
};

const maxWetNeighborLevel = (
  hf: WorldProduct['heightfield'],
  idx: number,
  wx: number,
  wz: number,
): number => {
  const half = hf.size * 0.5;
  const cellSize = hf.size / (hf.gridSize - 1);
  const gx = Math.max(0, Math.min(hf.gridSize - 1.0001, (wx + half) / cellSize));
  const gz = Math.max(0, Math.min(hf.gridSize - 1.0001, (wz + half) / cellSize));
  const [x0, z0] = [Math.floor(gx), Math.floor(gz)];
  let maxWater = -Infinity;
  const check = (ci: number) => {
    const wl = hf.waterLevel[ci]!;
    if (hasStandingWater(wl, Math.round(hf.heights[ci]!)) && wl > maxWater) maxWater = wl;
  };
  for (const dz of [0, 1]) {
    const row = (z0 + dz) * hf.gridSize;
    for (const dx of [0, 1]) check(row + x0 + dx);
  }
  const ix = idx % hf.gridSize;
  const iz = (idx - ix) / hf.gridSize;
  if (ix > 0) check(idx - 1);
  if (ix + 1 < hf.gridSize) check(idx + 1);
  if (iz > 0) check(idx - hf.gridSize);
  if (iz + 1 < hf.gridSize) check(idx + hf.gridSize);
  return maxWater;
};

/**
 * Top block height of the voxel column at (wx, wz) whose nearest heightfield cell is `idx`:
 * the bilinear 1m elevation, clamped down to the cell floor when wetted and clamped up away from
 * bilinear sub-water pull-down on dry shore cells so shorelines stay watertight.
 */
const columnTopHeight = (
  hf: WorldProduct['heightfield'],
  idx: number,
  wx: number,
  wz: number,
): number => {
  const rawH = Math.round(sampleGridBilinear(hf.heights, hf.gridSize, hf.size, wx, wz));
  const bedTop = Math.round(hf.heights[idx]!);
  if (hasStandingWater(hf.waterLevel[idx]!, bedTop)) return Math.min(rawH, bedTop);
  const maxWet = maxWetNeighborLevel(hf, idx, wx, wz);
  if (maxWet > rawH - 0.05) {
    if (bedTop > rawH) return Math.max(rawH, Math.min(bedTop, Math.ceil(maxWet)));
    if (bedTop === hf.seaLevel && hf.waterLevel[idx]! <= bedTop + 0.05) return hf.seaLevel + 1;
  }
  return rawH;
};

interface VoxelColumnSample {
  /** Heightfield grid index of the column. */
  readonly idx: number;
  /** Quantized terrain top. */
  readonly height: number;
  /** Resolved water surface, or the dry sentinel; test with `isWetColumn`. */
  readonly waterLevel: number;
  /** Water colour band, or -1 when the column is dry. */
  readonly band: number;
}

/** Samples the grid cell, quantized terrain top and water level of the column at a world position. */
export const sampleVoxelColumnWater = (
  product: WorldProduct,
  wx: number,
  wz: number,
): VoxelColumnSample => {
  const hf = product.heightfield;
  const idx = columnGridIndex(hf, wx, wz);
  const height = columnTopHeight(hf, idx, wx, wz);
  const waterLevel = resolveColumnWaterLevel(hf, idx, height);
  return {
    idx,
    height,
    waterLevel,
    band: resolveColumnWaterBand(hf, idx, height, waterLevel),
  };
};

/** Nearest heightfield cell of world (wx, wz): the cell a voxel column centred there reads. */
export const columnGridIndex = (
  hf: WorldProduct['heightfield'],
  wx: number,
  wz: number,
): number => {
  const half = hf.size * 0.5;
  const invCell = 1 / hf.cellSize;
  const maxGrid = hf.gridSize - 1;
  const gx = clampGridCoord(Math.round((wx + half) * invCell), maxGrid);
  const gz = clampGridCoord(Math.round((wz + half) * invCell), maxGrid);
  return gz * hf.gridSize + gx;
};

/**
 * Centre, along one axis, of the column that a chunk meshed at `stepM` shows at world coordinate
 * `w`. The column grid is anchored at the origin of the chunk that owns `w`, with the same
 * arithmetic as `fillChunkColumnScratch`, so the centre equals the one that chunk meshes.
 * `stepM` must be a real mesh step (`chunkSize / n`, see `chunkLodSteps`).
 */
export const lodColumnCentre = (
  hf: WorldProduct['heightfield'],
  w: number,
  stepM: number,
): number => {
  const half = hf.size * 0.5;
  const chunk = Math.max(0, Math.min(hf.chunksPerAxis - 1, Math.floor((w + half) / hf.chunkSize)));
  const origin = -half + chunk * hf.chunkSize;
  const n = Math.max(1, Math.round(hf.chunkSize / stepM));
  const i = Math.max(0, Math.min(n - 1, Math.floor((w - origin) / stepM + 1e-9)));
  return origin + (i + 0.5) * stepM;
};

/**
 * Top block height of the `stepM`-wide column that contains (wx, wz): the height the chunk LOD
 * meshed at `stepM` that owns the point shows there. It equals `fillChunkColumnScratch`.
 */
export const lodColumnHeight = (
  hf: WorldProduct['heightfield'],
  wx: number,
  wz: number,
  stepM: number,
): number => {
  const cx = lodColumnCentre(hf, wx, stepM);
  const cz = lodColumnCentre(hf, wz, stepM);
  return columnTopHeight(hf, columnGridIndex(hf, cx, cz), cx, cz);
};

/**
 * Fills cell `cellIdx` of `scratch` with the voxel column centred at world (wx, wz): the same
 * column `fillChunkColumnScratch` writes for a mesh cell centred there.
 */
export const writeColumnSample = (
  product: WorldProduct,
  scratch: ChunkColumnScratch,
  cellIdx: number,
  wx: number,
  wz: number,
): void => {
  const hf = product.heightfield;
  const seed = product.source?.terrain.seed ?? 0;
  scratch.seed = seed;
  writeSingleColumnScratch(hf, seed, scratch, cellIdx, columnGridIndex(hf, wx, wz), wx, wz);
};

const writeSingleColumnScratch = (
  hf: WorldProduct['heightfield'],
  seed: number,
  scratch: ChunkColumnScratch,
  cellIdx: number,
  idx: number,
  wx: number,
  wz: number,
): void => {
  const h = columnTopHeight(hf, idx, wx, wz);
  const rawBiome = hf.biomes[idx]!;
  const biomeIdx = rawBiome < BIOME_TILE_IDX.length ? rawBiome : DEFAULT_BIOME_IDX;
  const { tileIdx, slotIdx, topRot90 } = resolveColumnSurface(hf, idx, {
    wx,
    wz,
    y: h - 1,
    seed,
  });
  scratch.heights[cellIdx] = h;
  scratch.biomes[cellIdx] = biomeIdx;
  scratch.tiles[cellIdx] = tileIdx;
  scratch.slots[cellIdx] = slotIdx;
  const mask = hf.cavePortalMask[idx]!;
  scratch.flags[cellIdx] =
    ((mask & 1) !== 0 ? PORTAL_CELL_FLAG : 0) |
    (hf.roadMask[idx]! >= 0.6 ? ROAD_CELL_FLAG : 0) |
    ((mask & 2) !== 0 ? SKYLIGHT_CELL_FLAG : 0) |
    (topRot90 ? 16 : 0);
  // Cells merge only when they render the same atlas slot: no light or tint is baked per vertex,
  // so the slot (which carries the tile index) is the whole surface identity.
  scratch.keys[cellIdx] = slotIdx;
  const waterLevel = resolveColumnWaterLevel(hf, idx, h);
  scratch.waterTops[cellIdx] = waterLevel;
  scratch.waterBands[cellIdx] = resolveColumnWaterBand(hf, idx, h, waterLevel);
};

/** Fills parallel typed column arrays and atlas-slot merge keys for a voxel chunk. */
export const fillChunkColumnScratch = (
  product: WorldProduct,
  originX: number,
  originZ: number,
  stepM: number,
  n: number,
  scratch: ChunkColumnScratch,
): void => {
  const hf = product.heightfield;
  const seed = product.source?.terrain.seed ?? 0;
  scratch.seed = seed;
  for (let lz = 0; lz < n; lz += 1) {
    const wz = originZ + (lz + 0.5) * stepM;
    const cellRow = lz * n;
    for (let lx = 0; lx < n; lx += 1) {
      const wx = originX + (lx + 0.5) * stepM;
      writeSingleColumnScratch(
        hf,
        seed,
        scratch,
        cellRow + lx,
        columnGridIndex(hf, wx, wz),
        wx,
        wz,
      );
    }
  }
};
