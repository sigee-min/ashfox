import {
  WORLD_BIOME_IDS,
  type WorldBiomeId,
  type WorldHeightfield,
} from '../../../../compiler/world/contract';
import { fbm2d, hash2d } from '../../../../compiler/world/noise';
import { smoothstep } from '../../../../math/scalar';
import {
  atlasSlotIndex,
  atlasTileIndex,
  type TerrainAtlasSlot,
  type TerrainAtlasTile,
} from './worldAtlas';
import { blockPaletteUnit, worldBlockHash } from './worldBlockHash';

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

// Biomes whose albedo differs from their tile's base slot render a variant slot instead.
const BIOME_SLOT_OVERRIDES: Readonly<Partial<Record<WorldBiomeId, TerrainAtlasSlot>>> = {
  tropical_rainforest: 'grass_top_tropical',
};

export const BIOME_TILE_IDX = Uint8Array.from(
  WORLD_BIOME_IDS.map((b) => atlasTileIndex(BIOME_TILES[b])),
);
const BIOME_SLOT_IDX = Uint8Array.from(
  WORLD_BIOME_IDS.map((b) => atlasSlotIndex(BIOME_SLOT_OVERRIDES[b] ?? BIOME_TILES[b])),
);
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

type RoadBlockPaletteStrategy = (roadMaskVal: number, h01: number) => TerrainAtlasTile | null;

const COBBLE_PALETTE: RoadBlockPaletteStrategy = (roadMaskVal, h01) => {
  if (roadMaskVal >= 0.72) {
    if (h01 < 0.65) return 'cobble_road';
    if (h01 < 0.85) return 'riverbed_pebble';
    return 'dirt_path';
  }
  if (roadMaskVal < 0.25) return null;
  const keep = smoothstep(0.22, 0.72, roadMaskVal);
  if (h01 > keep * 0.92) return null;
  const u = h01 / Math.max(0.01, keep * 0.92);
  if (u < 0.45) return 'riverbed_pebble';
  if (u < 0.8) return 'dirt_path';
  return 'cobble_road';
};

const DIRT_PALETTE: RoadBlockPaletteStrategy = (roadMaskVal, h01) => {
  if (roadMaskVal >= 0.65) {
    if (h01 < 0.6) return 'dirt_path';
    if (h01 < 0.85) return 'dirt';
    return 'riverbed_pebble';
  }
  if (roadMaskVal < 0.22) return null;
  const keep = smoothstep(0.2, 0.65, roadMaskVal);
  if (h01 > keep * 0.88) return null;
  const u = h01 / Math.max(0.01, keep * 0.88);
  return u < 0.65 ? 'dirt' : 'riverbed_pebble';
};

const GRAVEL_PALETTE: RoadBlockPaletteStrategy = (roadMaskVal, h01) => {
  if (roadMaskVal >= 0.68) {
    if (h01 < 0.7) return 'riverbed_pebble';
    if (h01 < 0.9) return 'cobble_road';
    return 'dirt';
  }
  if (roadMaskVal < 0.24) return null;
  const keep = smoothstep(0.22, 0.68, roadMaskVal);
  if (h01 > keep * 0.9) return null;
  return h01 < keep * 0.6 ? 'riverbed_pebble' : 'dirt';
};

const SAND_PALETTE: RoadBlockPaletteStrategy = (roadMaskVal, h01) => {
  if (roadMaskVal >= 0.65) {
    if (h01 < 0.75) return 'beach_sand';
    if (h01 < 0.9) return 'terracotta';
    return 'riverbed_pebble';
  }
  if (roadMaskVal < 0.22) return null;
  const keep = smoothstep(0.2, 0.65, roadMaskVal);
  return h01 <= keep * 0.85 ? 'beach_sand' : null;
};

const STONE_PALETTE: RoadBlockPaletteStrategy = (roadMaskVal, h01) => {
  if (roadMaskVal >= 0.72) {
    if (h01 < 0.52) return 'alpine_rock';
    if (h01 < 0.84) return 'cobble_road';
    return 'riverbed_pebble';
  }
  if (roadMaskVal < 0.25) return null;
  const keep = smoothstep(0.22, 0.72, roadMaskVal);
  if (h01 > keep * 0.92) return null;
  return h01 < keep * 0.55 ? 'cobble_road' : 'riverbed_pebble';
};

