import type { Vec3 } from '../../../model/identity';
import { DEFAULT_ASHFOX_SETTINGS } from '../../../settings';
import { SRGB_BYTE_TO_LINEAR, linearChannelToSrgb } from '../../../textures/colorSpace';
import {
  STRUCTURE_TILE_IDS,
  cachedProceduralStructureTile,
  isSeedInvariantStructureTile,
} from '../../../textures/procedural/structure';
import type { PlayableCollider } from '../contract';
import { TREE_LEAF_BLOCKS } from './treeBlocks';

type StructureMaterialClass =
  | 'metal'
  | 'brushed_metal'
  | 'anodized_metal'
  | 'corrugated_steel'
  | 'architectural_concrete'
  | 'emissive_glass'
  | 'glass'
  | 'polished_stone'
  | 'wood'
  | 'plaster'
  | 'stone';

export type SurfaceMaterial = PlayableCollider['material'];

type NormalPatternKind = 'brick' | 'plank' | 'tile' | 'seam' | 'none';

/** Closed per-tile semantics: PBR class, normal pattern and physical surface material. */
interface TileSemantics {
  readonly pbr: StructureMaterialClass;
  readonly normal: NormalPatternKind;
  readonly material: SurfaceMaterial;
}

type Row = readonly [StructureMaterialClass, NormalPatternKind, SurfaceMaterial];

const LEAF_SEMANTICS: Row = ['stone', 'none', 'foliage'];

const ROWS: Readonly<Record<string, Row>> = {
  stone: ['stone', 'none', 'stone'],
  smooth_stone: ['polished_stone', 'none', 'stone'],
  cobblestone: ['stone', 'brick', 'stone'],
  mossy_cobblestone: ['stone', 'brick', 'stone'],
  stone_bricks: ['stone', 'brick', 'stone'],
  mossy_stone_bricks: ['stone', 'brick', 'stone'],
  chiseled_stone_bricks: ['polished_stone', 'brick', 'stone'],
  deepslate_bricks: ['stone', 'brick', 'stone'],
  deepslate_tiles: ['polished_stone', 'tile', 'stone'],
  slate_shingles: ['polished_stone', 'tile', 'stone'],
  polished_andesite: ['polished_stone', 'tile', 'stone'],
  weathered_stone: ['stone', 'brick', 'stone'],
  tuff: ['stone', 'none', 'stone'],
  bricks: ['stone', 'brick', 'stone'],
  urban_brick: ['stone', 'brick', 'stone'],
  red_nether_bricks: ['stone', 'brick', 'stone'],
  purpur: ['stone', 'brick', 'stone'],
  terracotta: ['plaster', 'none', 'stone'],
  red_terracotta: ['plaster', 'none', 'stone'],
  plaster_white: ['plaster', 'none', 'stone'],
  plaster_cream: ['plaster', 'none', 'stone'],
  sand: ['stone', 'none', 'stone'],
  gravel: ['stone', 'none', 'stone'],
  light_gray_concrete: ['architectural_concrete', 'none', 'stone'],
  gray_concrete: ['architectural_concrete', 'none', 'stone'],
  black_concrete: ['architectural_concrete', 'none', 'stone'],
  white_concrete: ['architectural_concrete', 'none', 'stone'],
  cyan_concrete: ['architectural_concrete', 'none', 'stone'],
  concrete_coping: ['architectural_concrete', 'none', 'stone'],
  smooth_quartz: ['architectural_concrete', 'none', 'stone'],
  oak_planks: ['wood', 'plank', 'wood'],
  spruce_planks: ['wood', 'plank', 'wood'],
  dark_oak_planks: ['wood', 'plank', 'wood'],
  birch_planks: ['wood', 'plank', 'wood'],
  cherry_planks: ['wood', 'plank', 'wood'],
  oak_log_side: ['wood', 'plank', 'wood'],
  birch_log_side: ['wood', 'plank', 'wood'],
  palm_log_side: ['wood', 'plank', 'wood'],
  spruce_log_side: ['wood', 'plank', 'wood'],
  dark_oak_log_side: ['wood', 'plank', 'wood'],
  pine_bark_side: ['wood', 'plank', 'wood'],
  willow_bark_side: ['wood', 'plank', 'wood'],
  cherry_bark_side: ['wood', 'plank', 'wood'],
  deadwood_bark_side: ['wood', 'plank', 'wood'],
  oak_log_top: ['wood', 'plank', 'wood'],
  spruce_log_top: ['wood', 'plank', 'wood'],
  dark_oak_log_top: ['wood', 'plank', 'wood'],
  timber_trim: ['wood', 'plank', 'wood'],
  bookshelf: ['wood', 'plank', 'wood'],
  crafting_side: ['wood', 'none', 'wood'],
  crafting_top: ['wood', 'none', 'wood'],
  barrel_side: ['wood', 'none', 'wood'],
  ladder: ['wood', 'none', 'wood'],
  chest: ['wood', 'seam', 'wood'],
  oak_door: ['wood', 'seam', 'wood'],
  spruce_door: ['wood', 'seam', 'wood'],
  oak_trapdoor: ['wood', 'seam', 'wood'],
  spruce_trapdoor: ['wood', 'seam', 'wood'],
  bed_red: ['stone', 'none', 'wood'],
  bed_blue: ['stone', 'none', 'wood'],
  carpet_red: ['stone', 'none', 'stone'],
  carpet_blue: ['stone', 'none', 'stone'],
  carpet_moss: ['stone', 'none', 'stone'],
  flower_pot: ['stone', 'none', 'stone'],
  flower_box: ['stone', 'none', 'stone'],
  furnace_front: ['stone', 'none', 'stone'],
  furnace_lit: ['stone', 'none', 'stone'],
  hearth_ember: ['stone', 'none', 'stone'],
  campfire: ['stone', 'none', 'stone'],
  torch: ['stone', 'none', 'stone'],
  dirt: ['stone', 'none', 'foliage'],
  grass_top: ['stone', 'none', 'foliage'],
  grass_side: ['stone', 'none', 'foliage'],
  hay_side: ['stone', 'none', 'foliage'],
  leaves: ['stone', 'none', 'foliage'],
  ...Object.fromEntries(TREE_LEAF_BLOCKS.map((b) => [b.tile, LEAF_SEMANTICS])),
  iron_block: ['brushed_metal', 'seam', 'metal'],
  gold_block: ['brushed_metal', 'seam', 'metal'],
  iron_door: ['brushed_metal', 'seam', 'metal'],
  scifi_rib: ['brushed_metal', 'seam', 'metal'],
  brushed_metal: ['brushed_metal', 'none', 'metal'],
  anodized_mullion: ['anodized_metal', 'seam', 'metal'],
  anodized_metal: ['anodized_metal', 'seam', 'metal'],
  iron_bars: ['anodized_metal', 'none', 'metal'],
  copper_block: ['metal', 'seam', 'metal'],
  oxidized_copper: ['metal', 'none', 'metal'],
  exposed_copper: ['corrugated_steel', 'none', 'metal'],
  weathered_copper: ['corrugated_steel', 'none', 'metal'],
  iron_flue: ['corrugated_steel', 'none', 'metal'],
  riveted_iron: ['corrugated_steel', 'none', 'metal'],
  rusted_iron: ['corrugated_steel', 'none', 'metal'],
  corrugated_steel: ['corrugated_steel', 'none', 'metal'],
  glass: ['glass', 'none', 'glass'],
  stained_glass: ['emissive_glass', 'none', 'glass'],
  emissive_glass: ['emissive_glass', 'none', 'glass'],
  window_glow: ['emissive_glass', 'none', 'glass'],
  glowstone: ['emissive_glass', 'none', 'stone'],
  lantern: ['emissive_glass', 'none', 'metal'],
  soul_lantern: ['emissive_glass', 'none', 'metal'],
  scifi_led_cyan: ['emissive_glass', 'none', 'metal'],
  scifi_led_magenta: ['emissive_glass', 'none', 'metal'],
  scifi_led_amber: ['emissive_glass', 'none', 'metal'],
};

