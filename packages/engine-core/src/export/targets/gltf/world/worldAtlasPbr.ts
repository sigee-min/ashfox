import type { SpritePixelEvidence } from '../../../../compiler/sprite/contract';
import { DEFAULT_ASHFOX_SETTINGS, type AshfoxBlockSettings } from '../../../../settings';

/** Relief of an authored height of 1 over a tile that spans one metre of texture. */
export const TILE_NORMAL_DEPTH_M = 0.025;

/** Normal relief depth in metres scaled by `blocks.normalStrength`. */
export const tileNormalDepthM = (
  blocks: AshfoxBlockSettings = DEFAULT_ASHFOX_SETTINGS.blocks,
): number =>
  TILE_NORMAL_DEPTH_M * (blocks.normalStrength / DEFAULT_ASHFOX_SETTINGS.blocks.normalStrength);

const FAMILY_WINDOWS = 4;

/**
 * Cliff families: four tiles that are windows of one sheared field, so stacked and adjacent faces
 * continue a single rock mass instead of repeating one tile. Window `v`'s right neighbour is
 * `v + 1` and the window below it is `v - 2` (mod 4).
 */
export const TERRAIN_TILE_FAMILIES = {
  alpine_cliff: ['alpine_cliff', 'alpine_cliff_b', 'alpine_cliff_c', 'alpine_cliff_d'],
  dark_basalt: ['dark_basalt', 'dark_basalt_b', 'dark_basalt_c', 'dark_basalt_d'],
  cave_stone: ['cave_stone', 'cave_stone_b', 'cave_stone_c', 'cave_stone_d'],
} as const;

/** Tiles whose top band is a cap: they wrap horizontally and never vertically. */
const LIP_TILES: ReadonlySet<string> = new Set(['grass_lip', 'snow_lip']);

