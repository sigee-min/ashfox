import { DEFAULT_ASHFOX_SETTINGS, type BlockTilePx } from '../../../../settings';
import { ownedCopy, type ReadonlyFloat32Array } from '../../../../readonlyBuffer';
import { cachedProceduralStructureTile } from '../../../../textures/procedural/structure';
import { STRUCTURE_TILE_SPECS } from '../../../../textures/procedural/structureSpecs';
import { LEAF_SPECIES_IDS } from '../../../../textures/procedural/leafBlockAtlas';
import { leafStructureTileId } from '../../../../textures/procedural/leafStructureTiles';

export const ARCH_SURFACE_ROLES = [
  'arch_stone_brick',
  'arch_moss_brick',
  'arch_cobblestone',
  'arch_deepslate_brick',
  'arch_deepslate_tile',
  'arch_plaster_clean',
  'arch_plaster_warm',
  'arch_timber_frame',
  'arch_oak_planks',
  'arch_spruce_planks',
  'arch_dark_oak_planks',
  'arch_roof_slate',
  'arch_roof_clay',
  'arch_roof_thatch',
  'arch_chimney_brick',
  'arch_flagstone',
  'arch_door_oak',
  'arch_shutter_wood',
  'arch_window_glow',
  'arch_iron_bars',
  'arch_oak_log',
  'arch_birch_log',
  'arch_palm_log',
  'arch_chiseled_stone',
  'arch_dark_oak_log',
  'arch_pine_bark',
  'arch_willow_bark',
  'arch_cherry_bark',
  'arch_deadwood_bark',
  'arch_timber_trim',
  'arch_terracotta',
  'arch_iron',
  'arch_glass',
  'arch_lantern',
  'arch_soul_lantern',
  'arch_concrete_raw',
  'arch_concrete_panel',
  'arch_anodized_metal',
  'arch_corrugated_steel',
  'arch_brick_urban',
  'arch_neon_cyan',
  'arch_neon_magenta',
  'arch_neon_amber',
] as const;

export type ArchSurfaceRole = (typeof ARCH_SURFACE_ROLES)[number];

const ARCH_ROLE_SPEC: Readonly<Record<ArchSurfaceRole, string>> = {
  arch_stone_brick: 'stone_bricks',
  arch_moss_brick: 'mossy_stone_bricks',
  arch_cobblestone: 'cobblestone',
  arch_deepslate_brick: 'deepslate_bricks',
  arch_deepslate_tile: 'deepslate_tiles',
  arch_plaster_clean: 'plaster_white',
  arch_plaster_warm: 'plaster_cream',
  arch_timber_frame: 'spruce_log_side',
  arch_oak_planks: 'oak_planks',
  arch_spruce_planks: 'spruce_planks',
  arch_dark_oak_planks: 'dark_oak_planks',
  arch_roof_slate: 'slate_shingles',
  arch_roof_clay: 'red_terracotta',
  arch_roof_thatch: 'hay_side',
  arch_chimney_brick: 'bricks',
  arch_flagstone: 'polished_andesite',
  arch_door_oak: 'oak_door',
  arch_shutter_wood: 'spruce_door',
  arch_window_glow: 'window_glow',
  arch_iron_bars: 'iron_bars',
  arch_oak_log: 'oak_log_side',
  arch_birch_log: 'birch_log_side',
  arch_palm_log: 'palm_log_side',
  arch_chiseled_stone: 'chiseled_stone_bricks',
  arch_dark_oak_log: 'dark_oak_log_side',
  arch_pine_bark: 'pine_bark_side',
  arch_willow_bark: 'willow_bark_side',
  arch_cherry_bark: 'cherry_bark_side',
  arch_deadwood_bark: 'deadwood_bark_side',
  arch_timber_trim: 'timber_trim',
  arch_terracotta: 'terracotta',
  arch_iron: 'iron_block',
  arch_glass: 'glass',
  arch_lantern: 'lantern',
  arch_soul_lantern: 'soul_lantern',
  arch_concrete_raw: 'gray_concrete',
  arch_concrete_panel: 'light_gray_concrete',
  arch_anodized_metal: 'anodized_metal',
  arch_corrugated_steel: 'corrugated_steel',
  arch_brick_urban: 'urban_brick',
  arch_neon_cyan: 'scifi_led_cyan',
  arch_neon_magenta: 'scifi_led_magenta',
  arch_neon_amber: 'scifi_led_amber',
};