/**
 * Authoritative Minecraft-style road block palette strategies keyed by encoded roadSurface:
 * `0 = cobble`, `1 = dirt`, `2 = stone`, `3 = gravel`, `4 = sand`.
 */
const ROAD_BLOCK_PALETTES: readonly RoadBlockPaletteStrategy[] = [
  COBBLE_PALETTE,
  DIRT_PALETTE,
  STONE_PALETTE,
  GRAVEL_PALETTE,
  SAND_PALETTE,
];

/** The surface block a column resolves: its world x/z, the integer top block y and the seed. */
interface SurfaceBlock {
  readonly wx: number;
  readonly wz: number;
  readonly y: number;
  readonly seed: number;
}

interface CellSurfaceResult {
  readonly tile: TerrainAtlasTile;
  readonly tileIdx: number;
  /** Atlas slot the cell renders: its tile, or a variant carrying the biome's albedo. */
  readonly slotIdx: number;
  readonly isRoad: boolean;
}

/** Vertical strata layers beneath a column's top tile: 1 m cap, mid-depth transition, and deep bedrock. */
interface SurfaceStrata {
  readonly topCap: TerrainAtlasTile;
  readonly midLayer: TerrainAtlasTile;
  readonly deepLayer: TerrainAtlasTile;
}

/** Maximum depth (blocks below top layer) that risers display `midLayer` before switching to `deepLayer`. */
export const STRATA_MID_DEPTH = 3;

const STRATA_ROCK: SurfaceStrata = {
  topCap: 'alpine_cliff',
  midLayer: 'alpine_cliff',
  deepLayer: 'alpine_cliff',
};
const STRATA_BASALT: SurfaceStrata = {
  topCap: 'dark_basalt',
  midLayer: 'dark_basalt',
  deepLayer: 'dark_basalt',
};
const STRATA_CAVE: SurfaceStrata = {
  topCap: 'cave_stone',
  midLayer: 'cave_stone',
  deepLayer: 'alpine_cliff',
};
const STRATA_SOIL: SurfaceStrata = {
  topCap: 'grass_lip',
  midLayer: 'dirt',
  deepLayer: 'alpine_cliff',
};
const STRATA_DIRT: SurfaceStrata = {
  topCap: 'dirt',
  midLayer: 'dirt',
  deepLayer: 'alpine_cliff',
};
const STRATA_SAND: SurfaceStrata = {
  topCap: 'beach_sand',
  midLayer: 'terracotta',
  deepLayer: 'alpine_cliff',
};
const STRATA_TERRACOTTA: SurfaceStrata = {
  topCap: 'terracotta',
  midLayer: 'terracotta',
  deepLayer: 'terracotta',
};

/** Exhaustive side-strata mapping covering every `TerrainAtlasTile` entry. */
export const TERRAIN_SURFACE_STRATA: Readonly<Record<TerrainAtlasTile, SurfaceStrata>> = {
  grass_top: STRATA_SOIL,
  grass_lip: STRATA_SOIL,
  moss: STRATA_SOIL,
  snow_top: { topCap: 'snow_lip', midLayer: 'dirt', deepLayer: 'alpine_cliff' },
  snow_lip: { topCap: 'snow_lip', midLayer: 'dirt', deepLayer: 'alpine_cliff' },
  alpine_rock: STRATA_ROCK,
  dark_basalt: STRATA_BASALT,
  terracotta: STRATA_TERRACOTTA,
  beach_sand: STRATA_SAND,
  cobble_road: STRATA_ROCK,
  riverbed_pebble: STRATA_ROCK,
  tundra_lichen: STRATA_ROCK,
  volcanic_ash: STRATA_BASALT,
  cave_stone: STRATA_CAVE,
  bridge_timber: {
    topCap: 'bridge_timber',
    midLayer: 'dirt',
    deepLayer: 'alpine_cliff',
  },
  bridge_arch: {
    topCap: 'bridge_arch',
    midLayer: 'alpine_cliff',
    deepLayer: 'alpine_cliff',
  },
  dirt: STRATA_DIRT,
  dirt_path: STRATA_DIRT,
  alpine_cliff: STRATA_ROCK,
  alpine_cliff_b: STRATA_ROCK,
  alpine_cliff_c: STRATA_ROCK,
  alpine_cliff_d: STRATA_ROCK,
  dark_basalt_b: STRATA_BASALT,
  dark_basalt_c: STRATA_BASALT,
  dark_basalt_d: STRATA_BASALT,
  cave_stone_b: STRATA_CAVE,
  cave_stone_c: STRATA_CAVE,
  cave_stone_d: STRATA_CAVE,
};

