import type { WorldBiomeId } from '../../project/world/contract';
import type { LeafBlockSpecies } from '../../textures/procedural/leafBlockAtlas';

/**
 * Canonical `TreeSpeciesMeta` SSOT: the one registry of block-structure tree species families,
 * their real-world scale targets (metres, `1 block = 1 m`), clearance invariants, bark/leaf
 * roles and biome defaults. Species `.ashfox` catalogs (`trees/<species>`) and world stamping
 * read these bounds instead of re-declaring them.
 */

export const TREE_SPECIES_IDS = [
  'english_oak',
  'norway_spruce',
  'scots_pine',
  'silver_birch',
  'weeping_willow',
  'alpine_snag',
  'orchard_tree',
  'blossom_maple',
  'savanna_cypress',
  'urban_street_tree',
] as const;
export type TreeSpeciesId = (typeof TREE_SPECIES_IDS)[number];

/** Unified terrain array bark layer (`terrain_base.png` arch role) a species trunk samples. */
type TreeBarkLayer =
  | 'arch_oak_log'
  | 'arch_birch_log'
  | 'arch_palm_log'
  | 'arch_timber_frame'
  | 'arch_dark_oak_log'
  | 'arch_pine_bark'
  | 'arch_willow_bark'
  | 'arch_cherry_bark'
  | 'arch_deadwood_bark';

/** Structure catalog bark log block a species trunk is authored with. */
type TreeBarkBlock =
  | 'minecraft:oak_log'
  | 'minecraft:spruce_log'
  | 'minecraft:dark_oak_log'
  | 'minecraft:birch_log'
  | 'minecraft:pine_log'
  | 'minecraft:willow_log'
  | 'minecraft:cherry_log'
  | 'minecraft:deadwood_log';

export interface TreeSpeciesMeta {
  readonly speciesId: TreeSpeciesId;
  readonly structureRef: `trees/${TreeSpeciesId}`;
  /** Own `export design` variant names of the species structure, smallest first. */
  readonly variants: readonly string[];
  readonly minHeightM: number;
  readonly maxHeightM: number;
  readonly crownRadiusM: number;
  readonly trunkRadiusM: number;
  /** Lowest permitted canopy underside above ground (pedestrian / vehicle clearance). */
  readonly minClearanceM: number;
  /** Default `leaf_base.png` species tile; `null` only for leafless deadwood snags. */
  readonly defaultLeafSpecies: LeafBlockSpecies | null;
  readonly barkLayer: TreeBarkLayer;
  readonly barkBlock: TreeBarkBlock;
  /** Relative scatter weight per biome in `0..1`; absent biomes never host the species. */
  readonly biomeWeights: Readonly<Partial<Record<WorldBiomeId, number>>>;
}

type SpeciesRow = Omit<TreeSpeciesMeta, 'speciesId' | 'structureRef'>;