/** Maps any structure/civil tile identifier onto a canonical world/arch atlas tile name. */
export const STRUCTURE_TO_ATLAS_TILE: Readonly<Record<string, string>> = {
  stone_brick: 'arch_stone_brick',
  stone_bricks: 'arch_stone_brick',
  chiseled_stone_bricks: 'arch_chiseled_stone',
  mossy_stone_bricks: 'arch_moss_brick',
  mossy_cobblestone: 'arch_moss_brick',
  cobblestone: 'arch_cobblestone',
  deepslate_bricks: 'arch_deepslate_brick',
  deepslate_tiles: 'arch_deepslate_tile',
  plaster_white: 'arch_plaster_clean',
  white_concrete: 'arch_concrete_panel',
  light_gray_concrete: 'arch_concrete_panel',
  smooth_quartz: 'arch_plaster_clean',
  plaster_cream: 'arch_plaster_warm',
  spruce_log_side: 'arch_timber_frame',
  spruce_log_top: 'arch_timber_frame',
  oak_log_side: 'arch_oak_log',
  oak_log_top: 'arch_oak_log',
  birch_log_side: 'arch_birch_log',
  palm_log_side: 'arch_palm_log',
  dark_oak_log_side: 'arch_dark_oak_log',
  dark_oak_log_top: 'arch_dark_oak_log',
  pine_bark_side: 'arch_pine_bark',
  willow_bark_side: 'arch_willow_bark',
  cherry_bark_side: 'arch_cherry_bark',
  deadwood_bark_side: 'arch_deadwood_bark',
  timber_trim: 'arch_timber_trim',
  spruce_timber: 'arch_timber_frame',
  oak_planks: 'arch_oak_planks',
  birch_planks: 'arch_oak_planks',
  spruce_planks: 'arch_spruce_planks',
  dark_oak_planks: 'arch_dark_oak_planks',
  slate_shingles: 'arch_roof_slate',
  red_terracotta: 'arch_roof_clay',
  terracotta: 'arch_terracotta',
  hay_side: 'arch_roof_thatch',
  bricks: 'arch_chimney_brick',
  urban_brick: 'arch_brick_urban',
  red_nether_bricks: 'arch_chimney_brick',
  polished_andesite: 'arch_flagstone',
  stone: 'arch_flagstone',
  smooth_stone: 'arch_flagstone',
  gray_concrete: 'arch_concrete_raw',
  black_concrete: 'arch_concrete_raw',
  cyan_concrete: 'arch_flagstone',
  anodized_mullion: 'arch_anodized_metal',
  anodized_metal: 'arch_anodized_metal',
  brushed_metal: 'arch_anodized_metal',
  corrugated_steel: 'arch_corrugated_steel',
  scifi_led_cyan: 'arch_neon_cyan',
  scifi_led_magenta: 'arch_neon_magenta',
  scifi_led_amber: 'arch_neon_amber',
  oak_door: 'arch_door_oak',
  oak_trapdoor: 'arch_door_oak',
  spruce_door: 'arch_shutter_wood',
  spruce_trapdoor: 'arch_shutter_wood',
  window_glow: 'arch_window_glow',
  glass: 'arch_glass',
  stained_glass: 'arch_glass',
  lantern: 'arch_lantern',
  soul_lantern: 'arch_soul_lantern',
  glowstone: 'arch_roof_clay',
  torch: 'arch_timber_trim',
  iron_bars: 'arch_iron_bars',
  iron_door: 'arch_iron_bars',
  iron_block: 'arch_iron',
  iron_flue: 'arch_iron',
  anvil: 'arch_iron',
  gold_block: 'arch_roof_clay',
  copper_block: 'arch_roof_clay',
  exposed_copper: 'arch_moss_brick',
  weathered_copper: 'arch_moss_brick',
  oxidized_copper: 'arch_moss_brick',
  cobble_road: 'cobble_road',
  bridge_arch: 'bridge_arch',
  bridge_timber: 'bridge_timber',
  concrete_slab: 'concrete_slab',
  alpine_cliff: 'alpine_cliff',
  dirt_path: 'dirt_path',
  dirt: 'dirt',
  gravel: 'riverbed_pebble',
  sand: 'beach_sand',
  grass_top: 'grass_top',
  grass_side: 'grass_side',
  leaves: 'prop_leaf_broad',
  // Species cutout leaf tiles (`leaf_<species>`) stay foliage when stamped into world chunks.
  ...Object.fromEntries(
    LEAF_SPECIES_IDS.map((species) => [leafStructureTileId(species), 'prop_leaf_broad']),
  ),
};

