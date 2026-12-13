import { SURFACE_CLASSES } from '../../../../../../../packages/library/sdk/spec/surface';
import {
  ATLAS_SLOT_COUNT,
  atlasSlotIndex,
  atlasTileIndex,
  propRoleSlotIndex,
  resolveAnyTileLayer,
  type TerrainAtlasSlot,
  type TerrainAtlasTile,
} from './worldAtlas';
import type { ArchSurfaceRole, PropSurfaceRole } from './worldAtlasPbr';

type SurfaceClass = keyof typeof SURFACE_CLASSES;
type Variation = 'rot4' | 'mirror' | 'offset' | 'none';
type ConnectClass = 0 | 1 | 2 | 3 | 4 | 5;
type LayerDefinition = readonly [
  surfaceClass: SurfaceClass,
  variation: Variation,
  connectClass?: ConnectClass,
  border?: TerrainAtlasTile,
];

type SurfaceLayer = Readonly<{
  variation: Variation;
  surfaceClass: SurfaceClass;
  borderLayer: number;
  connectClass: ConnectClass;
  weatheringClass: (typeof SURFACE_CLASSES)[SurfaceClass]['weatheringClass'];
}>;

// Block surface semantics, keyed by the atlas's closed tile/role IDs, not a second slot order.
// Connect classes: 0 disconnected, 1 wall, 2 road, 3 kerb, 4 window/frame, 5 pillar.
const TERRAIN_LAYERS: Readonly<Record<TerrainAtlasSlot, LayerDefinition>> = {
  grass_top: ['foliage', 'rot4'],
  grass_top_tropical: ['foliage', 'rot4'],
  grass_side: ['foliage', 'none'],
  moss: ['foliage', 'rot4'],
  snow_top: ['soil', 'rot4'],
  alpine_rock: ['stone', 'rot4'],
  dark_basalt: ['stone', 'none'],
  dark_basalt_b: ['stone', 'none'],
  dark_basalt_c: ['stone', 'none'],
  dark_basalt_d: ['stone', 'none'],
  terracotta: ['soil', 'rot4'],
  beach_sand: ['soil', 'rot4'],
  cobble_road: ['cobble', 'rot4', 2],
  asphalt_road: ['stone', 'offset', 2, 'curb_stone'],
  asphalt_lane_dashed: ['stone', 'none', 2, 'curb_stone'],
  asphalt_crosswalk: ['stone', 'none', 2, 'curb_stone'],
  concrete_slab: ['stone', 'rot4', 2, 'curb_stone'],
  sidewalk_paver: ['ceramic_tile', 'mirror', 2, 'curb_stone'],
  curb_stone: ['stone', 'none', 3],
  storm_drain_grate: ['metal', 'none'],
  manhole_cover: ['metal', 'none'],
  tree_grate: ['metal', 'none'],
  riverbed_pebble: ['cobble', 'rot4'],
  tundra_lichen: ['foliage', 'rot4'],
  volcanic_ash: ['soil', 'rot4'],
  cave_stone: ['stone', 'none'],
  cave_stone_b: ['stone', 'none'],
  cave_stone_c: ['stone', 'none'],
  cave_stone_d: ['stone', 'none'],
  bridge_timber: ['wood', 'none'],
  bridge_arch: ['brick', 'mirror', 1],
  dirt: ['soil', 'rot4'],
  dirt_path: ['soil', 'offset'],
  alpine_cliff: ['stone', 'none'],
  alpine_cliff_b: ['stone', 'none'],
  alpine_cliff_c: ['stone', 'none'],
  alpine_cliff_d: ['stone', 'none'],
};

const PROP_LAYERS: Readonly<Record<PropSurfaceRole, LayerDefinition>> = {
  prop_bark: ['wood', 'none'],
  prop_bark_pale: ['wood', 'none'],
  prop_leaf_broad: ['foliage', 'rot4'],
  prop_moss_rock: ['stone', 'rot4'],
  prop_stone_cut: ['stone', 'rot4'],
  prop_wood_plank: ['wood', 'none'],
  prop_thatch: ['wood', 'none'],
  prop_cloth: ['foliage', 'none'],
  prop_metal: ['metal', 'rot4'],
  prop_glass_glow: ['glass', 'none'],
  prop_soil: ['soil', 'rot4'],
  prop_water: ['glass', 'none'],
};

