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

interface RoadCrossSectionProfile {
  readonly coreMin: number;
  readonly coreTile: TerrainAtlasTile;
  readonly edgeMin: number;
  readonly edgeTile: TerrainAtlasTile;
  readonly topRot90?: boolean;
}

/**
 * Deterministic architectural road cross-section profiles keyed by encoded `roadSurface`:
 * `0 = cobble`, `1 = dirt`, `2 = stone`, `3 = gravel`, `4 = sand`, `5 = asphalt`, `6 = concrete`,
 * `7 = asphalt_lane_dashed`, `8 = asphalt_crosswalk`, `9 = sidewalk_paver`, `10 = curb_stone`,
 * `11 = storm_drain_grate`, `12 = manhole_cover`, `13 = tree_grate`,
 * `14 = asphalt_lane_dashed (E-W)`, `15 = asphalt_crosswalk (E-W)`.
 * Classifies each road column strictly by cross-section band (`roadMaskVal`) with zero random noise.
 */
const ROAD_CROSS_SECTIONS: readonly RoadCrossSectionProfile[] = [
  { coreMin: 0.52, coreTile: 'cobble_road', edgeMin: 0.36, edgeTile: 'bridge_arch' },
  { coreMin: 0.6, coreTile: 'dirt_path', edgeMin: 0.36, edgeTile: 'dirt' },
  { coreMin: 0.52, coreTile: 'bridge_arch', edgeMin: 0.36, edgeTile: 'bridge_arch' },
  { coreMin: 0.6, coreTile: 'riverbed_pebble', edgeMin: 0.36, edgeTile: 'dirt_path' },
  { coreMin: 0.6, coreTile: 'beach_sand', edgeMin: 0.36, edgeTile: 'dirt_path' },
  { coreMin: 0.72, coreTile: 'asphalt_road', edgeMin: 0.42, edgeTile: 'concrete_slab' },
  { coreMin: 0.42, coreTile: 'concrete_slab', edgeMin: 0.42, edgeTile: 'concrete_slab' },
  { coreMin: 0.72, coreTile: 'asphalt_lane_dashed', edgeMin: 0.42, edgeTile: 'asphalt_road' },
  { coreMin: 0.72, coreTile: 'asphalt_crosswalk', edgeMin: 0.42, edgeTile: 'asphalt_road' },
  { coreMin: 0.42, coreTile: 'sidewalk_paver', edgeMin: 0.36, edgeTile: 'sidewalk_paver' },
  { coreMin: 0.42, coreTile: 'curb_stone', edgeMin: 0.36, edgeTile: 'curb_stone' },
  { coreMin: 0.42, coreTile: 'storm_drain_grate', edgeMin: 0.36, edgeTile: 'curb_stone' },
  { coreMin: 0.72, coreTile: 'manhole_cover', edgeMin: 0.42, edgeTile: 'asphalt_road' },
  { coreMin: 0.42, coreTile: 'tree_grate', edgeMin: 0.36, edgeTile: 'sidewalk_paver' },
  {
    coreMin: 0.72,
    coreTile: 'asphalt_lane_dashed',
    edgeMin: 0.42,
    edgeTile: 'asphalt_road',
    topRot90: true,
  },
  {
    coreMin: 0.72,
    coreTile: 'asphalt_crosswalk',
    edgeMin: 0.42,
    edgeTile: 'asphalt_road',
    topRot90: true,
  },
  { coreMin: 0.72, coreTile: 'asphalt_lane_dashed', edgeMin: 0.42, edgeTile: 'asphalt_road' },
  { coreMin: 0.72, coreTile: 'asphalt_crosswalk', edgeMin: 0.42, edgeTile: 'asphalt_road' },
  { coreMin: 0.42, coreTile: 'curb_stone', edgeMin: 0.36, edgeTile: 'curb_stone' },
  { coreMin: 0.42, coreTile: 'grass_top', edgeMin: 0.36, edgeTile: 'dirt' },
];

const ROAD_CROSS_SECTION_MIN_MASK = 0.36;

const classifyRoadCrossSection = (
  roadMaskVal: number,
  roadSurfaceIdx: number,
): { readonly tile: TerrainAtlasTile; readonly topRot90: boolean } | null => {
  const profile = ROAD_CROSS_SECTIONS[roadSurfaceIdx] ?? ROAD_CROSS_SECTIONS[0]!;
  if (roadMaskVal >= profile.coreMin) {
    return { tile: profile.coreTile, topRot90: profile.topRot90 === true };
  }
  if (roadMaskVal >= profile.edgeMin) return { tile: profile.edgeTile, topRot90: false };
  return null;
};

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
  /** True when the top-face texture UV should rotate 90° (E-W oriented road paint). */
  readonly topRot90?: boolean;
}

/** Vertical strata layers beneath a column's top tile: 1 m cap, mid-depth transition, and deep bedrock. */
interface SurfaceStrata {
  readonly topCap: TerrainAtlasTile;
  readonly midLayer: TerrainAtlasTile;
  readonly deepLayer: TerrainAtlasTile;
}

