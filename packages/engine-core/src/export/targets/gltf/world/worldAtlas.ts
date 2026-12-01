import { encodeCanonicalPng } from '../../../../textures/textureRecipe/png';
import { createCanonicalTextureRaster } from '../../../../textures/textureRecipe/raster';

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
] as const;

export type TerrainAtlasTile = (typeof TERRAIN_ATLAS_TILES)[number];

interface TileStyle {
  readonly shadow: readonly [number, number, number];
  readonly mid: readonly [number, number, number];
  readonly hi: readonly [number, number, number];
  readonly roughness: number;
  readonly metallic: number;
  readonly pattern: 'grain' | 'lip_grass' | 'lip_snow' | 'strata' | 'cobble' | 'plank';
}

const TILE_STYLES: Readonly<Record<TerrainAtlasTile, TileStyle>> = {
  grass_top: {
    shadow: [62, 114, 48],
    mid: [88, 148, 66],
    hi: [122, 178, 84],
    roughness: 0.82,
    metallic: 0,
    pattern: 'grain',
  },
  grass_lip: {
    shadow: [52, 92, 42],
    mid: [82, 136, 58],
    hi: [104, 84, 62],
    roughness: 0.85,
    metallic: 0,
    pattern: 'lip_grass',
  },
  moss: {
    shadow: [42, 86, 44],
    mid: [58, 112, 54],
    hi: [82, 136, 68],
    roughness: 0.86,
    metallic: 0,
    pattern: 'grain',
  },
  snow_top: {
    shadow: [184, 206, 228],
    mid: [226, 236, 246],
    hi: [248, 251, 255],
    roughness: 0.55,
    metallic: 0,
    pattern: 'grain',
  },
  snow_lip: {
    shadow: [76, 80, 90],
    mid: [212, 226, 240],
    hi: [246, 250, 255],
    roughness: 0.62,
    metallic: 0,
    pattern: 'lip_snow',
  },
  alpine_rock: {
    shadow: [78, 82, 90],
    mid: [108, 112, 120],
    hi: [138, 142, 150],
    roughness: 0.88,
    metallic: 0,
    pattern: 'strata',
  },
  dark_basalt: {
    shadow: [40, 40, 48],
    mid: [62, 62, 72],
    hi: [86, 86, 98],
    roughness: 0.88,
    metallic: 0.04,
    pattern: 'strata',
  },
  terracotta: {
    shadow: [138, 82, 54],
    mid: [176, 112, 74],
    hi: [208, 144, 96],
    roughness: 0.86,
    metallic: 0,
    pattern: 'strata',
  },
  beach_sand: {
    shadow: [186, 164, 118],
    mid: [214, 194, 144],
    hi: [236, 218, 172],
    roughness: 0.84,
    metallic: 0,
    pattern: 'grain',
  },
  cobble_road: {
    shadow: [86, 82, 78],
    mid: [128, 122, 114],
    hi: [162, 154, 142],
    roughness: 0.76,
    metallic: 0,
    pattern: 'cobble',
  },
  riverbed_pebble: {
    shadow: [54, 68, 72],
    mid: [80, 98, 102],
    hi: [112, 128, 130],
    roughness: 0.18,
    metallic: 0.04,
    pattern: 'cobble',
  },
  tundra_lichen: {
    shadow: [106, 114, 92],
    mid: [136, 144, 118],
    hi: [164, 170, 142],
    roughness: 0.84,
    metallic: 0,
    pattern: 'grain',
  },
  volcanic_ash: {
    shadow: [36, 34, 40],
    mid: [54, 52, 60],
    hi: [76, 72, 82],
    roughness: 0.9,
    metallic: 0.05,
    pattern: 'strata',
  },
  cave_stone: {
    shadow: [46, 48, 56],
    mid: [72, 76, 86],
    hi: [98, 102, 112],
    roughness: 0.72,
    metallic: 0.03,
    pattern: 'strata',
  },
  bridge_timber: {
    shadow: [86, 56, 34],
    mid: [124, 84, 52],
    hi: [158, 112, 72],
    roughness: 0.8,
    metallic: 0,
    pattern: 'plank',
  },
  bridge_arch: {
    shadow: [92, 92, 96],
    mid: [132, 130, 134],
    hi: [168, 164, 166],
    roughness: 0.82,
    metallic: 0,
    pattern: 'cobble',
  },
};

const TILE_PX = 32;
const ATLAS_GRID = 4;
const ATLAS_PX = TILE_PX * ATLAS_GRID;
const TILE_INDEX = new Map<TerrainAtlasTile, number>(TERRAIN_ATLAS_TILES.map((t, i) => [t, i]));

