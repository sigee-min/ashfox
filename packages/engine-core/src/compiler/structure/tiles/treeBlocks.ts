import {
  LEAF_SPECIES_IDS,
  type LeafBlockSpecies,
} from '../../../textures/procedural/leafBlockAtlas';
import {
  leafStructureTileId,
  type LeafStructureTileId,
} from '../../../textures/procedural/leafStructureTiles';

/** One opaque species bark log state: block name, end-grain (top/bottom) tile and bark side tile. */
export interface TreeBarkBlock {
  readonly name: string;
  readonly top: string;
  readonly side: string;
}

/** Species bark logs authored as tree trunks/limbs (axis-aware pillars, opaque layer). */
export const TREE_BARK_BLOCKS: readonly TreeBarkBlock[] = Object.freeze([
  { name: 'minecraft:oak_log', top: 'oak_log_top', side: 'oak_log_side' },
  { name: 'minecraft:spruce_log', top: 'spruce_log_top', side: 'spruce_log_side' },
  { name: 'minecraft:dark_oak_log', top: 'dark_oak_log_top', side: 'dark_oak_log_side' },
  { name: 'minecraft:birch_log', top: 'oak_log_top', side: 'birch_log_side' },
  { name: 'minecraft:palm_log', top: 'oak_log_top', side: 'palm_log_side' },
  { name: 'minecraft:pine_log', top: 'spruce_log_top', side: 'pine_bark_side' },
  { name: 'minecraft:willow_log', top: 'oak_log_top', side: 'willow_bark_side' },
  { name: 'minecraft:cherry_log', top: 'oak_log_top', side: 'cherry_bark_side' },
  { name: 'minecraft:deadwood_log', top: 'deadwood_bark_side', side: 'deadwood_bark_side' },
]);

/** One binary-alpha cutout leaf state bound to a `leaf_base.png` species tile. */
export interface TreeLeafBlock {
  readonly name: string;
  readonly species: LeafBlockSpecies;
  readonly tile: LeafStructureTileId;
}

const leafBlock = (name: string, species: LeafBlockSpecies): TreeLeafBlock =>
  Object.freeze({ name, species, tile: leafStructureTileId(species) });

/** `minecraft:<species>_leaves` for every `LeafBlockSpecies`, plus vanilla `spruce_leaves`. */
export const TREE_LEAF_BLOCKS: readonly TreeLeafBlock[] = Object.freeze([
  ...LEAF_SPECIES_IDS.map((species) => leafBlock(`minecraft:${species}_leaves`, species)),
  leafBlock('minecraft:spruce_leaves', 'conifer'),
]);

const BARK_NAMES: ReadonlySet<string> = new Set(TREE_BARK_BLOCKS.map((b) => b.name));
const LEAF_NAMES: ReadonlySet<string> = new Set(TREE_LEAF_BLOCKS.map((b) => b.name));
const LEAF_TILES: ReadonlySet<string> = new Set(['leaves', ...TREE_LEAF_BLOCKS.map((b) => b.tile)]);

/** True when a bare block name is a registered species bark log. */
export const isTreeBarkBlockName = (name: string): boolean => BARK_NAMES.has(name);

/** True when a bare block name is a registered species cutout leaf block. */
export const isTreeLeafBlockName = (name: string): boolean => LEAF_NAMES.has(name);

/** True for every foliage tile (legacy generic `leaves` and the `leaf_<species>` cutout tiles). */
export const isFoliageTile = (tile: string): boolean => LEAF_TILES.has(tile);
