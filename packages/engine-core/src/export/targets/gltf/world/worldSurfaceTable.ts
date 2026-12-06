import { smoothstep } from '@ashfox/internal-contracts';
import {
  WORLD_BIOME_IDS,
  type WorldBiomeId,
  type WorldHeightfield,
} from '../../../../compiler/world/contract';
import { fbm2d } from '../../../../compiler/world/noise';
import {
  atlasSlotIndex,
  atlasTileIndex,
  type TerrainAtlasSlot,
  type TerrainAtlasTile,
} from './worldAtlas';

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

const COBBLE_PALETTE: RoadBlockPaletteStrategy = (roadMaskVal, p01) => {
  if (roadMaskVal >= 0.52) return 'cobble_road';
  if (roadMaskVal < 0.25) return null;
  const keep = smoothstep(0.22, 0.52, roadMaskVal);
  if (p01 > keep * 0.92) return null;
  return p01 < keep * 0.45 ? 'dirt_path' : 'cobble_road';
};

const DIRT_PALETTE: RoadBlockPaletteStrategy = (roadMaskVal, p01) => {
  if (roadMaskVal >= 0.56) return p01 > 0.88 ? 'dirt' : 'dirt_path';
  if (roadMaskVal < 0.22) return null;
  const keep = smoothstep(0.2, 0.56, roadMaskVal);
  return p01 <= keep * 0.88 ? 'dirt' : null;
};

const GRAVEL_PALETTE: RoadBlockPaletteStrategy = (roadMaskVal, p01) => {
  if (roadMaskVal >= 0.58) return p01 > 0.86 ? 'cobble_road' : 'riverbed_pebble';
  if (roadMaskVal < 0.24) return null;
  const keep = smoothstep(0.22, 0.58, roadMaskVal);
  if (p01 > keep * 0.9) return null;
  return p01 < keep * 0.55 ? 'dirt' : 'riverbed_pebble';
};

const SAND_PALETTE: RoadBlockPaletteStrategy = (roadMaskVal, p01) => {
  if (roadMaskVal >= 0.56) return p01 > 0.9 ? 'dirt_path' : 'beach_sand';
  if (roadMaskVal < 0.22) return null;
  const keep = smoothstep(0.2, 0.56, roadMaskVal);
  return p01 <= keep * 0.85 ? 'beach_sand' : null;
};

const STONE_PALETTE: RoadBlockPaletteStrategy = (roadMaskVal, p01) => {
  if (roadMaskVal >= 0.6) return p01 > 0.85 ? 'cobble_road' : 'alpine_rock';
  if (roadMaskVal < 0.25) return null;
  const keep = smoothstep(0.22, 0.6, roadMaskVal);
  if (p01 > keep * 0.92) return null;
  return p01 < keep * 0.5 ? 'cobble_road' : 'riverbed_pebble';
};

const ASPHALT_PALETTE: RoadBlockPaletteStrategy = (roadMaskVal, p01) => {
  if (roadMaskVal >= 0.72) return 'asphalt_road';
  if (roadMaskVal >= 0.45) return 'concrete_slab';
  if (roadMaskVal < 0.25) return null;
  return p01 <= smoothstep(0.22, 0.52, roadMaskVal) * 0.85 ? 'concrete_slab' : null;
};

const CONCRETE_PALETTE: RoadBlockPaletteStrategy = (roadMaskVal, p01) => {
  if (roadMaskVal >= 0.52) return 'concrete_slab';
  if (roadMaskVal < 0.25) return null;
  return p01 <= smoothstep(0.22, 0.55, roadMaskVal) * 0.85 ? 'concrete_slab' : null;
};

/**
 * Authoritative Minecraft-style road block palette strategies keyed by encoded roadSurface:
 * `0 = cobble`, `1 = dirt`, `2 = stone`, `3 = gravel`, `4 = sand`, `5 = asphalt`, `6 = concrete`.
 */
