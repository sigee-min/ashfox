import {
  compileExportedModuleTile,
  type SpriteLookupCache,
} from '../../../../compiler/directory/sprite';
import type { DirectoryFile } from '../../../../project/directory/contract';
import type { SpriteSourceUnit } from '../../../../project/sprite/source';
import { clamp01 } from '@ashfox/internal-contracts';
import { encodeCanonicalPng } from '../../../../textures/textureRecipe/png';
import { createCanonicalTextureRaster } from '../../../../textures/textureRecipe/raster';
import { WORLD_STD_TILE_SOURCES } from './stdTileSources';
import { TERRAIN_TILE_PX, slotTileOrigin, terrainAtlasSpec } from './worldAtlasSpec';
import {
  readTileSurface,
  resolveTileTexel,
  tileSurfaceNormals,
  type TileSurface,
} from './worldAtlasPbr';
import { orientTileLocal } from './worldBlockHash';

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
  'alpine_cliff',
  'alpine_cliff_b',
  'alpine_cliff_c',
  'alpine_cliff_d',
  'dark_basalt_b',
  'dark_basalt_c',
  'dark_basalt_d',
  'cave_stone_b',
  'cave_stone_c',
  'cave_stone_d',
] as const;

export type TerrainAtlasTile = (typeof TERRAIN_ATLAS_TILES)[number];

// Albedo slots repeat a base tile with a different baked albedo; their indices continue after the
// base tiles, so a base tile's albedo slot index equals its tile index.
const TERRAIN_ALBEDO_VARIANTS = [{ slot: 'grass_top_tropical', tile: 'grass_top' }] as const;

export type TerrainAtlasSlot = TerrainAtlasTile | (typeof TERRAIN_ALBEDO_VARIANTS)[number]['slot'];

const TERRAIN_ALBEDO_SLOTS: readonly TerrainAtlasSlot[] = [
  ...TERRAIN_ATLAS_TILES,
  ...TERRAIN_ALBEDO_VARIANTS.map((v) => v.slot),
];

// Broad ground tiles carry three hashed variants (base 70%, accents 20/10%). Until accent art is
// authored the accents are the same periodic tile at a different phase, so every texel of every
// slot is a texel of the authored tile: the atlas adds layout, never new tile content.
const VARIANT_TILES: ReadonlySet<TerrainAtlasTile> = new Set<TerrainAtlasTile>([
  'grass_top',
  'dirt',
  'beach_sand',
  'snow_top',
  'alpine_rock',
  'moss',
]);
const VARIANT_PHASES: readonly (readonly [number, number])[] = [
  [0, 0],
  [0.5, 0.5],
  [0.25, 0.75],
];
export const BLOCK_VARIANT_COUNT = VARIANT_PHASES.length;

interface AtlasSlotEntry {
  readonly albedo: number;
  readonly tile: TerrainAtlasTile;
  readonly phase: readonly [number, number];
}

const albedoTile = (slot: TerrainAtlasSlot): TerrainAtlasTile =>
  TERRAIN_ALBEDO_VARIANTS.find((v) => v.slot === slot)?.tile ?? (slot as TerrainAtlasTile);

const ATLAS_SLOTS: readonly AtlasSlotEntry[] = (() => {
  const slots: AtlasSlotEntry[] = TERRAIN_ALBEDO_SLOTS.map((s, albedo) => ({
    albedo,
    tile: albedoTile(s),
    phase: VARIANT_PHASES[0]!,
  }));
  TERRAIN_ALBEDO_SLOTS.forEach((s, albedo) => {
    if (!VARIANT_TILES.has(albedoTile(s))) return;
    for (const phase of VARIANT_PHASES.slice(1)) slots.push({ albedo, tile: albedoTile(s), phase });
  });
  return slots;
})();

type Rgb = readonly [number, number, number];

// Biome and road albedo tints (linear multipliers) baked into each slot's base colour. Terrain
// carries no vertex colour, so a slot is exactly the albedo the engine lights.
const SLOT_ALBEDO_TINTS: Readonly<Partial<Record<TerrainAtlasSlot, Rgb>>> = {
  grass_top: [0.96, 1, 0.94],
  grass_top_tropical: [0.86, 0.98, 0.84],
  moss: [0.88, 0.96, 0.88],
  alpine_rock: [0.98, 0.98, 1],
  terracotta: [1, 0.96, 0.9],
  beach_sand: [1, 0.98, 0.94],
  tundra_lichen: [0.95, 0.97, 0.93],
  volcanic_ash: [0.92, 0.9, 0.94],
  riverbed_pebble: [0.9, 0.95, 0.98],
  cobble_road: [0.98, 0.96, 0.94],
  dirt: [0.96, 0.94, 0.91],
  dirt_path: [1, 0.98, 0.94],
};