/** Maximum depth (blocks below top layer) that risers display `midLayer` before switching to `deepLayer`. */
export const STRATA_MID_DEPTH = 3;

const strata = (
  topCap: TerrainAtlasTile,
  midLayer: TerrainAtlasTile,
  deepLayer: TerrainAtlasTile = 'alpine_cliff',
): SurfaceStrata => ({ topCap, midLayer, deepLayer });

/** Exhaustive side-strata mapping covering every `TerrainAtlasTile` entry (top 1m block has 6 identical faces). */
export const TERRAIN_SURFACE_STRATA: Readonly<Record<TerrainAtlasTile, SurfaceStrata>> = {
  grass_top: strata('grass_top', 'dirt'),
  grass_side: strata('grass_side', 'dirt'),
  moss: strata('moss', 'dirt'),
  snow_top: strata('snow_top', 'dirt'),
  alpine_rock: strata('alpine_rock', 'alpine_cliff'),
  dark_basalt: strata('dark_basalt', 'dark_basalt', 'dark_basalt'),
  terracotta: strata('terracotta', 'terracotta', 'terracotta'),
  beach_sand: strata('beach_sand', 'beach_sand'),
  cobble_road: strata('cobble_road', 'alpine_cliff'),
  asphalt_road: strata('asphalt_road', 'alpine_cliff'),
  asphalt_lane_dashed: strata('asphalt_lane_dashed', 'alpine_cliff'),
  asphalt_crosswalk: strata('asphalt_crosswalk', 'alpine_cliff'),
  concrete_slab: strata('concrete_slab', 'alpine_cliff'),
  sidewalk_paver: strata('sidewalk_paver', 'alpine_cliff'),
  curb_stone: strata('curb_stone', 'alpine_cliff'),
  storm_drain_grate: strata('storm_drain_grate', 'alpine_cliff'),
  manhole_cover: strata('manhole_cover', 'alpine_cliff'),
  tree_grate: strata('tree_grate', 'alpine_cliff'),
  riverbed_pebble: strata('riverbed_pebble', 'alpine_cliff'),
  tundra_lichen: strata('tundra_lichen', 'dirt'),
  volcanic_ash: strata('volcanic_ash', 'dark_basalt', 'dark_basalt'),
  cave_stone: strata('cave_stone', 'cave_stone'),
  bridge_timber: strata('bridge_timber', 'dirt'),
  bridge_arch: strata('bridge_arch', 'alpine_cliff'),
  dirt: strata('dirt', 'dirt'),
  dirt_path: strata('dirt_path', 'dirt'),
  alpine_cliff: strata('alpine_cliff', 'alpine_cliff'),
  alpine_cliff_b: strata('alpine_cliff_b', 'alpine_cliff'),
  alpine_cliff_c: strata('alpine_cliff_c', 'alpine_cliff'),
  alpine_cliff_d: strata('alpine_cliff_d', 'alpine_cliff'),
  dark_basalt_b: strata('dark_basalt_b', 'dark_basalt', 'dark_basalt'),
  dark_basalt_c: strata('dark_basalt_c', 'dark_basalt', 'dark_basalt'),
  dark_basalt_d: strata('dark_basalt_d', 'dark_basalt', 'dark_basalt'),
  cave_stone_b: strata('cave_stone_b', 'cave_stone'),
  cave_stone_c: strata('cave_stone_c', 'cave_stone'),
  cave_stone_d: strata('cave_stone_d', 'cave_stone'),
};

const tileResult = (
  tile: TerrainAtlasTile,
  isRoad = false,
  topRot90 = false,
): CellSurfaceResult => {
  const tileIdx = atlasTileIndex(tile);
  return topRot90
    ? { tile, tileIdx, slotIdx: tileIdx, isRoad, topRot90 }
    : { tile, tileIdx, slotIdx: tileIdx, isRoad };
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
  _block?: SurfaceBlock,
): CellSurfaceResult => {
  if (roadMaskVal >= ROAD_CROSS_SECTION_MIN_MASK) {
    const classified = classifyRoadCrossSection(roadMaskVal, roadSurfaceIdx);
    if (classified) return tileResult(classified.tile, true, classified.topRot90);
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

/** Resolves a terrain column's surface tile via road cross-section, geology strata, and blue-noise dithering. */
export const resolveColumnSurface = (
  hf: WorldHeightfield,
  idx: number,
  block: SurfaceBlock,
): CellSurfaceResult => {
  const rawBiome = hf.biomes[idx]!;
  const roadVal = hf.roadMask[idx]!;
  if (roadVal >= ROAD_CROSS_SECTION_MIN_MASK) {
    const safeRoad = rawBiome < BIOME_TILE_IDX.length ? rawBiome : DEFAULT_BIOME_IDX;
    const resolved = resolveTerrainOrRoadCell(safeRoad, roadVal, hf.roadSurface[idx]!, block);
    if (resolved.isRoad) return resolved;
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
