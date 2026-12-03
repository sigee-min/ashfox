import {
  WORLD_BIOME_IDS,
  type WorldBiomeId,
  type WorldHeightfield,
} from '../../../../compiler/world/contract';
import { smoothstep } from '../../../../math/scalar';
import { clamp01 } from '@ashfox/internal-contracts';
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

export const BIOME_TILE_IDX = Uint8Array.from(
  WORLD_BIOME_IDS.map((b) => atlasTileIndex(BIOME_TILES[b])),
);
const BIOME_TINT_FLAT = Float64Array.from(WORLD_BIOME_IDS.flatMap((b) => BIOME_TINTS[b]));
export const DEFAULT_BIOME_IDX = WORLD_BIOME_IDS.indexOf('temperate_grass');

/**
 * Water surface colour bands (shore foam, shallow, mid, deep) of the QA map renders. The GLB water
 * mesh carries no vertex colour: engines shade depth themselves.
 */
export const WATER_BANDS: readonly (readonly [number, number, number])[] = [
  [0.76, 0.92, 0.96],
  [0.22, 0.68, 0.72],
  [0.14, 0.45, 0.66],
  [0.08, 0.24, 0.48],
];

/** Band index for a water column, or -1 when the column is dry. */
const classifyWaterCell = (
  heights: Float32Array,
  waterTops: Float32Array,
  n: number,
  x: number,
  z: number,
): number => {
  const idx = z * n + x;
  const h = heights[idx]!;
  const wt = waterTops[idx]!;
  if (wt <= h + 0.05) return -1;
  const depth = Math.max(0, wt - h);
  const shoreNeighbor =
    (x > 0 && waterTops[idx - 1]! <= heights[idx - 1]!) ||
    (x + 1 < n && waterTops[idx + 1]! <= heights[idx + 1]!) ||
    (z > 0 && waterTops[idx - n]! <= heights[idx - n]!) ||
    (z + 1 < n && waterTops[idx + n]! <= heights[idx + n]!);
  return classifyWaterBand(depth, shoreNeighbor);
};

const WATER_BAND_GRIDS = new WeakMap<WorldHeightfield, Int8Array>();

/**
 * Water band per heightfield cell (-1 = dry), classified once on the full-resolution grid.
 * The single authority for water wetness and colour: GLB chunk columns, the QA map and the
 * QA perspective view all read it instead of reclassifying their own resampled data.
 */
export const worldWaterBands = (hf: WorldHeightfield): Int8Array => {
  const cached = WATER_BAND_GRIDS.get(hf);
  if (cached) return cached;
  const n = hf.gridSize;
  const bands = new Int8Array(n * n);
  for (let z = 0; z < n; z += 1) {
    for (let x = 0; x < n; x += 1) {
      bands[z * n + x] = classifyWaterCell(hf.heights, hf.waterLevel, n, x, z);
    }
  }
  WATER_BAND_GRIDS.set(hf, bands);
  return bands;
};

export const classifyWaterBand = (depth: number, shore: boolean): number => {
  if (shore && depth <= 2) return 0;
  if (depth <= 3.5) return 1;
  if (depth <= 10) return 2;
  return 3;
};

interface RoadBlockChoice {
  readonly tile: TerrainAtlasTile;
  readonly rgb: readonly [number, number, number];
}

type RoadBlockPaletteStrategy = (roadMaskVal: number, h01: number) => RoadBlockChoice | null;

const COBBLE_CORE_RGB: readonly [number, number, number] = [0.98, 0.96, 0.94];
const COBBLE_PEBBLE_RGB: readonly [number, number, number] = [0.92, 0.91, 0.89];
const PACKED_EARTH_RGB: readonly [number, number, number] = [0.96, 0.94, 0.9];
const DIRT_PATH_OCHRE_RGB: readonly [number, number, number] = [1.0, 0.98, 0.94];
const DIRT_COARSE_RGB: readonly [number, number, number] = [0.96, 0.94, 0.91];
const TRAIL_PEBBLE_RGB: readonly [number, number, number] = [0.92, 0.89, 0.85];
const SAND_PATH_RGB: readonly [number, number, number] = [1, 0.96, 0.84];
const SAND_WARM_RGB: readonly [number, number, number] = [0.96, 0.91, 0.8];

const COBBLE_PALETTE: RoadBlockPaletteStrategy = (roadMaskVal, h01) => {
  if (roadMaskVal >= 0.72) {
    if (h01 < 0.65) return { tile: 'cobble_road', rgb: COBBLE_CORE_RGB };
    if (h01 < 0.85) return { tile: 'riverbed_pebble', rgb: COBBLE_PEBBLE_RGB };
    return { tile: 'dirt_path', rgb: PACKED_EARTH_RGB };
  }
  if (roadMaskVal < 0.25) return null;
  const keep = smoothstep(0.22, 0.72, roadMaskVal);
  if (h01 > keep * 0.92) return null;
  const u = h01 / Math.max(0.01, keep * 0.92);
  if (u < 0.45) return { tile: 'riverbed_pebble', rgb: COBBLE_PEBBLE_RGB };
  if (u < 0.8) return { tile: 'dirt_path', rgb: PACKED_EARTH_RGB };
  return { tile: 'cobble_road', rgb: COBBLE_CORE_RGB };
};

