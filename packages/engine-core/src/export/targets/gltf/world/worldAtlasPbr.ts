import type { SpritePixelEvidence } from '../../../../compiler/sprite/contract';
import { DEFAULT_ASHFOX_SETTINGS, type AshfoxBlockSettings } from '../../../../settings';
import {
  PROP_SURFACE_ROLES,
  PROP_TILE_SPECS,
  synthesizePropTileSurface,
  type PropSurfaceRole,
} from './worldPropTiles';

export { PROP_SURFACE_ROLES, type PropSurfaceRole };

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
