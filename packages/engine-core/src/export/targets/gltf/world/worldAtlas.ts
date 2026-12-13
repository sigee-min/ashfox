import { validPomDepth } from '../../../../../../../packages/library/sdk/spec/surface';
import { createLazyValue } from '../../../../lazy';
import {
  DEFAULT_ASHFOX_SETTINGS,
  resolveSettings,
  type AshfoxSettingsOverride,
  type BlockTilePx,
} from '../../../../settings';
import {
  proceduralReliefDepthM,
  synthesizeProceduralTerrainTile,
} from '../../../../textures/procedural';
import { TERRAIN_TILE_PX, slotTileOrigin, terrainAtlasSpec } from './worldAtlasSpec';
import {
  ARCH_SURFACE_ROLES,
  PROP_SURFACE_ROLES,
  TERRAIN_TILE_FAMILIES,
  TILE_STD_MODULE,
  appendArchTileSurfaces,
  appendPropTileSurfaces,
  type ArchSurfaceRole,
  type PropSurfaceRole,
  type TerrainTileModule,
  type TileSurface,
} from './worldAtlasPbr';
import { archReliefDepthM, ARCH_ROLE_EMISSIVE, STRUCTURE_TO_ATLAS_TILE } from './worldArchTiles';
import {
  applyCliffWeatheringStreaks,
  encodeTerrainAtlasPngs,
  renderTerrainAtlasRaw,
  type AtlasRgb,
  type AtlasSlotSpec,
  type TerrainAtlasRaw,
  type TerrainPbrAtlas,
} from './worldAtlasCustom';