const hashVal = (x: number, y: number, seed: number): number => {
  let h = (Math.imul(x, 374761393) + Math.imul(y, 668265263) + Math.imul(seed, 1442695041)) | 0;
  h = Math.imul(h ^ (h >>> 13), 1274126177);
  return ((h ^ (h >>> 16)) >>> 0) / 4294967296;
};

const tileHeightSample = (style: TileStyle, lx: number, ly: number, seed: number): number => {
  const n = hashVal(lx, ly, seed) * 0.65 + hashVal(lx >> 1, ly >> 1, seed + 17) * 0.35;
  if (style.pattern === 'strata') {
    const band = Math.sin((ly / TILE_PX) * Math.PI * 6) * 0.25 + 0.5;
    return band * 0.6 + n * 0.4;
  }
  if (style.pattern === 'cobble') {
    const gx = lx % 8;
    const gy = (ly + (Math.floor(lx / 8) % 2) * 4) % 8;
    return gx === 0 || gy === 0 ? 0.12 : 0.45 + n * 0.55;
  }
  if (style.pattern === 'plank') {
    return ly % 8 === 0 ? 0.14 : 0.48 + hashVal(lx >> 2, ly, seed) * 0.45;
  }
  return n;
};

const paintTilePixel = (
  style: TileStyle,
  lx: number,
  ly: number,
  hVal: number,
): readonly [number, number, number] => {
  if (style.pattern === 'lip_grass' || style.pattern === 'lip_snow') {
    const fringe = 9 + Math.round(hashVal(lx >> 1, 3, 91) * 5);
    if (ly <= fringe) return hVal > 0.55 ? style.hi : style.mid;
    return ly <= fringe + 2
      ? style.shadow
      : style.pattern === 'lip_grass'
        ? style.hi
        : style.shadow;
  }
  if (hVal < 0.34) return style.shadow;
  if (hVal > 0.72) return style.hi;
  return style.mid;
};

const writeTileToAtlas = (
  tileIdx: number,
  style: TileStyle,
  baseRgba: Uint8Array,
  mrRgba: Uint8Array,
  normRgba: Uint8Array,
): void => {
  const tx = (tileIdx % ATLAS_GRID) * TILE_PX;
  const ty = Math.floor(tileIdx / ATLAS_GRID) * TILE_PX;
  const heights = new Float32Array(TILE_PX * TILE_PX);
  for (let ly = 0; ly < TILE_PX; ly += 1) {
    for (let lx = 0; lx < TILE_PX; lx += 1) {
      heights[ly * TILE_PX + lx] = tileHeightSample(style, lx, ly, tileIdx * 131 + 7);
    }
  }
  for (let ly = 0; ly < TILE_PX; ly += 1) {
    for (let lx = 0; lx < TILE_PX; lx += 1) {
      const hVal = heights[ly * TILE_PX + lx]!;
      const [r, g, b] = paintTilePixel(style, lx, ly, hVal);
      const dst = ((ty + ly) * ATLAS_PX + (tx + lx)) * 4;
      baseRgba[dst] = r;
      baseRgba[dst + 1] = g;
      baseRgba[dst + 2] = b;
      baseRgba[dst + 3] = 255;

      const rough = Math.max(0.08, Math.min(0.98, style.roughness + (0.5 - hVal) * 0.1));
      mrRgba[dst] = Math.round((0.86 + hVal * 0.14) * 255);
      mrRgba[dst + 1] = Math.round(rough * 255);
      mrRgba[dst + 2] = Math.round(style.metallic * 255);
      mrRgba[dst + 3] = 255;

      const hl = heights[ly * TILE_PX + ((lx + TILE_PX - 1) % TILE_PX)]!;
      const hr = heights[ly * TILE_PX + ((lx + 1) % TILE_PX)]!;
      const hu = heights[((ly + TILE_PX - 1) % TILE_PX) * TILE_PX + lx]!;
      const hd = heights[((ly + 1) % TILE_PX) * TILE_PX + lx]!;
      const [nx, ny, nz] = [(hl - hr) * 1.4, (hu - hd) * 1.4, 1];
      const len = Math.hypot(nx, ny, nz) || 1;
      normRgba[dst] = Math.round(((nx / len) * 0.5 + 0.5) * 255);
      normRgba[dst + 1] = Math.round(((ny / len) * 0.5 + 0.5) * 255);
      normRgba[dst + 2] = Math.round(((nz / len) * 0.5 + 0.5) * 255);
      normRgba[dst + 3] = 255;
    }
  }
};