const ROWS = {
  english_oak: {
    variants: ['young', 'mature', 'ancient'],
    minHeightM: 15,
    maxHeightM: 30,
    crownRadiusM: 10,
    trunkRadiusM: 0.8,
    minClearanceM: 2.5,
    defaultLeafSpecies: 'oak',
    barkLayer: 'arch_oak_log',
    barkBlock: 'minecraft:oak_log',
    biomeWeights: { temperate_forest: 1, temperate_grass: 0.6 },
  },
  norway_spruce: {
    variants: ['young', 'mature', 'snowy'],
    minHeightM: 25,
    maxHeightM: 45,
    crownRadiusM: 3.5,
    trunkRadiusM: 0.6,
    minClearanceM: 0.5,
    defaultLeafSpecies: 'conifer',
    barkLayer: 'arch_timber_frame',
    barkBlock: 'minecraft:spruce_log',
    biomeWeights: { temperate_forest: 0.6, alpine_rock: 0.8, tundra: 0.3, snow_peak: 0.2 },
  },
  scots_pine: {
    variants: ['young', 'mature'],
    minHeightM: 15,
    maxHeightM: 35,
    crownRadiusM: 4,
    trunkRadiusM: 0.5,
    minClearanceM: 6,
    defaultLeafSpecies: 'conifer',
    barkLayer: 'arch_pine_bark',
    barkBlock: 'minecraft:pine_log',
    biomeWeights: { temperate_forest: 0.5, alpine_rock: 0.5, tundra: 0.2 },
  },
  silver_birch: {
    variants: ['young', 'mature', 'autumn'],
    minHeightM: 15,
    maxHeightM: 25,
    crownRadiusM: 3.5,
    trunkRadiusM: 0.3,
    minClearanceM: 3,
    defaultLeafSpecies: 'birch',
    barkLayer: 'arch_birch_log',
    barkBlock: 'minecraft:birch_log',
    biomeWeights: { temperate_forest: 0.7, temperate_grass: 0.5, tundra: 0.3 },
  },
  weeping_willow: {
    variants: ['young', 'mature'],
    minHeightM: 10,
    maxHeightM: 25,
    crownRadiusM: 7,
    trunkRadiusM: 0.6,
    minClearanceM: 1.5,
    defaultLeafSpecies: 'willow',
    barkLayer: 'arch_willow_bark',
    barkBlock: 'minecraft:willow_log',
    biomeWeights: { riverbed: 1, temperate_grass: 0.4 },
  },
  alpine_snag: {
    variants: ['standing', 'broken'],
    minHeightM: 4,
    maxHeightM: 15,
    crownRadiusM: 1.5,
    trunkRadiusM: 0.35,
    minClearanceM: 0,
    defaultLeafSpecies: null,
    barkLayer: 'arch_deadwood_bark',
    barkBlock: 'minecraft:deadwood_log',
    biomeWeights: { alpine_rock: 0.6, snow_peak: 0.4, tundra: 0.3 },
  },
  orchard_tree: {
    variants: ['young', 'fruiting'],
    minHeightM: 3,
    maxHeightM: 8,
    crownRadiusM: 3,
    trunkRadiusM: 0.2,
    minClearanceM: 1.2,
    defaultLeafSpecies: 'berry',
    barkLayer: 'arch_dark_oak_log',
    barkBlock: 'minecraft:dark_oak_log',
    biomeWeights: { temperate_grass: 0.8 },
  },
  blossom_maple: {
    variants: ['spring', 'autumn'],
    minHeightM: 5,
    maxHeightM: 12,
    crownRadiusM: 4.5,
    trunkRadiusM: 0.3,
    minClearanceM: 2,
    defaultLeafSpecies: 'sakura',
    barkLayer: 'arch_cherry_bark',
    barkBlock: 'minecraft:cherry_log',
    biomeWeights: { temperate_grass: 0.5, temperate_forest: 0.3 },
  },
  savanna_cypress: {
    variants: ['young', 'mature'],
    minHeightM: 5,
    maxHeightM: 12,
    crownRadiusM: 6,
    trunkRadiusM: 0.35,
    minClearanceM: 3,
    defaultLeafSpecies: 'acacia',
    barkLayer: 'arch_dark_oak_log',
    barkBlock: 'minecraft:dark_oak_log',
    biomeWeights: { savanna: 1, desert_sand: 0.2 },
  },
  urban_street_tree: {
    variants: ['young', 'mature'],
    minHeightM: 8,
    maxHeightM: 20,
    crownRadiusM: 4,
    trunkRadiusM: 0.3,
    minClearanceM: 3.5,
    defaultLeafSpecies: 'linden_urban',
    barkLayer: 'arch_oak_log',
    barkBlock: 'minecraft:oak_log',
    biomeWeights: { temperate_grass: 0.3 },
  },
} as const satisfies Readonly<Record<TreeSpeciesId, SpeciesRow>>;

const sealSpecies = (speciesId: TreeSpeciesId): TreeSpeciesMeta =>
  Object.freeze({ speciesId, structureRef: `trees/${speciesId}` as const, ...ROWS[speciesId] });

/** Sealed registry of every tree species family, in `TREE_SPECIES_IDS` order. */
export const TREE_SPECIES_META: Readonly<Record<TreeSpeciesId, TreeSpeciesMeta>> = Object.freeze(
  Object.fromEntries(TREE_SPECIES_IDS.map((id) => [id, sealSpecies(id)])) as Record<
    TreeSpeciesId,
    TreeSpeciesMeta
  >,
);