type TerrainTileModule =
  | 'earth'
  | 'ground'
  | 'turf'
  | 'snow'
  | 'foliage'
  | 'stone'
  | 'gravel'
  | 'cliff'
  | 'basalt'
  | 'cave'
  | 'wood';

// Block tiles carry three 32x32 channels each, so modules stay small enough for the source bound.
const TILE_STD_MODULE: Readonly<Record<TerrainAtlasTile, TerrainTileModule>> = {
  grass_top: 'earth',
  dirt: 'earth',
  dirt_path: 'ground',
  beach_sand: 'ground',
  terracotta: 'ground',
  grass_lip: 'turf',
  snow_top: 'snow',
  snow_lip: 'snow',
  moss: 'foliage',
  tundra_lichen: 'foliage',
  alpine_rock: 'stone',
  cobble_road: 'stone',
  bridge_arch: 'stone',
  riverbed_pebble: 'gravel',
  volcanic_ash: 'gravel',
  alpine_cliff: 'cliff',
  alpine_cliff_b: 'cliff',
  alpine_cliff_c: 'cliff',
  alpine_cliff_d: 'cliff',
  dark_basalt: 'basalt',
  dark_basalt_b: 'basalt',
  dark_basalt_c: 'basalt',
  dark_basalt_d: 'basalt',
  cave_stone: 'cave',
  cave_stone_b: 'cave',
  cave_stone_c: 'cave',
  cave_stone_d: 'cave',
  bridge_timber: 'wood',
};

/** The std tile module that authors a terrain atlas tile. */
export const terrainTileModule = (tile: TerrainAtlasTile): TerrainTileModule =>
  TILE_STD_MODULE[tile];

export const ATLAS_SLOT_COUNT = ATLAS_SLOTS.length;
export const TERRAIN_ATLAS_SPEC = terrainAtlasSpec(TERRAIN_TILE_PX, ATLAS_SLOT_COUNT);
const { tilePx: TILE_PX, gutterPx: TILE_GUTTER, slotPx: TILE_SLOT } = TERRAIN_ATLAS_SPEC;
const { cols: ATLAS_COLS, rows: ATLAS_ROWS, width: ATLAS_W, height: ATLAS_H } = TERRAIN_ATLAS_SPEC;
const SLOT_INDEX = new Map<TerrainAtlasSlot, number>(TERRAIN_ALBEDO_SLOTS.map((t, i) => [t, i]));

export interface TerrainPbrAtlas {
  readonly baseColorPng: Uint8Array;
  readonly metallicRoughnessPng: Uint8Array;
  readonly normalPng: Uint8Array;
}

