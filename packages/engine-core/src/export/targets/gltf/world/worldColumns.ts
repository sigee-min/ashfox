import type { WorldProduct } from '../../../../compiler/world/contract';
import { sampleGridBilinear } from '../../../../compiler/world/noise';
import { computeWorldBaseStep } from '../../../../project/world/limits';
import {
  BIOME_TILE_IDX,
  DEFAULT_BIOME_IDX,
  classifyWaterBand,
  resolveTerrainOrRoadCell,
  worldWaterBands,
} from './worldSurfaceTable';

export interface ChunkColumnScratch {
  capacity: number;
  heights: Float32Array;
  biomes: Uint8Array;
  tiles: Uint8Array;
  flags: Uint8Array;
  keys: Uint32Array;
  waterTops: Float32Array;
  rgb: Float64Array;
  visited: Uint8Array;
}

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
    flags: new Uint8Array(cellCount),
    keys: new Uint32Array(cellCount),
    waterTops: new Float32Array(cellCount),
    rgb: new Float64Array(cellCount * 3),
    visited: new Uint8Array(cellCount),
  };
};

/** Water surfaces sit on this vertical grid, a refinement of the 1m terrain height grid. */
const WATER_LEVEL_QUANTUM = 0.25;
/** Raw water must clear the quantized terrain top by more than this to count as standing water. */
const WET_CLEARANCE = 0.05;
/** Sentinel water level for a dry column. */
const DRY_WATER_LEVEL = -1e6;

/**
 * The single wet rule: raw water stands on a column when it clears the column's quantized terrain
 * top by more than `WET_CLEARANCE`. Its surface is then lifted to the next `WATER_LEVEL_QUANTUM`
 * step, so a wet column's resolved level is always at least one quantum above that top.
 */
const hasStandingWater = (rawLevel: number, quantizedTop: number): boolean =>
  rawLevel > quantizedTop + WET_CLEARANCE;

/** Whether a resolved column (quantized top, resolved water level) carries a water surface. */
export const isWetColumn = (height: number, waterLevel: number): boolean =>
  waterLevel >= height + WATER_LEVEL_QUANTUM;

const clampGridCoord = (val: number, maxGrid: number): number =>
  val < 0 ? 0 : val > maxGrid ? maxGrid : val;

const gridIndexAt = (hf: WorldProduct['heightfield'], wx: number, wz: number): number => {
  const half = hf.size * 0.5;
  const invCell = 1 / hf.cellSize;
  const maxGrid = hf.gridSize - 1;
  const gx = clampGridCoord(Math.round((wx + half) * invCell), maxGrid);
  const gz = clampGridCoord(Math.round((wz + half) * invCell), maxGrid);
  return gz * hf.gridSize + gx;
};

/** The single authority for a voxel column's quantized terrain top at a grid cell. */
const resolveColumnHeight = (
  hf: WorldProduct['heightfield'],
  idx: number,
  wx: number,
  wz: number,
): number => {
  const rawH = Math.round(sampleGridBilinear(hf.heights, hf.gridSize, hf.size, wx, wz));
  const bedTop = Math.round(hf.heights[idx]!);
  const isWettedRiver = hf.riverMask[idx]! >= 0.22 && hasStandingWater(hf.waterLevel[idx]!, bedTop);
  return isWettedRiver ? Math.min(rawH, bedTop) : rawH;
};

/**
 * The single authority for a column's water level: `hasStandingWater` decides wetness and the
 * surface is lifted onto the water grid, so it is never coplanar with or below the terrain top it
 * covers. Dry columns resolve to `DRY_WATER_LEVEL`.
 */
