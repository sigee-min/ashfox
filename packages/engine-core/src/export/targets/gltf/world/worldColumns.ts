import {
  WORLD_BIOME_IDS,
  type WorldBiomeId,
  type WorldProduct,
} from '../../../../compiler/world/contract';
import { sampleGridBilinear } from '../../../../compiler/world/noise';
import { atlasTileIndex, type TerrainAtlasTile } from './worldAtlas';

const BIOME_TILES: Readonly<Record<WorldBiomeId, TerrainAtlasTile>> = {
  ocean_floor: 'riverbed_pebble',
  beach_sand: 'beach_sand',
  temperate_grass: 'grass_top',
  temperate_forest: 'moss',
  alpine_rock: 'alpine_rock',
  snow_peak: 'snow_top',
  tundra: 'tundra_lichen',
  desert_sand: 'terracotta',
  savanna: 'tundra_lichen',
  tropical_rainforest: 'grass_top',
  volcanic_basalt: 'volcanic_ash',
  riverbed: 'riverbed_pebble',
};

const BIOME_TINTS: Readonly<Record<WorldBiomeId, readonly [number, number, number]>> = {
  ocean_floor: [0.85, 0.9, 0.94],
  beach_sand: [1, 0.98, 0.94],
  temperate_grass: [0.96, 1, 0.94],
  temperate_forest: [0.88, 0.96, 0.88],
  alpine_rock: [0.98, 0.98, 1],
  snow_peak: [1, 1, 1],
  tundra: [0.95, 0.97, 0.93],
  desert_sand: [1, 0.96, 0.9],
  savanna: [1, 0.98, 0.88],
  tropical_rainforest: [0.86, 0.98, 0.84],
  volcanic_basalt: [0.92, 0.9, 0.94],
  riverbed: [0.9, 0.95, 0.98],
};

const ROAD_SURFACE_STYLE: readonly (readonly [
  TerrainAtlasTile,
  readonly [number, number, number],
])[] = [
  ['cobble_road', [0.98, 0.96, 0.94]],
  ['grass_lip', [0.84, 0.64, 0.44]],
  ['alpine_rock', [0.96, 0.97, 0.99]],
  ['riverbed_pebble', [0.94, 0.92, 0.88]],
  ['beach_sand', [1, 0.94, 0.72]],
];

const BIOME_TILE_IDX = Uint8Array.from(WORLD_BIOME_IDS.map((b) => atlasTileIndex(BIOME_TILES[b])));
const BIOME_TINT_FLAT = Float64Array.from(WORLD_BIOME_IDS.flatMap((b) => BIOME_TINTS[b]));
const ROAD_TILE_IDX = Uint8Array.from(ROAD_SURFACE_STYLE.map(([tile]) => atlasTileIndex(tile)));
const ROAD_TINT_FLAT = Float64Array.from(ROAD_SURFACE_STYLE.flatMap(([, rgb]) => rgb));
const DEFAULT_BIOME_IDX = WORLD_BIOME_IDS.indexOf('temperate_grass');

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

const writeSingleColumnScratch = (
  hf: WorldProduct['heightfield'],
  scratch: ChunkColumnScratch,
  cellIdx: number,
  idx: number,
  wx: number,
  wz: number,
): void => {
  const h = Math.round(sampleGridBilinear(hf.heights, hf.gridSize, hf.size, wx, wz));
  const rawBiome = hf.biomes[idx]!;
  const biomeIdx = rawBiome < BIOME_TILE_IDX.length ? rawBiome : DEFAULT_BIOME_IDX;
  const isRoad = hf.roadMask[idx]! > 0.45;
  const rawRoad = hf.roadSurface[idx]!;
  const roadIdx = rawRoad < ROAD_TILE_IDX.length ? rawRoad : 0;
  const tileIdx = isRoad ? ROAD_TILE_IDX[roadIdx]! : BIOME_TILE_IDX[biomeIdx]!;
  const tintOff = (isRoad ? roadIdx : biomeIdx) * 3;
  const tintSrc = isRoad ? ROAD_TINT_FLAT : BIOME_TINT_FLAT;
  const skyVis = hf.skylight[idx]!;
  const moistTint = 0.92 + hf.moisture[idx]! * 0.1;
  const valleyW = Math.max(0, 1 - Math.min(1, Math.max(0, (skyVis - 0.35) / 0.5)));
  const ridgeW = Math.max(0, Math.min(1, (skyVis - 0.72) / 0.28));
  const skyLight = 0.68 + skyVis * 0.36;
  const r = Math.min(
    1,
    tintSrc[tintOff]! * moistTint * skyLight * (1 - valleyW * 0.14 + ridgeW * 0.05),
  );
  const g = Math.min(
    1,
    tintSrc[tintOff + 1]! * moistTint * skyLight * (1 - valleyW * 0.07 + ridgeW * 0.02),
  );
  const b = Math.min(1, tintSrc[tintOff + 2]! * skyLight * (1 + valleyW * 0.06 - ridgeW * 0.03));
  const qr = Math.round(r * 16);
  const qg = Math.round(g * 16);
  const qb = Math.round(b * 16);
  scratch.heights[cellIdx] = h;
  scratch.biomes[cellIdx] = biomeIdx;
  scratch.tiles[cellIdx] = tileIdx;
  scratch.flags[cellIdx] = hf.cavePortalMask[idx] === 1 ? 1 : 0;
  scratch.keys[cellIdx] =
    (((tileIdx & 0xf) << 15) | ((qr & 0x1f) << 10) | ((qg & 0x1f) << 5) | (qb & 0x1f)) >>> 0;
  const waterRaw = hf.waterLevel[idx]!;
  scratch.waterTops[cellIdx] = waterRaw > h + 0.05 ? waterRaw : -1e6;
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
  for (let lz = 0; lz < n; lz += 1) {
    const wz = originZ + (lz + 0.5) * stepM;
    const gz = clampGridCoord(Math.round((wz + half) * invCell), maxGrid);
    const gridRow = gz * hf.gridSize;
    const cellRow = lz * n;
    for (let lx = 0; lx < n; lx += 1) {
      const wx = originX + (lx + 0.5) * stepM;
      const gx = clampGridCoord(Math.round((wx + half) * invCell), maxGrid);
      writeSingleColumnScratch(hf, scratch, cellRow + lx, gridRow + gx, wx, wz);
    }
  }
};