interface TerrainAtlasRaw {
  readonly baseRgba: Uint8Array;
  readonly mrRgba: Uint8Array;
  readonly normRgba: Uint8Array;
  /** Per slot: mean albedo, averaged in linear light and encoded back to sRGB bytes. */
  readonly albedoSrgb: readonly Rgb[];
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

interface AtlasSource {
  readonly metallic: number;
  readonly normals: Float32Array;
}

const packUnit = (v: number): number => Math.round((v * 0.5 + 0.5) * 255);

type AtlasPixels = Omit<TerrainAtlasRaw, 'albedoSrgb'>;

const srgbByteToLinear = (c: number): number => {
  const v = c / 255;
  return v <= 0.04045 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4;
};

/** Encodes a linear [0, 1] channel as an sRGB byte. */
export const linearToSrgbByte = (c: number): number => {
  const v = clamp01(c);
  return Math.round((v <= 0.0031308 ? v * 12.92 : 1.055 * v ** (1 / 2.4) - 0.055) * 255);
};

// Copies one source texel (linear-tinted albedo, roughness/metallic, normal) to atlas offset `dst`.
const writeAtlasTexel = (
  raw: AtlasPixels,
  dst: number,
  surface: TileSurface,
  source: AtlasSource,
  p: number,
  tint: Rgb,
): readonly [number, number, number] => {
  const l0 = srgbByteToLinear(surface.rgba[p * 4]!) * tint[0]!;
  const l1 = srgbByteToLinear(surface.rgba[p * 4 + 1]!) * tint[1]!;
  const l2 = srgbByteToLinear(surface.rgba[p * 4 + 2]!) * tint[2]!;
  raw.baseRgba[dst] = linearToSrgbByte(l0);
  raw.baseRgba[dst + 1] = linearToSrgbByte(l1);
  raw.baseRgba[dst + 2] = linearToSrgbByte(l2);
  raw.baseRgba[dst + 3] = 255;
  raw.mrRgba[dst] = 255;
  raw.mrRgba[dst + 1] = Math.round(Math.max(0.04, Math.min(1, surface.roughness[p]!)) * 255);
  raw.mrRgba[dst + 2] = Math.round(clamp01(source.metallic) * 255);
  raw.mrRgba[dst + 3] = 255;
  for (let c = 0; c < 3; c += 1) raw.normRgba[dst + c] = packUnit(source.normals[p * 3 + c]!);
  raw.normRgba[dst + 3] = 255;
  return [l0, l1, l2];
};

const isSlotInterior = (sx: number, sy: number): boolean =>
  sx >= TILE_GUTTER &&
  sy >= TILE_GUTTER &&
  sx < TILE_GUTTER + TILE_PX &&
  sy < TILE_GUTTER + TILE_PX;

// Writes one atlas slot (tile interior plus continuing half-tile gutter with optional phase/tint).
const writeTileSlot = (
  slotIdx: number,
  surfaces: ReadonlyMap<string, TileSurface>,
  sources: ReadonlyMap<string, AtlasSource>,
  raw: AtlasPixels,
): Rgb => {
  const entry = ATLAS_SLOTS[slotIdx]!;
  const { tile } = entry;
  const n = surfaces.get(tile)!.size;
  const tx = (slotIdx % ATLAS_COLS) * TILE_SLOT;
  const ty = Math.floor(slotIdx / ATLAS_COLS) * TILE_SLOT;
  const [pxOff, pyOff] = [Math.round(entry.phase[0] * TILE_PX), Math.round(entry.phase[1] * TILE_PX)];
  const tint = SLOT_ALBEDO_TINTS[TERRAIN_ALBEDO_SLOTS[entry.albedo]!] ?? [1, 1, 1];
  const sum = [0, 0, 0];
  for (let sy = 0; sy < TILE_SLOT; sy += 1) {
    for (let sx = 0; sx < TILE_SLOT; sx += 1) {
      const px = Math.floor(((sx - TILE_GUTTER + pxOff) * n) / TILE_PX);
      const py = Math.floor(((sy - TILE_GUTTER + pyOff) * n) / TILE_PX);
      const [t, lx, ly] = resolveTileTexel(tile, px, py, n);
      const surface = surfaces.get(t)!;
      const dst = ((ty + sy) * ATLAS_W + (tx + sx)) * 4;
      const lin = writeAtlasTexel(raw, dst, surface, sources.get(t)!, ly * surface.size + lx, tint);
      if (!isSlotInterior(sx, sy)) continue;
      for (let c = 0; c < 3; c += 1) sum[c] = sum[c]! + lin[c]!;
    }
  }
  const area = TILE_PX * TILE_PX;
  return [
    linearToSrgbByte(sum[0]! / area),
    linearToSrgbByte(sum[1]! / area),
    linearToSrgbByte(sum[2]! / area),
  ];
};

interface CompiledTerrainTiles {
  readonly surfaces: ReadonlyMap<string, TileSurface>;
  readonly metallic: ReadonlyMap<string, number>;
}

// Compiled tiles are transient: only the encoded atlas is cached, so worker heaps stay flat.
const compileTerrainTiles = (): CompiledTerrainTiles => {
  const files = buildStdTileFiles();
  const parsed = new Map<string, SpriteSourceUnit>();
  const cache: SpriteLookupCache = {
    spriteLookups: new Map(),
    spriteSymbols: new Map(),
  };
  const surfaces = new Map<string, TileSurface>();
  const metallic = new Map<string, number>();
  for (const tile of TERRAIN_ATLAS_TILES) {
    const modPath = `library/std/sprite/tile/${TILE_STD_MODULE[tile]}.ashfox`;
    const compiled = compileExportedModuleTile(files, modPath, tile, parsed, cache);
    const { raster, evidence } = compiled.product;
    metallic.set(tile, compiled.metallic);
    surfaces.set(
      tile,
      readTileSurface(raster.rgba.copy(), raster.width, evidence, compiled.roughness),
    );
  }
  return { surfaces, metallic };
};

/** Compiles every terrain atlas tile to its authored source-resolution surface. */
export const compileTerrainTileSurfaces = (): ReadonlyMap<string, TileSurface> =>
  compileTerrainTiles().surfaces;

const getAtlasRaw = (): TerrainAtlasRaw => {
  if (cachedRaw) return cachedRaw;
  const byteLen = ATLAS_W * ATLAS_H * 4;
  const raw = {
    baseRgba: new Uint8Array(byteLen),
    mrRgba: new Uint8Array(byteLen),
    normRgba: new Uint8Array(byteLen),
  };
  const { surfaces, metallic } = compileTerrainTiles();
  const sources = new Map<string, AtlasSource>();
  for (const tile of TERRAIN_ATLAS_TILES) {
    sources.set(tile, {
      metallic: metallic.get(tile)!,
      normals: tileSurfaceNormals(tile, surfaces),
    });
  }
  const albedoSrgb = ATLAS_SLOTS.map((_, i) => writeTileSlot(i, surfaces, sources, raw));
  cachedRaw = { ...raw, albedoSrgb };
  return cachedRaw;
};

/** Encodes and caches the power-of-two PBR terrain atlas compiled from `std/sprite/tile/*.ashfox`. */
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

/** Samples BaseColor RGB and tangent-space normal tilt of a tile's base slot. */
export const sampleAtlasTexel = (
  tile: TerrainAtlasTile,
  uLocal: number,
  vLocal: number,
): {
  readonly rgb: readonly [number, number, number];
  readonly normalZ: number;
} => {
  const { baseRgba, normRgba } = getAtlasRaw();
  const [tx, ty] = slotTileOrigin(TERRAIN_ATLAS_SPEC, SLOT_INDEX.get(tile) ?? 0);
  const lx = ((Math.floor(uLocal * TILE_PX) % TILE_PX) + TILE_PX) % TILE_PX;
  const ly = ((Math.floor(vLocal * TILE_PX) % TILE_PX) + TILE_PX) % TILE_PX;
  const off = ((ty + ly) * ATLAS_W + (tx + lx)) * 4;
  return {
    rgb: [baseRgba[off]!, baseRgba[off + 1]!, baseRgba[off + 2]!],
    normalZ: (normRgba[off + 2]! / 255) * 0.25 + (normRgba[off]! / 255 - 0.5) * 0.3,
  };
};

/** Inner UV rect `[u0, v0, u1, v1]` of every atlas slot, indexed by slot. */
export const ATLAS_TILE_UV_RECTS = (() => {
  const rects = new Float64Array(ATLAS_SLOT_COUNT * 4);
  for (let idx = 0; idx < ATLAS_SLOT_COUNT; idx += 1) {
    const [x0, y0] = slotTileOrigin(TERRAIN_ATLAS_SPEC, idx);
    rects.set(
      [x0 / ATLAS_W, y0 / ATLAS_H, (x0 + TILE_PX) / ATLAS_W, (y0 + TILE_PX) / ATLAS_H],
      idx * 4,
    );
  }
  return rects;
})();

/** Returns the inner UV rect `[u0, v0, u1, v1]` of a tile's base slot. */
export const atlasTileUvRect = (
  tile: TerrainAtlasTile,
): readonly [number, number, number, number] => {
  const off = (SLOT_INDEX.get(tile) ?? 0) * 4;
  return [
    ATLAS_TILE_UV_RECTS[off]!,
    ATLAS_TILE_UV_RECTS[off + 1]!,
    ATLAS_TILE_UV_RECTS[off + 2]!,
    ATLAS_TILE_UV_RECTS[off + 3]!,
  ];
};

export const atlasTileIndex = (tile: TerrainAtlasTile): number => SLOT_INDEX.get(tile) ?? 0;

export const atlasSlotIndex = (slot: TerrainAtlasSlot): number => SLOT_INDEX.get(slot) ?? 0;

/** Albedo slots (base tiles, then biome albedo variants) come first in the atlas. */
export const ATLAS_ALBEDO_SLOT_COUNT = TERRAIN_ALBEDO_SLOTS.length;

/** Albedo slot (base tile or biome albedo variant) every atlas slot draws its texels from. */
export const ATLAS_SLOT_ALBEDO: Uint8Array = Uint8Array.from(ATLAS_SLOTS, (e) => e.albedo);

/** Per albedo slot, the atlas slot of each hashed block variant (all equal without variants). */
const VARIANT_SLOT_TABLE: Uint8Array = (() => {
  const table = new Uint8Array(TERRAIN_ALBEDO_SLOTS.length * BLOCK_VARIANT_COUNT);
  for (let albedo = 0; albedo < TERRAIN_ALBEDO_SLOTS.length; albedo += 1) {
    const slots = ATLAS_SLOTS.flatMap((e, i) => (e.albedo === albedo ? [i] : []));
    for (let v = 0; v < BLOCK_VARIANT_COUNT; v += 1) {
      table[albedo * BLOCK_VARIANT_COUNT + v] = slots[v] ?? albedo;
    }
  }
  return table;
})();

/** Atlas slot that renders `variant` (0..2) of an albedo slot. */
export const atlasVariantSlot = (albedoSlot: number, variant: number): number =>
  VARIANT_SLOT_TABLE[albedoSlot * BLOCK_VARIANT_COUNT + variant] ?? albedoSlot;

/** Atlas slot index under an atlas `(u, v)` coordinate. */
export const atlasSlotAtUv = (u: number, v: number): number => {
  const cx = Math.max(0, Math.min(ATLAS_COLS - 1, Math.floor(u * ATLAS_COLS)));
  const cy = Math.max(0, Math.min(ATLAS_ROWS - 1, Math.floor(v * ATLAS_ROWS)));
  return Math.min(ATLAS_SLOT_COUNT - 1, cy * ATLAS_COLS + cx);
};

/** Mean albedo of an atlas slot as sRGB bytes (averaged in linear light). */
export const atlasSlotAlbedoSrgb = (slotIdx: number): Rgb =>
  getAtlasRaw().albedoSrgb[slotIdx] ?? getAtlasRaw().albedoSrgb[0]!;

// Ground tiles without a dominant direction (no planks, strata, stripes or lips) are laid in any
// of the 8 hashed square orientations; directional tiles keep their authored orientation.
const ORIENTABLE_TILES: ReadonlySet<TerrainAtlasTile> = new Set<TerrainAtlasTile>([
  'grass_top',
  'moss',
  'snow_top',
  'alpine_rock',
  'cobble_road',
  'riverbed_pebble',
  'tundra_lichen',
  'volcanic_ash',
  'dirt',
  'dirt_path',
]);

/** Per atlas slot index: 1 when top faces may take any of the 8 hashed orientations. */
export const ATLAS_TILE_ORIENTABLE: Uint8Array = Uint8Array.from(ATLAS_SLOTS, (e) =>
  ORIENTABLE_TILES.has(e.tile) ? 1 : 0,
);

const topFootprints = new Map<string, Uint8Array>();

/**
 * Top face of one block of `slot` under `orientation`, box-filtered in linear light down to
 * `texels x texels` sRGB RGB bytes (row-major from the face's min corner, rows along +z): what the
 * block shows from afar, for the coarse-LOD macro texture.
 */
export const atlasTopFootprint = (slot: number, orientation: number, texels: number): Uint8Array => {
  const key = `${slot}|${orientation}|${texels}`;
  const hit = topFootprints.get(key);
  if (hit) return hit;
  const { baseRgba } = getAtlasRaw();
  const [ox, oy] = slotTileOrigin(TERRAIN_ATLAS_SPEC, slot);
  const sum = new Float64Array(texels * texels * 3);
  for (let t = 0; t < TILE_PX; t += 1) {
    for (let s = 0; s < TILE_PX; s += 1) {
      const [a, b] = orientTileLocal((s + 0.5) / TILE_PX, (t + 0.5) / TILE_PX, orientation);
      const px = Math.min(TILE_PX - 1, Math.floor(a * TILE_PX));
      const py = Math.min(TILE_PX - 1, Math.floor(b * TILE_PX));
      const src = ((oy + py) * ATLAS_W + ox + px) * 4;
      const cell = Math.floor((t * texels) / TILE_PX) * texels + Math.floor((s * texels) / TILE_PX);
      for (let c = 0; c < 3; c += 1) {
        sum[cell * 3 + c] = sum[cell * 3 + c]! + srgbByteToLinear(baseRgba[src + c]!);
      }
    }
  }
  const per = (TILE_PX / texels) ** 2;
  const out = Uint8Array.from(sum, (v) => linearToSrgbByte(v / per));
  topFootprints.set(key, out);
  return out;
};

/** Mean roughness of an atlas slot's tile (the green channel of the metallic-roughness atlas). */
export const atlasSlotRoughness = (slot: number): number => {
  const { mrRgba } = getAtlasRaw();
  const [ox, oy] = slotTileOrigin(TERRAIN_ATLAS_SPEC, slot);
  let sum = 0;
  for (let y = 0; y < TILE_PX; y += 1) {
    for (let x = 0; x < TILE_PX; x += 1) sum += mrRgba[((oy + y) * ATLAS_W + ox + x) * 4 + 1]!;
  }
  return sum / (TILE_PX * TILE_PX * 255);
};