export type TerrainTileModule =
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
export const TILE_STD_MODULE: Readonly<Record<string, TerrainTileModule>> = {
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

/**
 * Family window for a face cell. `dir` is +1 when texture u grows with the world coordinate, `col`
 * counts cells along that coordinate and `rowUp` counts cells upward.
 */
export const familyWindow = (dir: 1 | -1, col: number, rowUp: number): number =>
  (((dir * col + 2 * rowUp) % FAMILY_WINDOWS) + FAMILY_WINDOWS) % FAMILY_WINDOWS;

/** Authored source-resolution surface of one tile: albedo, height and roughness per pixel. */
export interface TileSurface {
  readonly size: number;
  readonly rgba: Uint8Array;
  readonly height: Float32Array;
  readonly roughness: Float32Array;
  /** Paint layer that produced each pixel. */
  readonly regions: readonly string[];
  /** Whether every pixel carries authored height and roughness channels. */
  readonly authored: { readonly height: boolean; readonly roughness: boolean };
}

/** Reads authored height (flat when absent, never derived from colour) and roughness. */
export const readTileSurface = (
  rgba: Uint8Array,
  size: number,
  evidence: readonly (SpritePixelEvidence | null)[],
  scalarRoughness: number,
): TileSurface => {
  const height = new Float32Array(size * size);
  const roughness = new Float32Array(size * size);
  const regions: string[] = [];
  const authored = { height: true, roughness: true };
  for (let i = 0; i < height.length; i += 1) {
    const ev = evidence[i] ?? null;
    height[i] = ev?.height ?? 0.5;
    roughness[i] = ev?.roughness ?? scalarRoughness;
    regions.push(ev?.layer ?? '');
    authored.height &&= ev?.height !== undefined;
    authored.roughness &&= ev?.roughness !== undefined;
  }
  return { size, rgba, height, roughness, regions, authored };
};

const mod = (v: number, n: number): number => ((v % n) + n) % n;

const familyOf = (tile: string): readonly string[] | null => {
  for (const members of Object.values(TERRAIN_TILE_FAMILIES)) {
    if ((members as readonly string[]).includes(tile)) return members;
  }
  return null;
};

/**
 * Resolves a possibly out-of-tile source pixel to the tile and pixel that continue the surface:
 * family windows step into their neighbours, lips clamp vertically, other tiles wrap.
 */
export const resolveTileTexel = (
  tile: string,
  x: number,
  y: number,
  n: number,
): readonly [string, number, number] => {
  const members = familyOf(tile);
  if (members) {
    const k = Math.floor(y / n);
    const fx = mod(members.indexOf(tile) * n + x - 2 * n * k, FAMILY_WINDOWS * n);
    const w = Math.floor(fx / n);
    return [members[w]!, fx - w * n, y - k * n];
  }
  if (LIP_TILES.has(tile)) return [tile, mod(x, n), Math.max(0, Math.min(n - 1, y))];
  return [tile, mod(x, n), mod(y, n)];
};

export const PROP_SURFACE_ROLES = [
  'prop_bark',
  'prop_bark_pale',
  'prop_leaf_broad',
  'prop_leaf_needle',
  'prop_leaf_frond',
  'prop_moss_rock',
  'prop_stone_cut',
  'prop_wood_plank',
  'prop_thatch',
  'prop_cloth',
  'prop_metal',
  'prop_glass_glow',
  'prop_soil',
  'prop_water',
] as const;

export type PropSurfaceRole = (typeof PROP_SURFACE_ROLES)[number];

interface PropTexelSample {
  readonly lum: number;
  readonly height: number;
  readonly roughness: number;
}

type PropTexelFn = (x: number, y: number, n: number) => PropTexelSample;

const clamp = (v: number, lo: number, hi: number): number => Math.max(lo, Math.min(hi, v));

const torusDist = (dx: number, dy: number, n: number): number => {
  const wx = Math.abs(dx) > n * 0.5 ? n - Math.abs(dx) : Math.abs(dx);
  const wy = Math.abs(dy) > n * 0.5 ? n - Math.abs(dy) : Math.abs(dy);
  return Math.hypot(wx, wy);
};

const hash2d = (x: number, y: number, seed: number): number => {
  let h = (Math.imul(x, 374761393) + Math.imul(y, 668265263) + Math.imul(seed, 1442695041)) | 0;
  h = Math.imul(h ^ (h >>> 13), 1274126177);
  return ((h ^ (h >>> 16)) >>> 0) / 4294967296;
};

const sampleBark: PropTexelFn = (x, y, n) => {
  const [u, v] = [x / n, y / n];
  const warp = Math.sin(v * Math.PI * 4) * 0.45 + Math.sin(v * Math.PI * 8 + 1.1) * 0.2;
  const ridge = Math.sin((u * 5 + warp) * Math.PI * 2);
  const plateBreak = (x + (y >> 4) * 4) % 8 === 0 && (y + (x >> 3) * 3) % 16 < 12;
  const grain = (hash2d(x, y >> 1, 11) - 0.5) * 0.06;
  if (plateBreak || ridge < -0.58) {
    return { lum: 0.72 + grain * 0.5, height: 0.14, roughness: 0.96 };
  }
  const t = clamp(ridge * 0.5 + 0.5, 0, 1);
  return { lum: 0.8 + t * 0.18 + grain, height: 0.35 + t * 0.55, roughness: 0.93 - t * 0.08 };
};

const sampleBarkPale: PropTexelFn = (x, y, n) => {
  const band = Math.sin((y / n) * Math.PI * 6) * 0.03;
  const row = y % 6;
  const seg = (x + ((Math.floor(y / 6) * 11) % n)) % 16;
  const lenticel = row === 2 && seg >= 2 && seg <= 7;
  const knot = row === 4 && seg >= 10 && seg <= 13;
  if (lenticel || knot) {
    return { lum: 0.62, height: 0.22, roughness: 0.92 };
  }
  const paper = (hash2d(x >> 2, y, 23) - 0.5) * 0.05;
  return { lum: 0.92 + band + paper, height: 0.72 + band * 2, roughness: 0.82 };
};

const LEAF_CENTERS: readonly (readonly [number, number])[] = [
  [4, 4],
  [12, 3],
  [20, 5],
  [28, 3],
  [0, 12],
  [8, 11],
  [16, 13],
  [24, 11],
  [4, 20],
  [12, 19],
  [20, 21],
  [28, 19],
  [0, 28],
  [8, 27],
  [16, 29],
  [24, 27],
];

const sampleLeafBroad: PropTexelFn = (x, y, n) => {
  let best = 99;
  let vein = 0;
  for (const [cx, cy] of LEAF_CENTERS) {
    const d = torusDist(x - cx, y - cy, n);
    if (d < best) {
      best = d;
      const wx = ((x - cx + n * 1.5) % n) - n * 0.5;
      const wy = ((y - cy + n * 1.5) % n) - n * 0.5;
      vein = Math.abs(wx - wy * 0.35) < 0.75 && d < 3.6 ? 1 : 0;
    }
  }
  if (best > 4.2) return { lum: 0.66, height: 0.15, roughness: 0.9 };
  const dome = clamp(1 - best / 4.2, 0, 1);
  return {
    lum: 0.78 + dome * 0.2 + vein * 0.02,
    height: 0.36 + dome * 0.52 + vein * 0.1,
    roughness: 0.84 - dome * 0.16,
  };
};

const sampleLeafNeedle: PropTexelFn = (x, y) => {
  const cellX = ((x + (y >> 3) * 4) % 8) - 3.5;
  const cellY = (y % 8) - 3.5;
  const spray = Math.abs(cellX) * 0.85 + Math.abs(cellY + cellX * 0.35);
  const needle = Math.sin((cellX * 2.2 - cellY * 1.4) * 1.6);
  const jitter = (hash2d(x, y, 37) - 0.5) * 0.05;
  if (spray > 4.4) return { lum: 0.66, height: 0.14, roughness: 0.94 };
  const tip = clamp(1 - spray / 4.4, 0, 1);
  const ridge = needle > 0 ? 1 : 0;
  return {
    lum: clamp(0.75 + tip * 0.16 + ridge * 0.08 + jitter, 0.66, 1),
    height: 0.3 + tip * 0.38 + ridge * 0.24,
    roughness: 0.88 - ridge * 0.12,
  };
};

const sampleLeafFrond: PropTexelFn = (x, y) => {
  const localX = (x % 16) - 8;
  const rib = Math.abs(localX) <= 0.6;
  if (rib) return { lum: 0.96, height: 0.92, roughness: 0.7 };
  const diag = ((Math.abs(localX) * 1.15 + y + (x >= 16 ? 2 : 0)) % 4) / 4;
  const gap = Math.abs(localX) > 6.5 || diag < 0.22;
  if (gap) return { lum: 0.72, height: 0.2, roughness: 0.88 };
  const crest = Math.sin(((diag - 0.22) / 0.78) * Math.PI);
  return { lum: 0.82 + crest * 0.16, height: 0.42 + crest * 0.42, roughness: 0.78 - crest * 0.1 };
};

const ROCK_SEEDS: readonly (readonly [number, number, number])[] = [
  [5, 6, 0.92],
  [16, 4, 0.85],
  [26, 9, 0.96],
  [8, 19, 0.88],
  [21, 18, 0.94],
  [14, 28, 0.82],
  [29, 27, 0.9],
];

const sampleMossRock: PropTexelFn = (x, y, n) => {
  let d1 = 99;
  let d2 = 99;
  let facet = 0.9;
  for (const [sx, sy, f] of ROCK_SEEDS) {
    const d = torusDist(x - sx, y - sy, n);
    if (d < d1) {
      d2 = d1;
      d1 = d;
      facet = f;
    } else if (d < d2) {
      d2 = d;
    }
  }
  const edge = d2 - d1;
  if (edge < 1.5) return { lum: 0.72, height: 0.16, roughness: 0.94 };
  const bevel = clamp((edge - 1.5) / 2.5, 0, 1);
  const grain = (hash2d(x >> 1, y >> 1, 53) - 0.5) * 0.05;
  return {
    lum: clamp(facet * (0.86 + bevel * 0.12) + grain, 0.7, 1),
    height: 0.4 + bevel * 0.45 + (facet - 0.85) * 0.6,
    roughness: 0.88 - bevel * 0.12,
  };
};

const sampleStoneCut: PropTexelFn = (x, y) => {
  const row = y >> 4;
  const sx = (x + row * 8) % 16;
  const sy = y % 16;
  const mortar = sx === 0 || sy === 0;
  if (mortar) return { lum: 0.72, height: 0.15, roughness: 0.94 };
  const bevel = sx === 1 || sy === 1 || sx === 15 || sy === 15;
  const blockTone = (hash2d(Math.floor((x + row * 8) / 16) % 2, row, 71) - 0.5) * 0.06;
  const chisel = (hash2d(x >> 1, y >> 1, 79) - 0.5) * 0.05;
  return {
    lum: clamp((bevel ? 0.94 : 0.88) + blockTone + chisel, 0.7, 1),
    height: bevel ? 0.62 : 0.82 + chisel,
    roughness: bevel ? 0.84 : 0.8,
  };
};

const sampleWoodPlank: PropTexelFn = (x, y, n) => {
  const plankIdx = x >> 3;
  const px = x % 8;
  const py = (y + plankIdx * 11) % n;
  if (px === 0 || py === 0) return { lum: 0.7, height: 0.14, roughness: 0.92 };
  const fiber = Math.sin(px * 1.8 + Math.sin((y / n) * Math.PI * 2 + plankIdx) * 1.3) * 0.06;
  const boardTone = (hash2d(plankIdx, (y + plankIdx * 11) >> 5, 97) - 0.5) * 0.06;
  return {
    lum: clamp(0.89 + fiber + boardTone, 0.72, 1),
    height: 0.64 + fiber * 2.4,
    roughness: 0.8 - fiber,
  };
};

const sampleThatch: PropTexelFn = (x, y, n) => {
  const bundle = x >> 2;
  const bx = x % 4;
  const by = (y + (bundle % 2) * 8) % 16;
  const tie = y === 7 || y === 23;
  if (tie) return { lum: 0.76, height: 0.88, roughness: 0.9 };
  if (bx === 0 || by === 0) return { lum: 0.73, height: 0.24, roughness: 0.96 };
  const straw = Math.sin(((bx * 2 + y * 0.7) / n) * Math.PI * 6) * 0.07;
  return {
    lum: clamp(0.88 + straw, 0.74, 1),
    height: 0.58 + straw * 2.6,
    roughness: 0.91 - straw * 0.5,
  };
};

const sampleCloth: PropTexelFn = (x, y, n) => {
  const fold = Math.sin((x / n) * Math.PI * 4) * 0.05;
  const warp = (x >> 1) % 2 === 0;
  const weft = (y >> 1) % 2 === 0;
  const weave = warp === weft ? 0.05 : -0.05;
  return {
    lum: clamp(0.91 + fold + weave, 0.78, 1),
    height: 0.58 + fold * 3 + weave * 2.2,
    roughness: 0.88 - weave * 0.4,
  };
};

const sampleMetal: PropTexelFn = (x, y, n) => {
  const border = x === 0 || y === 0 || x === n - 1 || y === n - 1;
  const rivet = (x === 3 || x === n - 4) && (y === 3 || y === n - 4);
  if (rivet) return { lum: 0.98, height: 0.94, roughness: 0.3 };
  if (border) return { lum: 0.76, height: 0.3, roughness: 0.48 };
  const brush = Math.sin((y / n) * Math.PI * 10 + hash2d(x >> 2, y, 113) * 0.6) * 0.06;
  return { lum: clamp(0.88 + brush, 0.74, 1), height: 0.56 + brush * 1.8, roughness: 0.38 - brush };
};

const sampleGlassGlow: PropTexelFn = (x, y, n) => {
  const frame = x <= 1 || y <= 1 || x >= n - 2 || y >= n - 2;
  const lead = Math.abs(x - y) <= 1 || Math.abs(x + y - (n - 1)) <= 1;
  if (frame || lead) return { lum: 0.78, height: 0.32, roughness: 0.46 };
  const cx = (x - n * 0.5) / (n * 0.5);
  const cy = (y - n * 0.5) / (n * 0.5);
  const glow = clamp(1 - Math.hypot(cx, cy) * 0.35, 0.75, 1);
  return { lum: 0.88 + glow * 0.12, height: 0.78 + glow * 0.15, roughness: 0.18 };
};

const sampleSoil: PropTexelFn = (x, y, n) => {
  const furrow = Math.sin((y / n) * Math.PI * 8) * 0.1;
  const clod = (hash2d(x >> 1, y >> 1, 131) - 0.5) * 0.12;
  return {
    lum: clamp(0.84 + furrow * 0.6 + clod, 0.7, 0.98),
    height: clamp(0.5 + furrow * 2.8 + clod * 1.8, 0.1, 0.95),
    roughness: 0.93 - furrow * 0.2,
  };
};

const sampleWater: PropTexelFn = (x, y, n) => {
  const [u, v] = [x / n, y / n];
  const wave =
    Math.sin(u * Math.PI * 4 + Math.cos(v * Math.PI * 4) * 1.2) * 0.5 +
    Math.cos(v * Math.PI * 6 - u * Math.PI * 2) * 0.5;
  return {
    lum: clamp(0.9 + wave * 0.08, 0.8, 1),
    height: clamp(0.5 + wave * 0.35, 0.15, 0.9),
    roughness: clamp(0.12 - wave * 0.04, 0.06, 0.2),
  };
};

const PROP_TILE_SPECS: Readonly<
  Record<PropSurfaceRole, { readonly sample: PropTexelFn; readonly metallic: number }>
> = {
  prop_bark: { sample: sampleBark, metallic: 0 },
  prop_bark_pale: { sample: sampleBarkPale, metallic: 0 },
  prop_leaf_broad: { sample: sampleLeafBroad, metallic: 0 },
  prop_leaf_needle: { sample: sampleLeafNeedle, metallic: 0 },
  prop_leaf_frond: { sample: sampleLeafFrond, metallic: 0 },
  prop_moss_rock: { sample: sampleMossRock, metallic: 0 },
  prop_stone_cut: { sample: sampleStoneCut, metallic: 0 },
  prop_wood_plank: { sample: sampleWoodPlank, metallic: 0 },
  prop_thatch: { sample: sampleThatch, metallic: 0 },
  prop_cloth: { sample: sampleCloth, metallic: 0 },
  prop_metal: { sample: sampleMetal, metallic: 0.85 },
  prop_glass_glow: { sample: sampleGlassGlow, metallic: 0.05 },
  prop_soil: { sample: sampleSoil, metallic: 0 },
  prop_water: { sample: sampleWater, metallic: 0 },
};

const synthesizePropTileSurface = (role: PropSurfaceRole, size = 32): TileSurface => {
  const sample = PROP_TILE_SPECS[role].sample;
  const rgba = new Uint8Array(size * size * 4);
  const height = new Float32Array(size * size);
  const roughness = new Float32Array(size * size);
  const regions = new Array<string>(size * size).fill(role);
  for (let y = 0; y < size; y += 1) {
    for (let x = 0; x < size; x += 1) {
      const i = y * size + x;
      const px = sample(x, y, size);
      const byte = Math.round(clamp(px.lum, 0.5, 1) * 255);
      rgba[i * 4] = byte;
      rgba[i * 4 + 1] = byte;
      rgba[i * 4 + 2] = byte;
      rgba[i * 4 + 3] = 255;
      height[i] = clamp(px.height, 0, 1);
      roughness[i] = clamp(px.roughness, 0.05, 1);
    }
  }
  return { size, rgba, height, roughness, regions, authored: { height: true, roughness: true } };
};

/** Populates `surfaces` and `metallic` maps with periodic PBR prop role tiles. */
export const appendPropTileSurfaces = (
  surfaces: Map<string, TileSurface>,
  metallic: Map<string, number>,
): void => {
  for (const role of PROP_SURFACE_ROLES) {
    surfaces.set(role, synthesizePropTileSurface(role));
    metallic.set(role, PROP_TILE_SPECS[role].metallic);
  }
};

/** Tangent-space normals (OpenGL +Y) from the authored height field, Sobel at source resolution. */
export const tileSurfaceNormals = (
  tile: string,
  surfaces: ReadonlyMap<string, TileSurface>,
  normalDepthM = TILE_NORMAL_DEPTH_M,
): Float32Array => {
  const n = surfaces.get(tile)!.size;
  const h = (x: number, y: number): number => {
    const [t, sx, sy] = resolveTileTexel(tile, x, y, n);
    const s = surfaces.get(t)!;
    return s.height[sy * s.size + sx]!;
  };
  const scale = normalDepthM * n;
  const out = new Float32Array(n * n * 3);
  for (let y = 0; y < n; y += 1) {
    for (let x = 0; x < n; x += 1) {
      const gx =
        (h(x + 1, y - 1) + 2 * h(x + 1, y) + h(x + 1, y + 1) - h(x - 1, y - 1)) / 8 -
        (2 * h(x - 1, y) + h(x - 1, y + 1)) / 8;
      const gyDown =
        (h(x - 1, y + 1) + 2 * h(x, y + 1) + h(x + 1, y + 1) - h(x - 1, y - 1)) / 8 -
        (2 * h(x, y - 1) + h(x + 1, y - 1)) / 8;
      const nx = -gx * scale;
      const ny = gyDown * scale;
      const len = Math.hypot(nx, ny, 1);
      const o = (y * n + x) * 3;
      out[o] = nx / len;
      out[o + 1] = ny / len;
      out[o + 2] = 1 / len;
    }
  }
  return out;
};
