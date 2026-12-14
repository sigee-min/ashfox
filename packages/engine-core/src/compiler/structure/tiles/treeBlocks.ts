/** One opaque species bark log state: block name, end-grain (top/bottom) tile and bark side tile. */
export interface TreeBarkBlock {
  readonly name: string;
  readonly top: string;
  readonly side: string;
  /** Java Edition registry block id written to default structure NBT (vanilla fallback). */
  readonly java: string;
}

const bark = (name: string, top: string, side: string, java = `minecraft:${name}`): TreeBarkBlock =>
  Object.freeze({ name: `minecraft:${name}`, top, side, java });

/** Species bark logs authored as tree trunks/limbs (axis-aware pillars, opaque layer). */
export const TREE_BARK_BLOCKS: readonly TreeBarkBlock[] = Object.freeze([
  bark('oak_log', 'oak_log_top', 'oak_log_side'),
  bark('spruce_log', 'spruce_log_top', 'spruce_log_side'),
  bark('dark_oak_log', 'dark_oak_log_top', 'dark_oak_log_side'),
  bark('birch_log', 'oak_log_top', 'birch_log_side'),
  bark('palm_log', 'oak_log_top', 'palm_log_side', 'minecraft:jungle_log'),
  bark('pine_log', 'spruce_log_top', 'pine_bark_side', 'minecraft:spruce_log'),
  bark('willow_log', 'oak_log_top', 'willow_bark_side', 'minecraft:mangrove_log'),
  bark('cherry_log', 'oak_log_top', 'cherry_bark_side'),
  bark('deadwood_log', 'deadwood_bark_side', 'deadwood_bark_side', 'minecraft:stripped_oak_log'),
]);

/** One binary-alpha cutout leaf state bound to a foliage surface tile. */
export interface TreeLeafBlock {
  readonly name: string;
  readonly species: LeafBlockSpecies;
  readonly tile: LeafStructureTileId;
  /** Java Edition registry block id written to default structure NBT (vanilla fallback). */
  readonly java: string;
}

/** Closest vanilla Java Edition leaves for each Ashfox leaf species. */
const LEAF_JAVA = {
  oak: 'oak_leaves',
  birch: 'birch_leaves',
  conifer: 'spruce_leaves',
  palm: 'jungle_leaves',
  shrub: 'azalea_leaves',
  berry: 'flowering_azalea_leaves',
  willow: 'mangrove_leaves',
  sakura: 'cherry_leaves',
  maple_autumn: 'dark_oak_leaves',
  spruce_snow: 'spruce_leaves',
  larch_gold: 'spruce_leaves',
  linden_urban: 'oak_leaves',
  cypress: 'spruce_leaves',
  acacia: 'acacia_leaves',
  moss_vine: 'azalea_leaves',
  ginkgo_gold: 'birch_leaves',
};

export type LeafBlockSpecies = keyof typeof LEAF_JAVA;
export const LEAF_SPECIES_IDS = Object.freeze(Object.keys(LEAF_JAVA) as LeafBlockSpecies[]);
export type LeafStructureTileId = `leaf_${LeafBlockSpecies}`;

export const leafStructureTileId = (species: LeafBlockSpecies): LeafStructureTileId =>
  `leaf_${species}`;

const leafBlock = (name: string, species: LeafBlockSpecies): TreeLeafBlock =>
  Object.freeze({
    name,
    species,
    tile: leafStructureTileId(species),
    java: `minecraft:${LEAF_JAVA[species]}`,
  });

/** `minecraft:<species>_leaves` for every `LeafBlockSpecies`, plus vanilla `spruce_leaves`. */
export const TREE_LEAF_BLOCKS: readonly TreeLeafBlock[] = Object.freeze([
  ...LEAF_SPECIES_IDS.map((species) => leafBlock(`minecraft:${species}_leaves`, species)),
  leafBlock('minecraft:spruce_leaves', 'conifer'),
]);

const BARK_NAMES: ReadonlySet<string> = new Set(TREE_BARK_BLOCKS.map((b) => b.name));
const LEAF_NAMES: ReadonlySet<string> = new Set(TREE_LEAF_BLOCKS.map((b) => b.name));
const JAVA_NAMES: ReadonlyMap<string, string> = new Map(
  [...TREE_BARK_BLOCKS, ...TREE_LEAF_BLOCKS].map((b) => [b.name, b.java]),
);
const LEAF_TILES: ReadonlySet<string> = new Set(['leaves', ...TREE_LEAF_BLOCKS.map((b) => b.tile)]);

/** True when a bare block name is a registered species bark log. */
export const isTreeBarkBlockName = (name: string): boolean => BARK_NAMES.has(name);

/** True when a bare block name is a registered species cutout leaf block. */
export const isTreeLeafBlockName = (name: string): boolean => LEAF_NAMES.has(name);

/** True for every foliage tile (legacy generic `leaves` and the `leaf_<species>` cutout tiles). */
export const isFoliageTile = (tile: string): boolean => LEAF_TILES.has(tile);

/** Maps an Ashfox-only species block name onto a valid Java Edition registry id (else identity). */
export const javaTreeBlockName = (name: string): string => JAVA_NAMES.get(name) ?? name;