const SEMANTICS = new Map<string, TileSemantics>(
  Object.entries(ROWS).map(([id, [pbr, normal, material]]) => [
    id,
    Object.freeze({ pbr, normal, material }),
  ]),
);

/** Every structure tile id with both semantics and a 128px procedural synthesizer. */
export const knownTileIds = (): readonly string[] =>
  [...SEMANTICS.keys()].filter((id) => STRUCTURE_TILE_IDS.has(id));

export const isKnownTile = (tileId: string): boolean =>
  SEMANTICS.has(tileId) && STRUCTURE_TILE_IDS.has(tileId);

/** The single authority for tile semantics; unknown tiles are a compiler invariant violation. */
export const tileSemantics = (tileId: string): TileSemantics => {
  const hit = SEMANTICS.get(tileId);
  if (!hit) throw new Error(`Structure tile "${tileId}" has no semantics entry.`);
  return hit;
};

// Keep room for a full catalog while bounding retention across builds with different seeds.
const ALBEDO_CAPACITY = SEMANTICS.size;
const ALBEDO_CACHE = new Map<string, Vec3 | null>();

/**
 * The one per-tile albedo: the 128px procedural tile averaged over its covered texels in
 * linear RGB the way GPU minification does, returned as sRGB [0..1]. Null when no opaque texel.
 */
export const tileMeanSrgb = (tileId: string, seed: number): Vec3 | null => {
  tileSemantics(tileId);
  const effSeed = isSeedInvariantStructureTile(tileId) ? 0 : seed;
  const key = `${tileId}|${effSeed}`;
  const cached = ALBEDO_CACHE.get(key);
  if (cached !== undefined) {
    ALBEDO_CACHE.delete(key);
    ALBEDO_CACHE.set(key, cached);
    return cached;
  }
  const surf = cachedProceduralStructureTile(
    tileId,
    DEFAULT_ASHFOX_SETTINGS.blocks.tilePx,
    effSeed,
  );
  const bytes = surf.rgba;
  let [lr, lg, lb, w] = [0, 0, 0, 0];
  for (let i = 0; i < surf.size * surf.size * 4; i += 4) {
    if (bytes[i + 3] === 0) continue;
    lr += SRGB_BYTE_TO_LINEAR[bytes[i]!]!;
    lg += SRGB_BYTE_TO_LINEAR[bytes[i + 1]!]!;
    lb += SRGB_BYTE_TO_LINEAR[bytes[i + 2]!]!;
    w += 1;
  }
  const out: Vec3 | null =
    w > 0
      ? [linearChannelToSrgb(lr / w), linearChannelToSrgb(lg / w), linearChannelToSrgb(lb / w)]
      : null;
  if (ALBEDO_CACHE.size === ALBEDO_CAPACITY) {
    ALBEDO_CACHE.delete(ALBEDO_CACHE.keys().next().value!);
  }
  ALBEDO_CACHE.set(key, out);
  return out;
};