const ARCH_LAYERS: Readonly<Record<ArchSurfaceRole, LayerDefinition>> = {
  arch_stone_brick: ['brick', 'mirror', 1],
  arch_moss_brick: ['brick', 'mirror', 1],
  arch_cobblestone: ['cobble', 'rot4', 1],
  arch_deepslate_brick: ['brick', 'mirror', 1],
  arch_deepslate_tile: ['ceramic_tile', 'mirror', 1],
  arch_plaster_clean: ['plaster', 'offset', 1],
  arch_plaster_warm: ['plaster', 'offset', 1],
  arch_timber_frame: ['wood', 'none', 4],
  arch_oak_planks: ['wood', 'none', 1],
  arch_spruce_planks: ['wood', 'none', 1],
  arch_dark_oak_planks: ['wood', 'none', 1],
  arch_roof_slate: ['ceramic_tile', 'none'],
  arch_roof_clay: ['ceramic_tile', 'none'],
  arch_roof_thatch: ['wood', 'none'],
  arch_chimney_brick: ['brick', 'mirror', 1],
  arch_flagstone: ['stone', 'rot4'],
  arch_door_oak: ['wood', 'none', 4],
  arch_shutter_wood: ['wood', 'none', 4],
  arch_window_glow: ['glass', 'none', 4],
  arch_iron_bars: ['metal', 'none', 4],
  arch_oak_log: ['wood', 'none', 5],
  arch_birch_log: ['wood', 'none', 5],
  arch_palm_log: ['wood', 'none', 5],
  arch_chiseled_stone: ['stone', 'none', 5],
  arch_dark_oak_log: ['wood', 'none', 5],
  arch_pine_bark: ['wood', 'none', 5],
  arch_willow_bark: ['wood', 'none', 5],
  arch_cherry_bark: ['wood', 'none', 5],
  arch_deadwood_bark: ['wood', 'none', 5],
  arch_timber_trim: ['wood', 'none', 4],
  arch_terracotta: ['ceramic_tile', 'rot4', 1],
  arch_iron: ['metal', 'rot4', 5],
  arch_glass: ['glass', 'none', 4],
  arch_lantern: ['metal', 'none'],
  arch_soul_lantern: ['metal', 'none'],
  arch_concrete_raw: ['stone', 'offset', 1],
  arch_concrete_panel: ['plaster', 'none', 1],
  arch_anodized_metal: ['metal', 'none', 4],
  arch_corrugated_steel: ['metal', 'none', 1],
  arch_brick_urban: ['brick', 'mirror', 1],
  arch_neon_cyan: ['glass', 'none'],
  arch_neon_magenta: ['glass', 'none'],
  arch_neon_amber: ['glass', 'none'],
};

const addLayerRecords = <Tile extends string>(
  records: Map<number, SurfaceLayer>,
  definitions: Readonly<Record<Tile, LayerDefinition>>,
  indexOf: (tile: Tile) => number,
): void => {
  for (const tile of Object.keys(definitions) as Tile[]) {
    const [surfaceClass, variation, connectClass = 0, border] = definitions[tile];
    const index = indexOf(tile);
    if (records.has(index)) throw new Error(`Duplicate surface layer ${index}: ${tile}`);
    records.set(
      index,
      Object.freeze({
        variation,
        surfaceClass,
        borderLayer: border === undefined ? -1 : atlasTileIndex(border),
        connectClass,
        weatheringClass: SURFACE_CLASSES[surfaceClass].weatheringClass,
      }),
    );
  }
};

const buildSurfaceLayers = (): readonly SurfaceLayer[] => {
  const records = new Map<number, SurfaceLayer>();
  addLayerRecords(records, TERRAIN_LAYERS, atlasSlotIndex);
  addLayerRecords(records, PROP_LAYERS, propRoleSlotIndex);
  addLayerRecords(records, ARCH_LAYERS, resolveAnyTileLayer);
  return Object.freeze(
    Array.from({ length: ATLAS_SLOT_COUNT }, (_, index) => {
      const record = records.get(index);
      if (!record) throw new Error(`Missing surface record for atlas layer ${index}`);
      return record;
    }),
  );
};

/** One immutable surface table in the exact terrain texture-array layer order. */
export const WORLD_SURFACE_LAYERS = buildSurfaceLayers();
