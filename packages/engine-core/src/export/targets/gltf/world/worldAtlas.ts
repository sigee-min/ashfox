import {
  compileExportedModuleTile,
  type CompiledModuleTile,
  type SpriteLookupCache,
} from '../../../../compiler/directory/sprite';
import type { SpritePixelEvidence } from '../../../../compiler/sprite/contract';
import type { DirectoryFile } from '../../../../project/directory/contract';
import type { SpriteSourceUnit } from '../../../../project/sprite/source';
import { clamp01 } from '@ashfox/internal-contracts';
import { tangentNormalFromHeightGradient } from '../../../../textures/normalMap';
import { encodeCanonicalPng } from '../../../../textures/textureRecipe/png';
import { createCanonicalTextureRaster } from '../../../../textures/textureRecipe/raster';
import { WORLD_STD_TILE_SOURCES } from './stdTileSources';

export const TERRAIN_ATLAS_TILES = [
  'grass_top',
  'grass_lip',
  'moss',
  'snow_top',
  'snow_lip',
  'alpine_rock',
  'dark_basalt',
  'terracotta',
  'beach_sand',
  'cobble_road',
  'riverbed_pebble',
  'tundra_lichen',
  'volcanic_ash',
  'cave_stone',
  'bridge_timber',
  'bridge_arch',
  'dirt',
  'dirt_path',
] as const;

export type TerrainAtlasTile = (typeof TERRAIN_ATLAS_TILES)[number];

const TILE_STD_MODULE: Readonly<Record<TerrainAtlasTile, 'earth' | 'foliage' | 'stone' | 'wood'>> =
  {
    grass_top: 'earth',
    grass_lip: 'earth',
    dirt: 'earth',
    dirt_path: 'earth',
    beach_sand: 'earth',
    snow_top: 'earth',
    snow_lip: 'earth',
    terracotta: 'earth',
    moss: 'foliage',
    tundra_lichen: 'foliage',
    alpine_rock: 'stone',
    dark_basalt: 'stone',
    cobble_road: 'stone',
    riverbed_pebble: 'stone',
    volcanic_ash: 'stone',
    cave_stone: 'stone',
    bridge_arch: 'stone',
    bridge_timber: 'wood',
  };

const TILE_PX = 64;
// Each 64px tile sits in a slot with a wrapped gutter: tiles are periodic, so UV rects cover all
// 64 texels (no inset cropping the wrap seam) while sampling error lands on wrapped texels.
const TILE_GUTTER = 2;
const TILE_SLOT = TILE_PX + TILE_GUTTER * 2;
const ATLAS_COLS = 8;
const ATLAS_ROWS = 4;
const ATLAS_W = TILE_SLOT * ATLAS_COLS;
const ATLAS_H = TILE_SLOT * ATLAS_ROWS;
const TILE_INDEX = new Map<TerrainAtlasTile, number>(TERRAIN_ATLAS_TILES.map((t, i) => [t, i]));

interface TerrainPbrAtlas {
  readonly baseColorPng: Uint8Array;
  readonly metallicRoughnessPng: Uint8Array;
  readonly normalPng: Uint8Array;
}

interface TerrainAtlasRaw {
  readonly baseRgba: Uint8Array;
  readonly mrRgba: Uint8Array;
  readonly normRgba: Uint8Array;
  readonly avgColors: readonly (readonly [number, number, number])[];
}

let cachedRaw: TerrainAtlasRaw | null = null;
let cachedAtlas: TerrainPbrAtlas | null = null;

declare global {
  // Optional runtime bundled stdlib injected by CLI build.
  // eslint-disable-next-line no-var
  var ASHFOX_STD_LIBRARY: Readonly<Record<string, string>> | undefined;
}