const DIRT_PALETTE: RoadBlockPaletteStrategy = (roadMaskVal, h01) => {
  if (roadMaskVal >= 0.65) {
    if (h01 < 0.6) return { tile: 'dirt_path', rgb: DIRT_PATH_OCHRE_RGB };
    if (h01 < 0.85) return { tile: 'dirt', rgb: DIRT_COARSE_RGB };
    return { tile: 'riverbed_pebble', rgb: TRAIL_PEBBLE_RGB };
  }
  if (roadMaskVal < 0.22) return null;
  const keep = smoothstep(0.2, 0.65, roadMaskVal);
  if (h01 > keep * 0.88) return null;
  const u = h01 / Math.max(0.01, keep * 0.88);
  return u < 0.65
    ? { tile: 'dirt', rgb: DIRT_COARSE_RGB }
    : { tile: 'riverbed_pebble', rgb: TRAIL_PEBBLE_RGB };
};

const GRAVEL_PALETTE: RoadBlockPaletteStrategy = (roadMaskVal, h01) => {
  if (roadMaskVal >= 0.68) {
    if (h01 < 0.7) return { tile: 'riverbed_pebble', rgb: COBBLE_PEBBLE_RGB };
    if (h01 < 0.9) return { tile: 'cobble_road', rgb: COBBLE_CORE_RGB };
    return { tile: 'dirt', rgb: PACKED_EARTH_RGB };
  }
  if (roadMaskVal < 0.24) return null;
  const keep = smoothstep(0.22, 0.68, roadMaskVal);
  if (h01 > keep * 0.9) return null;
  return h01 < keep * 0.6
    ? { tile: 'riverbed_pebble', rgb: COBBLE_PEBBLE_RGB }
    : { tile: 'dirt', rgb: PACKED_EARTH_RGB };
};

const SAND_PALETTE: RoadBlockPaletteStrategy = (roadMaskVal, h01) => {
  if (roadMaskVal >= 0.65) {
    if (h01 < 0.75) return { tile: 'beach_sand', rgb: SAND_PATH_RGB };
    if (h01 < 0.9) return { tile: 'terracotta', rgb: SAND_WARM_RGB };
    return { tile: 'riverbed_pebble', rgb: TRAIL_PEBBLE_RGB };
  }
  if (roadMaskVal < 0.22) return null;
  const keep = smoothstep(0.2, 0.65, roadMaskVal);
  return h01 <= keep * 0.85 ? { tile: 'beach_sand', rgb: SAND_PATH_RGB } : null;
};

/**
 * Authoritative Minecraft-style road block palette strategies keyed by encoded roadSurface:
 * `0 = cobble`, `1 = dirt`, `2 = stone`, `3 = gravel`, `4 = sand`.
 */
const ROAD_BLOCK_PALETTES: readonly RoadBlockPaletteStrategy[] = [
  COBBLE_PALETTE,
  DIRT_PALETTE,
  COBBLE_PALETTE,
  GRAVEL_PALETTE,
  SAND_PALETTE,
];

const cellBlockHash = (wx: number, wz: number): number => {
  const ix = Math.floor(wx);
  const iz = Math.floor(wz);
  let h = (Math.imul(ix, 374761393) ^ Math.imul(iz, 668265263) ^ 1442695041) | 0;
  h = Math.imul(h ^ (h >>> 13), 1274126177);
  return (h ^ (h >>> 16)) >>> 0;
};

interface CellSurfaceResult {
  readonly tile: TerrainAtlasTile;
  readonly tileIdx: number;
  readonly isRoad: boolean;
}

/**
 * Single authoritative surface resolver shared by glTF chunk meshing and QA sampling.
 * Writes normalized linear tint `[r, g, b]` into `outRgb` without per-cell allocations.
 */
export const resolveTerrainOrRoadCell = (
  biomeIdx: number,
  roadMaskVal: number,
  roadSurfaceIdx: number,
  wx: number,
  wz: number,
  outRgb: Float64Array,
): CellSurfaceResult => {
  if (roadMaskVal >= 0.22) {
    const hash = cellBlockHash(wx, wz);
    const h01 = hash / 4294967296;
    const strategy = ROAD_BLOCK_PALETTES[roadSurfaceIdx] ?? COBBLE_PALETTE;
    const choice = strategy(roadMaskVal, h01);
    if (choice) {
      const valueJitter = 0.93 + (((hash >>> 8) & 0x1f) / 31) * 0.13;
      outRgb[0] = clamp01(choice.rgb[0] * valueJitter);
      outRgb[1] = clamp01(choice.rgb[1] * valueJitter);
      outRgb[2] = clamp01(choice.rgb[2] * valueJitter);
      return { tile: choice.tile, tileIdx: atlasTileIndex(choice.tile), isRoad: true };
    }
  }
  const safeBiome = biomeIdx < BIOME_TILE_IDX.length ? biomeIdx : DEFAULT_BIOME_IDX;
  const bOff = safeBiome * 3;
  outRgb[0] = BIOME_TINT_FLAT[bOff]!;
  outRgb[1] = BIOME_TINT_FLAT[bOff + 1]!;
  outRgb[2] = BIOME_TINT_FLAT[bOff + 2]!;
  return {
    tile: BIOME_TILES[WORLD_BIOME_IDS[safeBiome]!] ?? 'grass_top',
    tileIdx: BIOME_TILE_IDX[safeBiome]!,
    isRoad: false,
  };
};