const ROAD_BLOCK_PALETTES: readonly RoadBlockPaletteStrategy[] = [
  COBBLE_PALETTE,
  DIRT_PALETTE,
  STONE_PALETTE,
  GRAVEL_PALETTE,
  SAND_PALETTE,
  ASPHALT_PALETTE,
  CONCRETE_PALETTE,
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
  moss: { topCap: 'moss_lip', midLayer: 'dirt', deepLayer: 'alpine_cliff' },
  moss_lip: { topCap: 'moss_lip', midLayer: 'dirt', deepLayer: 'alpine_cliff' },
  snow_top: { topCap: 'snow_lip', midLayer: 'dirt', deepLayer: 'alpine_cliff' },
  snow_lip: { topCap: 'snow_lip', midLayer: 'dirt', deepLayer: 'alpine_cliff' },
  alpine_rock: STRATA_ROCK,
  dark_basalt: STRATA_BASALT,
  terracotta: STRATA_TERRACOTTA,
  beach_sand: STRATA_SAND,
  cobble_road: STRATA_ROCK,
  asphalt_road: STRATA_ROCK,
  concrete_slab: STRATA_ROCK,
  riverbed_pebble: STRATA_ROCK,
  tundra_lichen: STRATA_ROCK,
  volcanic_ash: STRATA_BASALT,
  cave_stone: STRATA_CAVE,
  bridge_timber: { topCap: 'bridge_timber', midLayer: 'dirt', deepLayer: 'alpine_cliff' },
  bridge_arch: { topCap: 'bridge_arch', midLayer: 'alpine_cliff', deepLayer: 'alpine_cliff' },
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

const MOUNTAIN_SURFACE_BIOMES = new Set<WorldBiomeId>([
  'alpine_rock',
  'snow_peak',
  'tundra',
  'desert_sand',
  'savanna',
]);

const pickMidSlopeSurface = (alt: number, patch: number, detail: number): TerrainAtlasTile => {
  if (patch < -0.25) return 'alpine_rock';
  if (alt > 24 && patch > 0.1) return 'tundra_lichen';
  if (patch > 0.45 && detail > 0.58) return 'dirt';
  return patch > 0.15 ? 'moss' : 'grass_top';
};

const pickGentleFoothillSurface = (
  isForest: boolean,
  patch: number,
  detail: number,
): TerrainAtlasTile => {
  if (isForest) return patch > 0.42 && detail > 0.52 ? 'moss' : 'grass_top';
  return patch > 0.56 && detail > 0.56 ? 'moss' : 'grass_top';
};

const pickFoothillSurface = (
  isForest: boolean,
  ny: number,
  alt: number,
  patch: number,
  detail: number,
): TerrainAtlasTile => {
  if (ny < 0.64) return patch > 0.34 && detail > 0.52 ? 'alpine_cliff' : 'alpine_rock';
  if (ny < 0.8) return pickMidSlopeSurface(alt, patch, detail);
  return pickGentleFoothillSurface(isForest, patch, detail);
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
  return biome === 'savanna' ? 'tundra_lichen' : patch > 0.1 ? 'terracotta' : 'beach_sand';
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
  return grain > 0.52 ? 'riverbed_pebble' : grain > 0.24 ? 'beach_sand' : 'dirt';
};

const pickShoreOrGeologyTile = (
  biome: WorldBiomeId,
  riverVal: number,
  ny: number,
  alt: number,
  block: SurfaceBlock,
): TerrainAtlasTile | null => {
  const detail = Math.min(
    1,
    Math.max(0, fbm2d(block.wx * 0.08, block.wz * 0.08, block.seed + 719, 2) * 0.5 + 0.5),
  );
  if (riverVal > 0.08 && riverVal < 0.35 && biome !== 'snow_peak' && biome !== 'volcanic_basalt') {
    const shore = pickShoreSurface(riverVal, alt, detail);
    if (shore) return shore;
  }
  const isFoothill = biome === 'temperate_grass' || biome === 'temperate_forest';
  if (!isFoothill && !MOUNTAIN_SURFACE_BIOMES.has(biome)) return null;
  const patch = fbm2d(block.wx * 0.03, block.wz * 0.03, block.seed + 311, 2);
  return isFoothill
    ? pickFoothillSurface(biome === 'temperate_forest', ny, alt, patch, detail)
    : pickMountainSurface(biome, ny, alt, block.y, patch, detail);
};

/** Single authoritative surface resolver shared by glTF chunk meshing and QA sampling. */
export const resolveTerrainOrRoadCell = (
  biomeIdx: number,
  roadMaskVal: number,
  roadSurfaceIdx: number,
  block: SurfaceBlock,
): CellSurfaceResult => {
  if (roadMaskVal >= 0.22) {
    const p01 = Math.min(
      1,
      Math.max(
        0,
        fbm2d(block.wx * 0.08, block.wz * 0.08, block.seed + 509, 2) * 0.35 +
          fbm2d(block.wx * 0.03, block.wz * 0.03, block.seed + 613, 1) * 0.15 +
          0.5,
      ),
    );
    const strategy = ROAD_BLOCK_PALETTES[roadSurfaceIdx] ?? COBBLE_PALETTE;
    const tile = strategy(roadMaskVal, p01);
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

const blueNoiseHash01 = (ix: number, iz: number, seed: number): number => {
  const s = ((seed | 0) & 1023) * 0.0009765625;
  const f = (0.06711056 * ix + 0.00583715 * iz + s) % 1;
  const frac = f < 0 ? f + 1 : f;
  const g = (52.9829189 * frac) % 1;
  return g < 0 ? g + 1 : g;
};

const DITHER_OFFSETS: readonly (readonly [number, number])[] = [
  [3, 0],
  [-3, 0],
  [0, 3],
  [0, -3],
];

const ditherNeighborBiome = (
  hf: WorldHeightfield,
  idx: number,
  rawBiome: number,
  block: SurfaceBlock,
): number => {
  if (hf.gridSize < 16 || hf.roadMask[idx]! >= 0.14) return rawBiome;
  const gx = idx % hf.gridSize;
  const gz = (idx - gx) / hf.gridSize;
  const maxG = hf.gridSize - 1;
  let diffBiome = -1;
  let diffCount = 0;
  for (const [ox, oz] of DITHER_OFFSETS) {
    const nx = Math.max(0, Math.min(maxG, gx + ox));
    const nz = Math.max(0, Math.min(maxG, gz + oz));
    const nb = hf.biomes[nz * hf.gridSize + nx]!;
    if (nb !== rawBiome) {
      diffBiome = nb;
      diffCount += 1;
    }
  }
  if (diffCount === 0 || diffBiome < 0) return rawBiome;
  const bn = blueNoiseHash01(Math.floor(block.wx), Math.floor(block.wz), block.seed + 4099);
  return bn < diffCount * 0.11 ? diffBiome : rawBiome;
};

/** Resolves a terrain column's surface tile via road mask, geology strata, and blue-noise dithering. */
export const resolveColumnSurface = (
  hf: WorldHeightfield,
  idx: number,
  block: SurfaceBlock,
): CellSurfaceResult => {
  const rawBiome = hf.biomes[idx]!;
  const roadVal = hf.roadMask[idx]!;
  if (roadVal >= 0.22) {
    const safeRoad = rawBiome < BIOME_TILE_IDX.length ? rawBiome : DEFAULT_BIOME_IDX;
    return resolveTerrainOrRoadCell(safeRoad, roadVal, hf.roadSurface[idx]!, block);
  }
  if (roadVal >= 0.1 && hf.gridSize >= 16) {
    const edgeNoise = blueNoiseHash01(
      Math.floor(block.wx),
      Math.floor(block.wz),
      block.seed + 3137,
    );
    if (edgeNoise < (roadVal - 0.1) * 3.5) {
      return tileResult(edgeNoise < 0.18 ? 'riverbed_pebble' : 'dirt', false);
    }
  }
  const dithered = ditherNeighborBiome(hf, idx, rawBiome, block);
  const safeBiome = dithered < BIOME_TILE_IDX.length ? dithered : DEFAULT_BIOME_IDX;
  const ny = hf.normals ? Math.max(0.01, hf.normals[idx * 3 + 1]!) : 1;
  const alt = block.y + 1 - (hf.seaLevel ?? 0);
  const geoTile = pickShoreOrGeologyTile(
    WORLD_BIOME_IDS[safeBiome]!,
    hf.riverMask[idx]!,
    ny,
    alt,
    block,
  );
  return geoTile ? tileResult(geoTile, false) : resolveTerrainOrRoadCell(safeBiome, 0, 0, block);
};
