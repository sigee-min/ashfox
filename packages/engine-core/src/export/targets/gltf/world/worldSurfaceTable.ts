import { WORLD_BIOME_IDS, type WorldBiomeId } from '../../../../compiler/world/contract';
import { createRoadProfile, type RoadProfileKind } from '../../../../compiler/world/roadGrade';
import type { WorldRoadSurface } from '../../../../project/world/contract';
import { encodeCanonicalPng } from '../../../../textures/textureRecipe/png';
import { createCanonicalTextureRaster } from '../../../../textures/textureRecipe/raster';
import { atlasTileIndex, type TerrainAtlasTile } from './worldAtlas';

export const BIOME_TILES: Readonly<Record<WorldBiomeId, TerrainAtlasTile>> = {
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
  ['beach_sand', [0.84, 0.72, 0.54]],
  ['alpine_rock', [0.96, 0.97, 0.99]],
  ['riverbed_pebble', [0.94, 0.92, 0.88]],
  ['beach_sand', [1, 0.94, 0.72]],
];

export const ROAD_SURFACE_RGB: Readonly<
  Record<WorldRoadSurface, readonly [number, number, number]>
> = {
  cobble: [0.84, 0.8, 0.75],
  dirt: [0.84, 0.7, 0.5],
  stone: [0.78, 0.8, 0.83],
  gravel: [0.74, 0.72, 0.68],
  sand: [0.9, 0.82, 0.6],
};

export const CURB_RGB: readonly [number, number, number] = [0.66, 0.65, 0.64];
export const SKIRT_RGB: readonly [number, number, number] = [0.5, 0.49, 0.48];
export const TRAIL_SKIRT_RGB: readonly [number, number, number] = [0.64, 0.62, 0.44];

export const BIOME_TILE_IDX = Uint8Array.from(
  WORLD_BIOME_IDS.map((b) => atlasTileIndex(BIOME_TILES[b])),
);
export const BIOME_TINT_FLAT = Float64Array.from(WORLD_BIOME_IDS.flatMap((b) => BIOME_TINTS[b]));
export const ROAD_TILE_IDX = Uint8Array.from(
  ROAD_SURFACE_STYLE.map(([tile]) => atlasTileIndex(tile)),
);
export const ROAD_TINT_FLAT = Float64Array.from(ROAD_SURFACE_STYLE.flatMap(([, rgb]) => rgb));
export const DEFAULT_BIOME_IDX = WORLD_BIOME_IDS.indexOf('temperate_grass');

const TRAIL_VERGE_TILE_IDX = ROAD_TILE_IDX[createRoadProfile('trail', 3, 1).vergeSurfaceIndex]!;
const ROAD_VERGE_TILE_IDX = ROAD_TILE_IDX[createRoadProfile('road', 5, 1).vergeSurfaceIndex]!;

/** Resolves authoritative column tile index and tint array for a terrain or road/verge cell. */
export const resolveColumnSurface = (
  biomeIdx: number,
  roadMaskVal: number,
  roadSurfaceIdx: number,
): { readonly tileIdx: number; readonly tintOff: number; readonly isRoad: boolean } => {
  if (roadMaskVal < 0.38) {
    return { tileIdx: BIOME_TILE_IDX[biomeIdx]!, tintOff: biomeIdx * 3, isRoad: false };
  }
  const safeRoad = roadSurfaceIdx < ROAD_TILE_IDX.length ? roadSurfaceIdx : 0;
  if (roadMaskVal < 0.9) {
    const vergeTile = safeRoad === 1 ? TRAIL_VERGE_TILE_IDX : ROAD_VERGE_TILE_IDX;
    return { tileIdx: vergeTile, tintOff: safeRoad * 3, isRoad: true };
  }
  return { tileIdx: ROAD_TILE_IDX[safeRoad]!, tintOff: safeRoad * 3, isRoad: true };
};

/** Resolves authoritative 3D QA tile for a continuous road ribbon sample driven by `RoadProfileKind`. */
export const resolveRoadRibbonTile = (
  profileKind: RoadProfileKind,
  isCurb: boolean,
): TerrainAtlasTile => {
  if (isCurb) return profileKind === 'trail' ? 'grass_lip' : 'alpine_rock';
  return profileKind === 'trail' ? 'beach_sand' : 'cobble_road';
};

interface RoadPbrTextures {
  readonly baseColorPng: Uint8Array;
  readonly metallicRoughnessPng: Uint8Array;
  readonly normalPng: Uint8Array;
}

let cachedRoadTextures: RoadPbrTextures | null = null;

const roadTexHash2 = (x: number, y: number): number => {
  let h = (Math.imul(x, 374761393) + Math.imul(y, 668265263) + 1442695041) | 0;
  h = Math.imul(h ^ (h >>> 13), 1274126177);
  return ((h ^ (h >>> 16)) >>> 0) / 4294967296;
};

/** Builds and caches a 32x32 seamless repeating cobble/stone PBR texture set for road ribbons. */
export const buildRoadPbrTextures = (): RoadPbrTextures => {
  if (cachedRoadTextures) return cachedRoadTextures;
  const px = 32;
  const base = new Uint8Array(px * px * 4);
  const mr = new Uint8Array(px * px * 4);
  const norm = new Uint8Array(px * px * 4);
  const hMap = new Float32Array(px * px);
  for (let y = 0; y < px; y += 1) {
    for (let x = 0; x < px; x += 1) {
      const gx = x % 8;
      const gy = (y + (Math.floor(x / 8) % 2) * 4) % 8;
      const mortar = gx === 0 || gy === 0;
      const grain = roadTexHash2(x, y) * 0.22 + roadTexHash2(x >> 1, y >> 1) * 0.18;
      hMap[y * px + x] = mortar ? 0.16 : 0.62 + grain;
    }
  }
  for (let y = 0; y < px; y += 1) {
    for (let x = 0; x < px; x += 1) {
      const h = hMap[y * px + x]!;
      const dst = (y * px + x) * 4;
      const shade = Math.round((0.68 + h * 0.34) * 255);
      base[dst] = shade;
      base[dst + 1] = shade;
      base[dst + 2] = shade;
      base[dst + 3] = 255;
      mr[dst] = 240;
      mr[dst + 1] = Math.round((0.88 - h * 0.14) * 255);
      mr[dst + 2] = 0;
      mr[dst + 3] = 255;
      const hl = hMap[y * px + ((x + px - 1) % px)]!;
      const hr = hMap[y * px + ((x + 1) % px)]!;
      const hu = hMap[((y + px - 1) % px) * px + x]!;
      const hd = hMap[((y + 1) % px) * px + x]!;
      const [nx, ny, nz] = [(hl - hr) * 1.4, (hu - hd) * 1.4, 1];
      const len = Math.hypot(nx, ny, nz) || 1;
      norm[dst] = Math.round(((nx / len) * 0.5 + 0.5) * 255);
      norm[dst + 1] = Math.round(((ny / len) * 0.5 + 0.5) * 255);
      norm[dst + 2] = Math.round(((nz / len) * 0.5 + 0.5) * 255);
      norm[dst + 3] = 255;
    }
  }
  cachedRoadTextures = {
    baseColorPng: encodeCanonicalPng(createCanonicalTextureRaster(px, px, base)),
    metallicRoughnessPng: encodeCanonicalPng(createCanonicalTextureRaster(px, px, mr)),
    normalPng: encodeCanonicalPng(createCanonicalTextureRaster(px, px, norm)),
  };
  return cachedRoadTextures;
};