export interface TerrainPbrAtlas {
  readonly baseColorPng: Uint8Array;
  readonly metallicRoughnessPng: Uint8Array;
  readonly normalPng: Uint8Array;
}

interface TerrainAtlasRaw {
  readonly baseRgba: Uint8Array;
  readonly mrRgba: Uint8Array;
  readonly normRgba: Uint8Array;
}

let cachedRaw: TerrainAtlasRaw | null = null;
let cachedAtlas: TerrainPbrAtlas | null = null;

const getAtlasRaw = (): TerrainAtlasRaw => {
  if (cachedRaw) return cachedRaw;
  const byteLen = ATLAS_PX * ATLAS_PX * 4;
  const baseRgba = new Uint8Array(byteLen);
  const mrRgba = new Uint8Array(byteLen);
  const normRgba = new Uint8Array(byteLen);
  for (let i = 0; i < TERRAIN_ATLAS_TILES.length; i += 1) {
    writeTileToAtlas(i, TILE_STYLES[TERRAIN_ATLAS_TILES[i]!]!, baseRgba, mrRgba, normRgba);
  }
  cachedRaw = { baseRgba, mrRgba, normRgba };
  return cachedRaw;
};

/** Encodes and caches the deterministic 128x128 3-tone PBR voxel terrain atlas PNGs. */
export const buildTerrainPbrAtlas = (): TerrainPbrAtlas => {
  if (cachedAtlas) return cachedAtlas;
  const { baseRgba, mrRgba, normRgba } = getAtlasRaw();
  cachedAtlas = {
    baseColorPng: encodeCanonicalPng(createCanonicalTextureRaster(ATLAS_PX, ATLAS_PX, baseRgba)),
    metallicRoughnessPng: encodeCanonicalPng(
      createCanonicalTextureRaster(ATLAS_PX, ATLAS_PX, mrRgba),
    ),
    normalPng: encodeCanonicalPng(createCanonicalTextureRaster(ATLAS_PX, ATLAS_PX, normRgba)),
  };
  return cachedAtlas;
};

/** Samples BaseColor RGB and tangent-space normal tilt from the 128x128 PBR atlas. */
export const sampleAtlasTexel = (
  tile: TerrainAtlasTile,
  uLocal: number,
  vLocal: number,
): { readonly rgb: readonly [number, number, number]; readonly normalZ: number } => {
  const { baseRgba, normRgba } = getAtlasRaw();
  const idx = TILE_INDEX.get(tile) ?? 0;
  const tx = (idx % ATLAS_GRID) * TILE_PX;
  const ty = Math.floor(idx / ATLAS_GRID) * TILE_PX;
  const lx = ((Math.floor(uLocal * TILE_PX) % TILE_PX) + TILE_PX) % TILE_PX;
  const ly = ((Math.floor(vLocal * TILE_PX) % TILE_PX) + TILE_PX) % TILE_PX;
  const off = ((ty + ly) * ATLAS_PX + (tx + lx)) * 4;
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
  const pad = 1.5 / ATLAS_PX;
  for (let idx = 0; idx < TERRAIN_ATLAS_TILES.length; idx += 1) {
    const cx = idx % ATLAS_GRID;
    const cy = Math.floor(idx / ATLAS_GRID);
    const off = idx * 4;
    rects[off] = cx / ATLAS_GRID + pad;
    rects[off + 1] = cy / ATLAS_GRID + pad;
    rects[off + 2] = (cx + 1) / ATLAS_GRID - pad;
    rects[off + 3] = (cy + 1) / ATLAS_GRID - pad;
  }
  return rects;
})();

export const atlasTileIndex = (tile: TerrainAtlasTile): number => TILE_INDEX.get(tile) ?? 0;

/** Returns representative normalized mid-tone RGB `[0..1]` for an atlas `(u, v)` coordinate. */
export const atlasTileColorAtUv = (u: number, v: number): readonly [number, number, number] => {
  const cx = Math.max(0, Math.min(ATLAS_GRID - 1, Math.floor(u * ATLAS_GRID)));
  const cy = Math.max(0, Math.min(ATLAS_GRID - 1, Math.floor(v * ATLAS_GRID)));
  const tile = TERRAIN_ATLAS_TILES[cy * ATLAS_GRID + cx] ?? 'grass_top';
  const [r, g, b] = TILE_STYLES[tile]!.mid;
  return [r / 255, g / 255, b / 255];
};
