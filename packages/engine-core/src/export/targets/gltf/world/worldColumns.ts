import { WORLD_BIOME_IDS } from '../../../../compiler/world/contract';
import { sourceTable } from './surfaceRegistry';
import { WATER_FLUSH_OFFSET, waterSurface } from '../../../../compiler/world/waterSurface';
import { columnTopHeight, columnGridIndex } from '../../../../compiler/world/columnTop';
import { lodColumnCentre } from '../../../../compiler/world/columnGrid';
export { columnGridIndex } from '../../../../compiler/world/columnTop';
export { worldLod0ColumnGrid, lodColumnCentre } from '../../../../compiler/world/columnGrid';
export { WATER_FLUSH_OFFSET } from '../../../../compiler/world/waterSurface';
import type { WorldProduct } from '../../../../compiler/world/contract';
import { classifyWaterBand, worldWaterBands } from './worldSurfaceTable';
import { resolveColumnSurface } from './columnSurface';
import { DEFAULT_BIOME_IDX } from './worldSurfaceTable';

export interface ChunkColumnScratch {
  capacity: number;
  heights: Float32Array;
  biomes: Uint8Array;
  tiles: Uint16Array;
  slots: Uint16Array;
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
  // Volume stamping samples one halo column immediately after the core grid.
  const capacity = cellCount + 1;
  return {
    capacity: cellCount,
    heights: new Float32Array(capacity),
    biomes: new Uint8Array(capacity),
    tiles: new Uint16Array(capacity),
    slots: new Uint16Array(capacity),
    flags: new Uint8Array(capacity),
    keys: new Uint32Array(capacity),
    waterTops: new Float32Array(capacity),
    visited: new Uint8Array(capacity),
    waterBands: new Int8Array(capacity),
    seed: 0,
  };
};

/** Whether a resolved column (quantized top, resolved water level) carries a water surface. */
export const isWetColumn = (height: number, waterLevel: number): boolean =>
  waterLevel >= height + WATER_FLUSH_OFFSET - 1e-4;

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
  const waterLevel = waterSurface(hf.waterLevel[idx]!, height, null);
  return {
    idx,
    height,
    waterLevel,
    band: resolveColumnWaterBand(hf, idx, height, waterLevel),
  };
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
  writeSingleColumnScratch(product, seed, scratch, cellIdx, columnGridIndex(hf, wx, wz), wx, wz);
};

const writeSingleColumnScratch = (
  product: WorldProduct,
  seed: number,
  scratch: ChunkColumnScratch,
  cellIdx: number,
  idx: number,
  wx: number,
  wz: number,
): void => {
  const hf = product.heightfield;
  const h = columnTopHeight(hf, idx, wx, wz);
  const rawBiome = hf.biomes[idx]!;
  const biomeIdx = rawBiome < WORLD_BIOME_IDS.length ? rawBiome : DEFAULT_BIOME_IDX;
  const { tile, slot, topRot90 } = resolveColumnSurface(hf, idx, {
    wx,
    wz,
    y: h - 1,
    seed,
  });
  scratch.heights[cellIdx] = h;
  scratch.biomes[cellIdx] = biomeIdx;
  const { index } = sourceTable(product);
  const slotIdx = index(slot);
  scratch.tiles[cellIdx] = tile === slot ? slotIdx : index(tile);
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
  const waterLevel = waterSurface(hf.waterLevel[idx]!, h, null);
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
        product,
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