const buildStdTileFiles = (): ReadonlyMap<string, DirectoryFile> => {
  const files = new Map<string, DirectoryFile>();
  const runtimeStd =
    typeof ASHFOX_STD_LIBRARY !== 'undefined' ? ASHFOX_STD_LIBRARY : globalThis.ASHFOX_STD_LIBRARY;
  for (const [logicalPath, embedded] of Object.entries(WORLD_STD_TILE_SOURCES)) {
    const spec = logicalPath.replace(/^library\//u, '').replace(/\.ashfox$/u, '');
    const source = runtimeStd?.[spec] ?? runtimeStd?.[logicalPath] ?? embedded;
    files.set(logicalPath, { path: logicalPath, source });
  }
  return files;
};

const derivePixelHeight = (ev: SpritePixelEvidence | null): number => {
  if (!ev) return 0.5;
  const tone = ev.baseTone ?? 2;
  return Math.max(0.12, Math.min(0.95, 0.18 + tone * 0.16 + ev.grainDelta * 0.06));
};

const extractTileHeights = (compiled: CompiledModuleTile): Float32Array => {
  const heights = new Float32Array(TILE_PX * TILE_PX);
  const { evidence } = compiled.product;
  for (let i = 0; i < heights.length; i += 1) {
    heights[i] = derivePixelHeight(evidence[i] ?? null);
  }
  return heights;
};

/** Encodes one wrapped 64px tile texel's glTF Y-up tangent normal from its height field. */
export const writeTileNormalTexel = (
  normRgba: Uint8Array,
  dst: number,
  heights: Float32Array,
  lx: number,
  ly: number,
  strength: number,
): void => {
  const hl = heights[ly * TILE_PX + ((lx + TILE_PX - 1) % TILE_PX)]!;
  const hr = heights[ly * TILE_PX + ((lx + 1) % TILE_PX)]!;
  const hu = heights[((ly + TILE_PX - 1) % TILE_PX) * TILE_PX + lx]!;
  const hd = heights[((ly + 1) % TILE_PX) * TILE_PX + lx]!;
  const [nx, ny, nz] = tangentNormalFromHeightGradient(hr - hl, hd - hu, strength);
  normRgba[dst] = Math.round((nx * 0.5 + 0.5) * 255);
  normRgba[dst + 1] = Math.round((ny * 0.5 + 0.5) * 255);
  normRgba[dst + 2] = Math.round((nz * 0.5 + 0.5) * 255);
  normRgba[dst + 3] = 255;
};

const writeTileTexelPbr = (
  dst: number,
  lx: number,
  ly: number,
  heights: Float32Array,
  compiled: CompiledModuleTile,
  mrRgba: Uint8Array,
  normRgba: Uint8Array,
): void => {
  const hVal = heights[ly * TILE_PX + lx]!;
  const rough = Math.max(0.08, Math.min(0.98, compiled.roughness + (0.5 - hVal) * 0.14));
  mrRgba[dst] = Math.round((0.82 + hVal * 0.18) * 255);
  mrRgba[dst + 1] = Math.round(rough * 255);
  mrRgba[dst + 2] = Math.round(clamp01(compiled.metallic) * 255);
  mrRgba[dst + 3] = 255;

  writeTileNormalTexel(normRgba, dst, heights, lx, ly, compiled.normalStrength);
};

const writeCompiledTileToAtlas = (
  tileIdx: number,
  compiled: CompiledModuleTile,
  baseRgba: Uint8Array,
  mrRgba: Uint8Array,
  normRgba: Uint8Array,
): readonly [number, number, number] => {
  const tx = (tileIdx % ATLAS_COLS) * TILE_SLOT;
  const ty = Math.floor(tileIdx / ATLAS_COLS) * TILE_SLOT;
  const srcRgba = compiled.product.raster.rgba.copy();
  const heights = extractTileHeights(compiled);
  let sumR = 0;
  let sumG = 0;
  let sumB = 0;
  for (let sy = 0; sy < TILE_SLOT; sy += 1) {
    for (let sx = 0; sx < TILE_SLOT; sx += 1) {
      const lx = (sx - TILE_GUTTER + TILE_PX) % TILE_PX;
      const ly = (sy - TILE_GUTTER + TILE_PX) % TILE_PX;
      const src = (ly * TILE_PX + lx) * 4;
      const dst = ((ty + sy) * ATLAS_W + (tx + sx)) * 4;
      const r = srcRgba[src]!;
      const g = srcRgba[src + 1]!;
      const b = srcRgba[src + 2]!;
      baseRgba[dst] = r;
      baseRgba[dst + 1] = g;
      baseRgba[dst + 2] = b;
      baseRgba[dst + 3] = 255;
      writeTileTexelPbr(dst, lx, ly, heights, compiled, mrRgba, normRgba);
      if (
        sx < TILE_GUTTER ||
        sy < TILE_GUTTER ||
        sx >= TILE_GUTTER + TILE_PX ||
        sy >= TILE_GUTTER + TILE_PX
      )
        continue;
      sumR += r;
      sumG += g;
      sumB += b;
    }
  }
  const denom = TILE_PX * TILE_PX * 255;
  return [sumR / denom, sumG / denom, sumB / denom];
};

const getAtlasRaw = (): TerrainAtlasRaw => {
  if (cachedRaw) return cachedRaw;
  const byteLen = ATLAS_W * ATLAS_H * 4;
  const baseRgba = new Uint8Array(byteLen);
  const mrRgba = new Uint8Array(byteLen);
  const normRgba = new Uint8Array(byteLen);
  const files = buildStdTileFiles();
  const parsed = new Map<string, SpriteSourceUnit>();
  const cache: SpriteLookupCache = {
    spriteLookups: new Map(),
    spriteSymbols: new Map(),
  };
  const avgColors: Array<readonly [number, number, number]> = [];
  for (let i = 0; i < TERRAIN_ATLAS_TILES.length; i += 1) {
    const tile = TERRAIN_ATLAS_TILES[i]!;
    const modPath = `library/std/sprite/tile/${TILE_STD_MODULE[tile]}.ashfox`;
    const compiled = compileExportedModuleTile(files, modPath, tile, parsed, cache);
    avgColors.push(writeCompiledTileToAtlas(i, compiled, baseRgba, mrRgba, normRgba));
  }
  cachedRaw = { baseRgba, mrRgba, normRgba, avgColors };
  return cachedRaw;
};

/** Encodes and caches the 544x272 (64px tiles + 2px wrapped gutter) PBR voxel terrain atlas compiled from `std/sprite/tile/*.ashfox`. */
export const buildTerrainPbrAtlas = (): TerrainPbrAtlas => {
  if (cachedAtlas) return cachedAtlas;
  const { baseRgba, mrRgba, normRgba } = getAtlasRaw();
  cachedAtlas = {
    baseColorPng: encodeCanonicalPng(createCanonicalTextureRaster(ATLAS_W, ATLAS_H, baseRgba)),
    metallicRoughnessPng: encodeCanonicalPng(
      createCanonicalTextureRaster(ATLAS_W, ATLAS_H, mrRgba),
    ),
    normalPng: encodeCanonicalPng(createCanonicalTextureRaster(ATLAS_W, ATLAS_H, normRgba)),
  };
  return cachedAtlas;
};

/** Samples BaseColor RGB and tangent-space normal tilt from the gutter-padded 64px-tile PBR atlas. */
export const sampleAtlasTexel = (
  tile: TerrainAtlasTile,
  uLocal: number,
  vLocal: number,
): {
  readonly rgb: readonly [number, number, number];
  readonly normalZ: number;
} => {
  const { baseRgba, normRgba } = getAtlasRaw();
  const idx = TILE_INDEX.get(tile) ?? 0;
  const tx = (idx % ATLAS_COLS) * TILE_SLOT + TILE_GUTTER;
  const ty = Math.floor(idx / ATLAS_COLS) * TILE_SLOT + TILE_GUTTER;
  const lx = ((Math.floor(uLocal * TILE_PX) % TILE_PX) + TILE_PX) % TILE_PX;
  const ly = ((Math.floor(vLocal * TILE_PX) % TILE_PX) + TILE_PX) % TILE_PX;
  const off = ((ty + ly) * ATLAS_W + (tx + lx)) * 4;
  return {
    rgb: [baseRgba[off]!, baseRgba[off + 1]!, baseRgba[off + 2]!],
    normalZ: (normRgba[off + 2]! / 255) * 0.25 + (normRgba[off]! / 255 - 0.5) * 0.3,
  };
};

/** Returns clamped sub-tile UV bounds inside [0, 1] for a terrain atlas tile. */
export const atlasTileUvRect = (
  tile: TerrainAtlasTile,
): readonly [number, number, number, number] => {
  const idx = TILE_INDEX.get(tile) ?? 0;
  const off = idx * 4;
  return [
    ATLAS_TILE_UV_RECTS[off]!,
    ATLAS_TILE_UV_RECTS[off + 1]!,
    ATLAS_TILE_UV_RECTS[off + 2]!,
    ATLAS_TILE_UV_RECTS[off + 3]!,
  ];
};

export const ATLAS_TILE_UV_RECTS = (() => {
  const rects = new Float64Array(TERRAIN_ATLAS_TILES.length * 4);
  for (let idx = 0; idx < TERRAIN_ATLAS_TILES.length; idx += 1) {
    const cx = idx % ATLAS_COLS;
    const cy = Math.floor(idx / ATLAS_COLS);
    const off = idx * 4;
    rects[off] = (cx * TILE_SLOT + TILE_GUTTER) / ATLAS_W;
    rects[off + 1] = (cy * TILE_SLOT + TILE_GUTTER) / ATLAS_H;
    rects[off + 2] = (cx * TILE_SLOT + TILE_GUTTER + TILE_PX) / ATLAS_W;
    rects[off + 3] = (cy * TILE_SLOT + TILE_GUTTER + TILE_PX) / ATLAS_H;
  }
  return rects;
})();

export const atlasTileIndex = (tile: TerrainAtlasTile): number => TILE_INDEX.get(tile) ?? 0;

/** Returns representative normalized mid-tone RGB `[0..1]` for an atlas `(u, v)` coordinate. */
export const atlasTileColorAtUv = (u: number, v: number): readonly [number, number, number] => {
  const cx = Math.max(0, Math.min(ATLAS_COLS - 1, Math.floor(u * ATLAS_COLS)));
  const cy = Math.max(0, Math.min(ATLAS_ROWS - 1, Math.floor(v * ATLAS_ROWS)));
  const idx = cy * ATLAS_COLS + cx;
  return getAtlasRaw().avgColors[idx] ?? getAtlasRaw().avgColors[0]!;
};

// Ground tiles without a dominant direction (no planks, strata, stripes or lips) may be laid with
// a hashed quarter turn per world tile; directional tiles keep their authored orientation.
const ROTATABLE_TILES: ReadonlySet<TerrainAtlasTile> = new Set<TerrainAtlasTile>([
  'grass_top',
  'moss',
  'snow_top',
  'alpine_rock',
  'dark_basalt',
  'cobble_road',
  'riverbed_pebble',
  'tundra_lichen',
  'volcanic_ash',
  'dirt',
  'dirt_path',
]);

/** Per atlas tile index: 1 when the tile may be rotated by quarter turns on top faces. */
export const ATLAS_TILE_ROTATABLE: Uint8Array = Uint8Array.from(TERRAIN_ATLAS_TILES, (t) =>
  ROTATABLE_TILES.has(t) ? 1 : 0,
);