const tileResult = (tile: TerrainAtlasTile, isRoad = false): CellSurfaceResult => {
  const tileIdx = atlasTileIndex(tile);
  return { tile, tileIdx, slotIdx: tileIdx, isRoad };
};

const MOUNTAIN_SURFACE_BIOMES: ReadonlySet<WorldBiomeId> = new Set([
  'alpine_rock',
  'snow_peak',
  'tundra',
  'desert_sand',
  'savanna',
]);

const pickMidSlopeSurface = (alt: number, patch: number, grain: number): TerrainAtlasTile => {
  if (patch < -0.2) return 'alpine_rock';
  if (patch > 0.24) return 'terracotta';
  if (alt > 22 && patch > -0.05) return 'tundra_lichen';
  return grain > 0.65 ? 'dirt' : 'moss';
};

const pickGentleFoothillSurface = (
  isForest: boolean,
  patch: number,
  grain: number,
): TerrainAtlasTile => {
  if (isForest) {
    if (patch < -0.28) return 'grass_top';
    if (patch > 0.3 && grain > 0.45) return 'terracotta';
    return grain > 0.74 ? 'dirt' : 'moss';
  }
  if (patch > 0.32) return grain > 0.42 ? 'terracotta' : 'dirt';
  return patch < -0.22 ? 'moss' : 'grass_top';
};

const pickFoothillSurface = (
  isForest: boolean,
  ny: number,
  alt: number,
  patch: number,
  grain: number,
): TerrainAtlasTile => {
  if (ny < 0.68) return patch > 0.34 && grain > 0.45 ? 'alpine_cliff' : 'alpine_rock';
  if (ny < 0.85) return pickMidSlopeSurface(alt, patch, grain);
  return pickGentleFoothillSurface(isForest, patch, grain);
};

const pickTundraSurface = (
  ny: number,
  strata: number,
  patch: number,
  grain: number,
): TerrainAtlasTile => {
  if (ny < 0.74)
    return strata > 0.62 && patch > 0.05 && grain > 0.38 ? 'alpine_cliff' : 'alpine_rock';
  if (patch > 0.36 && grain > 0.35) return 'dirt';
  return patch < -0.26 ? 'moss' : 'tundra_lichen';
};

const pickAridOrTundraSurface = (
  biome: WorldBiomeId,
  ny: number,
  strata: number,
  patch: number,
  grain: number,
): TerrainAtlasTile => {
  if (biome === 'tundra') return pickTundraSurface(ny, strata, patch, grain);
  if (ny < 0.84) {
    if (strata > 0.18 && grain > 0.25) return 'terracotta';
    return strata < -0.58 ? 'alpine_rock' : 'dirt';
  }
  if (biome === 'savanna') return 'tundra_lichen';
  return patch > 0.1 ? 'terracotta' : 'beach_sand';
};

const pickSnowPeakSurface = (ny: number, strata: number, grain: number): TerrainAtlasTile => {
  if (ny >= 0.7) return 'snow_top';
  if (strata < -0.78 && grain > 0.45) return 'dark_basalt';
  return strata > 0.78 && grain > 0.45 ? 'alpine_cliff' : 'alpine_rock';
};

const pickMountainSurface = (
  biome: WorldBiomeId,
  ny: number,
  alt: number,
  y: number,
  patch: number,
  grain: number,
): TerrainAtlasTile => {
  const strata = Math.sin((y + patch * 5.5) * 0.42) + 0.45 * Math.cos((y - grain * 3.0) * 0.19);
  if (biome === 'snow_peak') return pickSnowPeakSurface(ny, strata, grain);
  if (biome !== 'alpine_rock') return pickAridOrTundraSurface(biome, ny, strata, patch, grain);
  if (ny < 0.36 && strata < -0.78 && grain > 0.32) return 'dark_basalt';
  if (strata > 0.64 && patch > 0.04 && grain > 0.36) return 'alpine_cliff';
  if (alt < 52 && strata > 0.95 && patch > 0.3 && grain > 0.65) return 'dirt';
  if (ny >= 0.85 && alt < 64 && patch < -0.22) return 'tundra_lichen';
  return 'alpine_rock';
};

