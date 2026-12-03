import type { WorldProduct } from '../../../../compiler/world/contract';
import { sampleGridBilinear } from '../../../../compiler/world/noise';
import {
  BIOME_TILE_IDX,
  DEFAULT_BIOME_IDX,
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
  waterBands: Int8Array;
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
    waterBands: new Int8Array(cellCount),
  };
};

/** Samples only the quantized 1m elevation of a voxel column without material/key allocation. */
export const sampleVoxelColumnHeight = (product: WorldProduct, wx: number, wz: number): number => {
  const hf = product.heightfield;
  return Math.round(sampleGridBilinear(hf.heights, hf.gridSize, hf.size, wx, wz));
};

const clampGridCoord = (val: number, maxGrid: number): number =>
  val < 0 ? 0 : val > maxGrid ? maxGrid : val;

const CELL_TINT_SCRATCH = new Float64Array(3);

const writeSingleColumnScratch = (
  hf: WorldProduct['heightfield'],
  waterBands: Int8Array,
  scratch: ChunkColumnScratch,
  cellIdx: number,
  idx: number,
  wx: number,
  wz: number,
): void => {
  const rawH = Math.round(sampleGridBilinear(hf.heights, hf.gridSize, hf.size, wx, wz));
  const cellH = hf.heights[idx]!;
  const waterRaw = hf.waterLevel[idx]!;
  const band = waterBands[idx]!;
  const isWettedRiver = hf.riverMask[idx]! >= 0.22 && band >= 0;
  const h = isWettedRiver ? Math.min(rawH, Math.round(cellH)) : rawH;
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
  const skyVis = hf.skylight[idx]!;
  const moistTint = isRoad ? 1 : 0.92 + hf.moisture[idx]! * 0.1;
  const valleyW = Math.max(0, 1 - Math.min(1, Math.max(0, (skyVis - 0.35) / 0.5)));
  const ridgeW = Math.max(0, Math.min(1, (skyVis - 0.72) / 0.28));
  const skyLight = 0.68 + skyVis * 0.36;
  const r = Math.min(
    1,
    CELL_TINT_SCRATCH[0]! * moistTint * skyLight * (1 - valleyW * 0.14 + ridgeW * 0.05),
  );
  const g = Math.min(
    1,
    CELL_TINT_SCRATCH[1]! * moistTint * skyLight * (1 - valleyW * 0.07 + ridgeW * 0.02),
  );
  const b = Math.min(1, CELL_TINT_SCRATCH[2]! * skyLight * (1 + valleyW * 0.06 - ridgeW * 0.03));
  const qr = Math.round(r * 16);
  const qg = Math.round(g * 16);
  const qb = Math.round(b * 16);
  scratch.heights[cellIdx] = h;
  scratch.biomes[cellIdx] = biomeIdx;
  scratch.tiles[cellIdx] = tileIdx;
  scratch.flags[cellIdx] = hf.cavePortalMask[idx] === 1 ? 1 : 0;
  scratch.keys[cellIdx] =
    (((tileIdx & 0xf) << 15) | ((qr & 0x1f) << 10) | ((qg & 0x1f) << 5) | (qb & 0x1f)) >>> 0;
  scratch.waterTops[cellIdx] = band >= 0 ? waterRaw : -1e6;
  scratch.waterBands[cellIdx] = band;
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
  const half = hf.size * 0.5;
  const invCell = 1 / hf.cellSize;
  const maxGrid = hf.gridSize - 1;
  const waterBands = worldWaterBands(hf);
  for (let lz = 0; lz < n; lz += 1) {
    const wz = originZ + (lz + 0.5) * stepM;
    const gz = clampGridCoord(Math.round((wz + half) * invCell), maxGrid);
    const gridRow = gz * hf.gridSize;
    const cellRow = lz * n;
    for (let lx = 0; lx < n; lx += 1) {
      const wx = originX + (lx + 0.5) * stepM;
      const gx = clampGridCoord(Math.round((wx + half) * invCell), maxGrid);
      writeSingleColumnScratch(hf, waterBands, scratch, cellRow + lx, gridRow + gx, wx, wz);
    }
  }
};