export const TERRAIN_ATLAS_TILES = [
  'grass_top',
  'moss',
  'snow_top',
  'alpine_rock',
  'dark_basalt',
  'terracotta',
  'beach_sand',
  'cobble_road',
  'asphalt_road',
  'asphalt_lane_dashed',
  'asphalt_crosswalk',
  'concrete_slab',
  'sidewalk_paver',
  'curb_stone',
  'storm_drain_grate',
  'manhole_cover',
  'tree_grate',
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
  'grass_side',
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

type AtlasSlotEntry = AtlasSlotSpec<TerrainAtlasTile | PropSurfaceRole | ArchSurfaceRole>;

const createAtlasSlotEntry = (
  albedo: number,
  tile: AtlasSlotEntry['tile'],
  reliefDepthM: number,
): AtlasSlotEntry => ({ albedo, tile, reliefDepthM });

const albedoTile = (slot: TerrainAtlasSlot): TerrainAtlasTile =>
  TERRAIN_ALBEDO_VARIANTS.find((v) => v.slot === slot)?.tile ?? (slot as TerrainAtlasTile);

const ATLAS_SLOTS: readonly AtlasSlotEntry[] = [
  ...TERRAIN_ALBEDO_SLOTS.map((s, albedo) => {
    const tile = albedoTile(s);
    return createAtlasSlotEntry(albedo, tile, proceduralReliefDepthM(tile));
  }),
  ...PROP_SURFACE_ROLES.map((role, idx) =>
    createAtlasSlotEntry(TERRAIN_ALBEDO_SLOTS.length + idx, role, proceduralReliefDepthM(role)),
  ),
  ...ARCH_SURFACE_ROLES.map((role, idx) =>
    createAtlasSlotEntry(
      TERRAIN_ALBEDO_SLOTS.length + PROP_SURFACE_ROLES.length + idx,
      role,
      archReliefDepthM(role),
    ),
  ),
];

export const ATLAS_POM_DEPTH_M = ATLAS_SLOTS.map((slot, index) => {
  if (!validPomDepth(slot.reliefDepthM))
    throw new Error(`Invalid terrain pomDepthM at layer ${index}`);
  return slot.reliefDepthM;
});

const PROP_SLOT_START = TERRAIN_ALBEDO_SLOTS.length;
const ARCH_SLOT_START = PROP_SLOT_START + PROP_SURFACE_ROLES.length;
const PROP_ROLE_SLOT = new Map<PropSurfaceRole, number>(
  PROP_SURFACE_ROLES.map((role, idx) => [role, PROP_SLOT_START + idx]),
);
const ARCH_ROLE_SLOT = new Map<ArchSurfaceRole, number>(
  ARCH_SURFACE_ROLES.map((role, idx) => [role, ARCH_SLOT_START + idx]),
);
type Rgb = readonly [number, number, number];

// Biome and road albedo tints (linear multipliers) baked into each slot's base colour.
const SLOT_ALBEDO_TINTS: Readonly<Partial<Record<TerrainAtlasSlot, Rgb>>> = {
  grass_top: [0.96, 1, 0.94],
  grass_top_tropical: [0.94, 1, 0.94],
  moss: [0.9, 0.98, 0.9],
  alpine_rock: [0.98, 0.98, 1],
  terracotta: [1, 0.97, 0.92],
  beach_sand: [1, 0.98, 0.94],
  tundra_lichen: [0.96, 0.98, 0.94],
  volcanic_ash: [0.92, 0.9, 0.94],
  riverbed_pebble: [0.96, 0.98, 1],
  cobble_road: [0.98, 0.97, 0.95],
  asphalt_road: [0.96, 0.97, 1],
  asphalt_lane_dashed: [0.96, 0.97, 1],
  asphalt_crosswalk: [0.97, 0.98, 1],
  concrete_slab: [0.98, 0.98, 0.98],
  sidewalk_paver: [0.98, 0.98, 0.98],
  curb_stone: [0.98, 0.98, 0.99],
  storm_drain_grate: [0.96, 0.97, 1],
  manhole_cover: [0.96, 0.97, 1],
  tree_grate: [0.97, 0.97, 0.98],
  dirt: [0.97, 0.95, 0.92],
  dirt_path: [1, 0.98, 0.94],
};

/** Semantic surface group for a terrain atlas tile. */
export const terrainTileModule = (tile: TerrainAtlasTile): TerrainTileModule =>
  TILE_STD_MODULE[tile]!;

export const ATLAS_SLOT_COUNT = ATLAS_SLOTS.length;

const NATURAL_TERRAIN_MODULES: ReadonlySet<TerrainTileModule> = new Set([
  'earth',
  'ground',
  terrainTileModule('snow_top'),
  'foliage',
  'gravel',
  'cliff',
  'basalt',
  'cave',
]);

const NATURAL_TERRAIN_FLAGS = Uint8Array.from(ATLAS_SLOTS, (slot, idx) => {
  if (idx >= PROP_SLOT_START) return 0;
  const tile = slot.tile as TerrainAtlasTile;
  return tile === 'alpine_rock' || NATURAL_TERRAIN_MODULES.has(TILE_STD_MODULE[tile]!) ? 1 : 0;
});

/** Whether an atlas layer belongs to a natural-terrain block category (ground, rock, soil, snow). */
export const isNaturalTerrainLayer = (layer: number): boolean =>
  layer >= 0 && layer < ATLAS_SLOT_COUNT && NATURAL_TERRAIN_FLAGS[layer] === 1;

export const isArchitectureAtlasLayer = (layer: number): boolean =>
  layer >= ARCH_SLOT_START && layer < ATLAS_SLOT_COUNT;
export const TERRAIN_ATLAS_SPEC = terrainAtlasSpec(TERRAIN_TILE_PX, ATLAS_SLOT_COUNT);
const { tilePx: TILE_PX } = TERRAIN_ATLAS_SPEC;
const { width: ATLAS_W, height: ATLAS_H } = TERRAIN_ATLAS_SPEC;
const SLOT_INDEX = new Map<TerrainAtlasSlot, number>(TERRAIN_ALBEDO_SLOTS.map((t, i) => [t, i]));

const SLOT_TINTS_BY_ALBEDO: readonly AtlasRgb[] = [
  ...TERRAIN_ALBEDO_SLOTS.map((slot): AtlasRgb => SLOT_ALBEDO_TINTS[slot] ?? [1, 1, 1]),
  ...PROP_SURFACE_ROLES.map((): AtlasRgb => [1, 1, 1]),
  ...ARCH_SURFACE_ROLES.map((): AtlasRgb => [1, 1, 1]),
];

interface CompiledTerrainTiles {
  readonly surfaces: ReadonlyMap<string, TileSurface>;
  readonly metallic: ReadonlyMap<string, number>;
}

const synthesizeSingleTile = (
  tile: TerrainAtlasTile,
  size: BlockTilePx,
  surfaces: Map<string, TileSurface>,
  metallic: Map<string, number>,
): void => {
  let surface: TileSurface & { readonly metallic: number } = synthesizeProceduralTerrainTile(
    tile,
    size,
  );
  if (tile.startsWith('alpine_cliff')) {
    const fam: readonly string[] = TERRAIN_TILE_FAMILIES.alpine_cliff;
    surface = applyCliffWeatheringStreaks(surface, Math.max(0, fam.indexOf(tile)), fam.length);
  } else if (tile.startsWith('dark_basalt')) {
    const fam: readonly string[] = TERRAIN_TILE_FAMILIES.dark_basalt;
    surface = applyCliffWeatheringStreaks(surface, Math.max(0, fam.indexOf(tile)), fam.length);
  }
  surfaces.set(tile, surface);
  metallic.set(tile, surface.metallic);
};

const synthesizeTerrainTiles = (size: BlockTilePx = TERRAIN_TILE_PX): CompiledTerrainTiles => {
  const surfaces = new Map<string, TileSurface>();
  const metallic = new Map<string, number>();
  for (const tile of TERRAIN_ATLAS_TILES) {
    synthesizeSingleTile(tile, size, surfaces, metallic);
  }
  appendPropTileSurfaces(surfaces, metallic, size);
  appendArchTileSurfaces(surfaces, metallic, size);
  return { surfaces, metallic };
};

/** Synthesizes every terrain atlas tile to its continuous mathematical PBR surface. */
export const compileTerrainTileSurfaces = (
  size: BlockTilePx = TERRAIN_TILE_PX,
): ReadonlyMap<string, TileSurface> => synthesizeTerrainTiles(size).surfaces;

const getAtlasRaw = createLazyValue<TerrainAtlasRaw>(() => {
  const { surfaces, metallic } = synthesizeTerrainTiles(TERRAIN_TILE_PX);
  return renderTerrainAtlasRaw(
    TERRAIN_ATLAS_SPEC,
    ATLAS_SLOTS,
    SLOT_TINTS_BY_ALBEDO,
    surfaces,
    metallic,
    1,
  );
});

const getDefaultTerrainPbrAtlas = createLazyValue<TerrainPbrAtlas>(() =>
  encodeTerrainAtlasPngs(TERRAIN_ATLAS_SPEC, getAtlasRaw(), 'retained'),
);

/** Encodes and caches the power-of-two procedural PBR terrain atlas (`128x128` default -> `2048x2048`). */
export const buildTerrainPbrAtlas = (settings?: AshfoxSettingsOverride): TerrainPbrAtlas => {
  if (!settings) return getDefaultTerrainPbrAtlas();
  const { blocks } = resolveSettings(settings);
  if (
    blocks.normalStrength === DEFAULT_ASHFOX_SETTINGS.blocks.normalStrength &&
    blocks.tilePx === TERRAIN_TILE_PX
  ) {
    return getDefaultTerrainPbrAtlas();
  }
  const spec = terrainAtlasSpec(blocks.tilePx, ATLAS_SLOT_COUNT);
  const { surfaces, metallic } = synthesizeTerrainTiles(blocks.tilePx);
  const raw = renderTerrainAtlasRaw(
    spec,
    ATLAS_SLOTS,
    SLOT_TINTS_BY_ALBEDO,
    surfaces,
    metallic,
    blocks.normalStrength / DEFAULT_ASHFOX_SETTINGS.blocks.normalStrength,
  );
  return encodeTerrainAtlasPngs(spec, raw, 'disposable');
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
export const atlasTileIndex = (tile: TerrainAtlasTile): number => SLOT_INDEX.get(tile) ?? 0;

export const propRoleSlotIndex = (role: PropSurfaceRole): number =>
  PROP_ROLE_SLOT.get(role) ?? PROP_SLOT_START;

/** Resolves any terrain, prop, or structure tile id onto its canonical array layer index. */
export const resolveAnyTileLayer = (tileId: string): number => {
  const mapped = STRUCTURE_TO_ATLAS_TILE[tileId] ?? tileId;
  const archIdx = ARCH_ROLE_SLOT.get(mapped as ArchSurfaceRole);
  if (archIdx !== undefined) return archIdx;
  const propIdx = PROP_ROLE_SLOT.get(mapped as PropSurfaceRole);
  if (propIdx !== undefined) return propIdx;
  const terrainIdx = SLOT_INDEX.get(mapped as TerrainAtlasSlot);
  if (terrainIdx !== undefined) return terrainIdx;
  return ARCH_SLOT_START;
};

/** Returns the inner UV rect `[u0, v0, u1, v1]` of a prop surface role slot. */
export const propRoleUvRect = (
  role: PropSurfaceRole,
): readonly [number, number, number, number] => {
  const off = propRoleSlotIndex(role) * 4;
  return [
    ATLAS_TILE_UV_RECTS[off]!,
    ATLAS_TILE_UV_RECTS[off + 1]!,
    ATLAS_TILE_UV_RECTS[off + 2]!,
    ATLAS_TILE_UV_RECTS[off + 3]!,
  ];
};

export const atlasSlotIndex = (slot: TerrainAtlasSlot): number => SLOT_INDEX.get(slot) ?? 0;

/** Albedo slots (base tiles, then biome albedo variants) come first in the atlas. */
/** Albedo slot (base tile or biome albedo variant) every atlas slot draws its texels from. */
export const ATLAS_SLOT_ALBEDO: Uint8Array = Uint8Array.from(ATLAS_SLOTS, (e) => e.albedo);

/** Mean albedo of an atlas slot as sRGB bytes (averaged in linear light). */
export const atlasSlotAlbedoSrgb = (slotIdx: number): Rgb =>
  getAtlasRaw().albedoSrgb[slotIdx] ?? getAtlasRaw().albedoSrgb[0]!;

/** Glass slots differ by voxel LOD and use dedicated chunk materials. */
export const WORLD_GLASS_LAYER = resolveAnyTileLayer('arch_glass');
export const WORLD_WINDOW_GLOW_LAYER = resolveAnyTileLayer('arch_window_glow');

export interface AtlasEmissiveLayer {
  readonly layer: number;
  readonly role: ArchSurfaceRole;
  readonly rgb: readonly [number, number, number];
  readonly intensity: number;
}

/** Emissive atlas layers exported into the world terrain array material contract. */
export const ATLAS_EMISSIVE_LAYERS: readonly AtlasEmissiveLayer[] = ARCH_SURFACE_ROLES.flatMap(
  (role) => {
    const spec = ARCH_ROLE_EMISSIVE[role];
    if (!spec) return [];
    return [{ layer: resolveAnyTileLayer(role), role, rgb: spec.rgb, intensity: spec.intensity }];
  },
);