export interface ArchEmissiveSpec {
  readonly rgb: readonly [number, number, number];
  readonly intensity: number;
}

/** Emissive channel contract for self-lit architectural atlas roles (neon signage). */
export const ARCH_ROLE_EMISSIVE: Readonly<Partial<Record<ArchSurfaceRole, ArchEmissiveSpec>>> = {
  arch_neon_cyan: { rgb: [0.3, 0.91, 1.0], intensity: 2.2 },
  arch_neon_magenta: { rgb: [1.0, 0.3, 0.84], intensity: 2.2 },
  arch_neon_amber: { rgb: [1.0, 0.67, 0.22], intensity: 2.0 },
};

export const archReliefDepthM = (role: ArchSurfaceRole): number =>
  STRUCTURE_TILE_SPECS[ARCH_ROLE_SPEC[role]]!.reliefDepthM;

interface ArchTileSurface {
  readonly size: number;
  readonly rgba: Uint8Array;
  /** Texel displacement in metres. */
  readonly height: Float32Array;
  readonly reliefDepthM: number;
  readonly ao: ReadonlyFloat32Array;
  readonly roughness: Float32Array;
  readonly metallic: number;
  readonly emissive?: ArchEmissiveSpec;
  readonly regions: readonly string[];
  readonly authored: { readonly height: boolean; readonly roughness: boolean };
}

/** Synthesizes a periodic 6-face architectural PBR surface for the unified terrain array. */
export const synthesizeArchTileSurface = (
  role: ArchSurfaceRole,
  size: BlockTilePx = DEFAULT_ASHFOX_SETTINGS.blocks.tilePx,
): ArchTileSurface => {
  const specId = ARCH_ROLE_SPEC[role];
  const raw = cachedProceduralStructureTile(specId, size, 1);
  const rgba = ownedCopy(raw.rgba);
  const height = ownedCopy(raw.height);
  const roughness = ownedCopy(raw.roughness);
  const count = size * size;
  for (let i = 0; i < count; i += 1) {
    if (raw.alphaMask[i] === 0 && role === 'arch_iron_bars') {
      rgba[i * 4] = 36;
      rgba[i * 4 + 1] = 40;
      rgba[i * 4 + 2] = 46;
      height[i] = 0.2 * raw.reliefDepthM;
      roughness[i] = 0.62;
    }
    rgba[i * 4 + 3] = role === 'arch_glass' ? raw.rgba[i * 4 + 3]! : 255;
  }
  const spec = STRUCTURE_TILE_SPECS[specId]!;
  const emissive = ARCH_ROLE_EMISSIVE[role];
  return {
    size,
    rgba,
    height,
    reliefDepthM: raw.reliefDepthM,
    ao: raw.ao,
    roughness,
    metallic: spec.metallic,
    ...(emissive ? { emissive } : {}),
    regions: new Array<string>(count).fill(role),
    authored: { height: true, roughness: true },
  };
};