const resolveColumnWaterLevel = (
  hf: WorldProduct['heightfield'],
  idx: number,
  height: number,
): number => {
  const raw = hf.waterLevel[idx]!;
  if (!hasStandingWater(raw, height)) return DRY_WATER_LEVEL;
  return Math.ceil(raw / WATER_LEVEL_QUANTUM) * WATER_LEVEL_QUANTUM;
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

/** Samples the quantized terrain top of the voxel column at a world position. */
export const sampleVoxelColumnHeight = (product: WorldProduct, wx: number, wz: number): number => {
  const hf = product.heightfield;
  return resolveColumnHeight(hf, gridIndexAt(hf, wx, wz), wx, wz);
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
  const idx = gridIndexAt(hf, wx, wz);
  const height = resolveColumnHeight(hf, idx, wx, wz);
  const waterLevel = resolveColumnWaterLevel(hf, idx, height);
  return { idx, height, waterLevel, band: resolveColumnWaterBand(hf, idx, height, waterLevel) };
};

const CELL_TINT_SCRATCH = new Float64Array(3);

/** Occlusion floor for terrain cells the sky barely reaches (deep valleys, gorges). */
const TERRAIN_OCCLUSION_FLOOR = 0.68;

/**
 * Grey, view-independent sky occlusion in [TERRAIN_OCCLUSION_FLOOR, 1]. It only darkens and
 * carries no hue: sun, sky colour and valley/ridge light are the engine's job.
 */
export const terrainSkyOcclusion = (skyVis: number): number =>
  TERRAIN_OCCLUSION_FLOOR + (1 - TERRAIN_OCCLUSION_FLOOR) * Math.max(0, Math.min(1, skyVis));

const writeSingleColumnScratch = (
  hf: WorldProduct['heightfield'],
  scratch: ChunkColumnScratch,
  cellIdx: number,
  idx: number,
  wx: number,
  wz: number,
): void => {
  const h = resolveColumnHeight(hf, idx, wx, wz);
  const rawBiome = hf.biomes[idx]!;
  const biomeIdx = rawBiome < BIOME_TILE_IDX.length ? rawBiome : DEFAULT_BIOME_IDX;
  const { tileIdx, isRoad } = resolveTerrainOrRoadCell(
    biomeIdx,
    hf.roadMask[idx]!,
    hf.roadSurface[idx]!,
    wx,
    wz,
    CELL_TINT_SCRATCH,
  );
  const occ = terrainSkyOcclusion(hf.skylight[idx]!);
  const moistTint = isRoad ? 1 : 0.92 + hf.moisture[idx]! * 0.1;
  const r = Math.min(1, CELL_TINT_SCRATCH[0]! * moistTint * occ);
  const g = Math.min(1, CELL_TINT_SCRATCH[1]! * moistTint * occ);
  const b = Math.min(1, CELL_TINT_SCRATCH[2]! * occ);
  const qr = Math.round(r * 16);
  const qg = Math.round(g * 16);
  const qb = Math.round(b * 16);
  scratch.heights[cellIdx] = h;
  scratch.biomes[cellIdx] = biomeIdx;
  scratch.tiles[cellIdx] = tileIdx;
  scratch.flags[cellIdx] = hf.cavePortalMask[idx] === 1 ? 1 : 0;
  scratch.keys[cellIdx] =
    (((tileIdx & 0xf) << 15) | ((qr & 0x1f) << 10) | ((qg & 0x1f) << 5) | (qb & 0x1f)) >>> 0;
  scratch.waterTops[cellIdx] = resolveColumnWaterLevel(hf, idx, h);
  const cOff = cellIdx * 3;
  scratch.rgb[cOff] = r;
  scratch.rgb[cOff + 1] = g;
  scratch.rgb[cOff + 2] = b;
};

/** Fills parallel typed column arrays and packed 32-bit material keys for a voxel chunk. */
export const fillChunkColumnScratch = (
  product: WorldProduct,
  originX: number,
  originZ: number,
  stepM: number,
  n: number,
  scratch: ChunkColumnScratch,
): void => {
  const hf = product.heightfield;
  for (let lz = 0; lz < n; lz += 1) {
    const wz = originZ + (lz + 0.5) * stepM;
    const cellRow = lz * n;
    for (let lx = 0; lx < n; lx += 1) {
      const wx = originX + (lx + 0.5) * stepM;
      writeSingleColumnScratch(hf, scratch, cellRow + lx, gridIndexAt(hf, wx, wz), wx, wz);
    }
  }
};