const pickShoreSurface = (
  riverVal: number,
  alt: number,
  grain: number,
): TerrainAtlasTile | null => {
  if (riverVal >= 0.15) return 'riverbed_pebble';
  if (alt > 22) return null;
  if (grain > 0.52) return 'riverbed_pebble';
  return grain > 0.24 ? 'beach_sand' : 'dirt';
};

const pickShoreOrGeologyTile = (
  biome: WorldBiomeId,
  riverVal: number,
  ny: number,
  alt: number,
  block: SurfaceBlock,
): TerrainAtlasTile | null => {
  const grain = hash2d(Math.floor(block.wx), Math.floor(block.wz), block.seed + 719);
  if (riverVal > 0.05 && riverVal < 0.35 && biome !== 'snow_peak' && biome !== 'volcanic_basalt') {
    const shore = pickShoreSurface(riverVal, alt, grain);
    if (shore) return shore;
  }
  const isFoothill = biome === 'temperate_grass' || biome === 'temperate_forest';
  if (!isFoothill && !MOUNTAIN_SURFACE_BIOMES.has(biome)) return null;
  const patch = fbm2d(block.wx * 0.045, block.wz * 0.045, block.seed + 311, 1);
  return isFoothill
    ? pickFoothillSurface(biome === 'temperate_forest', ny, alt, patch, grain)
    : pickMountainSurface(biome, ny, alt, block.y, patch, grain);
};

/** Single authoritative surface resolver shared by glTF chunk meshing and QA sampling. */
export const resolveTerrainOrRoadCell = (
  biomeIdx: number,
  roadMaskVal: number,
  roadSurfaceIdx: number,
  block: SurfaceBlock,
): CellSurfaceResult => {
  if (roadMaskVal >= 0.22) {
    const hash = worldBlockHash(Math.floor(block.wx), block.y, Math.floor(block.wz), block.seed);
    const h01 = blockPaletteUnit(hash);
    const strategy = ROAD_BLOCK_PALETTES[roadSurfaceIdx] ?? COBBLE_PALETTE;
    const tile = strategy(roadMaskVal, h01);
    if (tile) return tileResult(tile, true);
  }
  const safeBiome = biomeIdx < BIOME_TILE_IDX.length ? biomeIdx : DEFAULT_BIOME_IDX;
  return {
    tile: BIOME_TILES[WORLD_BIOME_IDS[safeBiome]!] ?? 'grass_top',
    tileIdx: BIOME_TILE_IDX[safeBiome]!,
    slotIdx: BIOME_SLOT_IDX[safeBiome]!,
    isRoad: false,
  };
};

/**
 * Resolves a terrain column's surface tile using road mask first, then altitude + slope geological
 * painting (terracotta/earth foothill patches, weathered strata rock cliffs, natural snow shelves).
 */
export const resolveColumnSurface = (
  hf: WorldHeightfield,
  idx: number,
  block: SurfaceBlock,
): CellSurfaceResult => {
  const rawBiome = hf.biomes[idx]!;
  const safeBiome = rawBiome < BIOME_TILE_IDX.length ? rawBiome : DEFAULT_BIOME_IDX;
  const roadVal = hf.roadMask[idx]!;
  if (roadVal >= 0.22) {
    return resolveTerrainOrRoadCell(safeBiome, roadVal, hf.roadSurface[idx]!, block);
  }
  const biome = WORLD_BIOME_IDS[safeBiome]!;
  const ny = hf.normals ? Math.max(0.01, hf.normals[idx * 3 + 1]!) : 1;
  const alt = block.y + 1 - (hf.seaLevel ?? 0);
  const geoTile = pickShoreOrGeologyTile(biome, hf.riverMask[idx]!, ny, alt, block);
  return geoTile ? tileResult(geoTile, false) : resolveTerrainOrRoadCell(safeBiome, 0, 0, block);
};
