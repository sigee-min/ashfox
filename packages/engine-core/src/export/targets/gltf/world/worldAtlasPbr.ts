import { writeSobelNormal } from '../../../../textures/procedural/noise';
import {
  DEFAULT_ASHFOX_SETTINGS,
  type AshfoxBlockSettings,
  type BlockTilePx,
} from '../../../../settings';
import {
  ARCH_SURFACE_ROLES,
  synthesizeArchTileSurface,
  type ArchSurfaceRole,
} from './worldArchTiles';
import {
  PROP_SURFACE_ROLES,
  synthesizePropTileSurface,
  type PropSurfaceRole,
} from './worldPropTiles';

export { ARCH_SURFACE_ROLES, PROP_SURFACE_ROLES, type ArchSurfaceRole, type PropSurfaceRole };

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

export type TerrainTileModule =
  | 'earth'
  | 'ground'
  | 'snow'
  | 'foliage'
  | 'stone'
  | 'gravel'
  | 'cliff'
  | 'basalt'
  | 'cave'
  | 'wood';

export const TILE_STD_MODULE: Readonly<Record<string, TerrainTileModule>> = {
  grass_top: 'earth',
  grass_side: 'earth',
  dirt: 'earth',
  dirt_path: 'ground',
  beach_sand: 'ground',
  terracotta: 'ground',
  snow_top: 'snow',
  moss: 'foliage',
  tundra_lichen: 'foliage',
  alpine_rock: 'stone',
  cobble_road: 'stone',
  asphalt_road: 'stone',
  asphalt_lane_dashed: 'stone',
  asphalt_crosswalk: 'stone',
  concrete_slab: 'stone',
  sidewalk_paver: 'stone',
  curb_stone: 'stone',
  storm_drain_grate: 'stone',
  manhole_cover: 'stone',
  tree_grate: 'stone',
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

/** Procedural source-resolution surface of one tile: albedo, height, cavity AO, and roughness. */
export interface TileSurface {
  readonly size: number;
  readonly rgba: Uint8Array;
  readonly height: Float32Array;
  readonly ao: Float32Array;
  readonly roughness: Float32Array;
  /** Semantic surface region per pixel. */
  readonly regions: readonly string[];
  /** Whether every pixel carries procedural height and roughness channels. */
  readonly authored: { readonly height: boolean; readonly roughness: boolean };
}

const mod = (v: number, n: number): number => ((v % n) + n) % n;

const TILE_FAMILY_MAP: ReadonlyMap<string, readonly string[]> = new Map(
  Object.values(TERRAIN_TILE_FAMILIES).flatMap((members) =>
    (members as readonly string[]).map((tile) => [tile, members] as const),
  ),
);

/**
 * Resolves a possibly out-of-tile source pixel to the tile and pixel that continue the surface:
 * family windows step into their neighbours and the turf rim meets grass above and soil below.
 */
export const resolveTileTexel = (
  tile: string,
  x: number,
  y: number,
  n: number,
): readonly [string, number, number] => {
  if (tile === 'grass_side' && (y < 0 || y >= n)) {
    return [y < 0 ? 'grass_top' : 'dirt', mod(x, n), mod(y, n)];
  }
  const members = TILE_FAMILY_MAP.get(tile);
  if (members) {
    const k = Math.floor(y / n);
    const fx = mod(members.indexOf(tile) * n + x - 2 * n * k, FAMILY_WINDOWS * n);
    const w = Math.floor(fx / n);
    return [members[w]!, fx - w * n, y - k * n];
  }
  return [tile, mod(x, n), mod(y, n)];
};

/** Populates `surfaces` and `metallic` maps with periodic continuous PBR prop role tiles. */
export const appendPropTileSurfaces = (
  surfaces: Map<string, TileSurface>,
  metallic: Map<string, number>,
  size: BlockTilePx = DEFAULT_ASHFOX_SETTINGS.blocks.tilePx,
): void => {
  for (const role of PROP_SURFACE_ROLES) {
    const surface = synthesizePropTileSurface(role, size);
    surfaces.set(role, surface);
    metallic.set(role, surface.metallic);
  }
};

/** Populates `surfaces` and `metallic` maps with periodic 6-face architectural PBR tiles. */
export const appendArchTileSurfaces = (
  surfaces: Map<string, TileSurface>,
  metallic: Map<string, number>,
  size: BlockTilePx = DEFAULT_ASHFOX_SETTINGS.blocks.tilePx,
): void => {
  for (const role of ARCH_SURFACE_ROLES) {
    const surface = synthesizeArchTileSurface(role, size);
    surfaces.set(role, surface);
    metallic.set(role, surface.metallic);
  }
};

/** Tangent-space normals (OpenGL +Y) from the procedural height field, Sobel at source resolution. */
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
      writeSobelNormal(
        out,
        y * n + x,
        h(x - 1, y - 1),
        h(x, y - 1),
        h(x + 1, y - 1),
        h(x - 1, y),
        h(x + 1, y),
        h(x - 1, y + 1),
        h(x, y + 1),
        h(x + 1, y + 1),
        scale,
      );
    }
  }
  return out;
};
