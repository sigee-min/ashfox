import {
  TREE_SPECIES_IDS,
  type TreeSpeciesId,
  type WorldBiomeId,
} from '../../project/world/contract';
import type { LeafBlockSpecies } from '../../textures/procedural/leafBlockAtlas';

/**
 * Canonical `TreeSpeciesMeta` SSOT: the one registry of block-structure tree species families,
 * their real-world scale targets (metres, `1 block = 1 m`), clearance invariants, bark/leaf
 * roles and biome defaults. Species `.ashfox` catalogs (`trees/<species>`) and world stamping
 * read these bounds instead of re-declaring them.
 */

export { TREE_SPECIES_IDS, type TreeSpeciesId };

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
  /** Own `export design` variant names of the species structure, in declaration order. */
  readonly variants: readonly string[];
  /** Overall height bounds: top voxel above the authored ground plane `y = 0`. */
  readonly minHeightM: number;
  readonly maxHeightM: number;
  /** Crown spread bounds: widest horizontal extent of the tree above its root flare. */
  readonly minSpreadM: number;
  readonly maxSpreadM: number;
  /** Trunk girth bounds: bark cross-section (m², 1 block = 1 m²) standing through breast height. */
  readonly minTrunkSectionM2: number;
  readonly maxTrunkSectionM2: number;
  /** Lowest permitted canopy underside above ground (pedestrian / vehicle clearance). */
  readonly minClearanceM: number;
  /** Default `leaf_base.png` species tile; `null` only for leafless deadwood snags. */
  readonly defaultLeafSpecies: LeafBlockSpecies | null;
  readonly barkLayer: TreeBarkLayer;
  readonly barkBlock: TreeBarkBlock;
  /** Relative scatter weight per biome in `0..1`; absent biomes never host the species. */
  readonly biomeWeights: Readonly<Partial<Record<WorldBiomeId, number>>>;
  /**
   * Village/settlement asset ids that stand for this species, each pinned to one of its
   * `variants` or `null` for the seeded per-placement variant pick.
   */
  readonly assetAliases: Readonly<Record<string, string | null>>;
}

type SpeciesRow = Omit<TreeSpeciesMeta, 'speciesId' | 'structureRef'>;

const ROWS = {
  english_oak: {
    variants: ['mature', 'spreading', 'gnarled', 'tall', 'grand_oak'],
    minHeightM: 14,
    maxHeightM: 22,
    minSpreadM: 11,
    maxSpreadM: 17,
    minTrunkSectionM2: 4,
    maxTrunkSectionM2: 13,
    minClearanceM: 2.5,
    defaultLeafSpecies: 'oak',
    barkLayer: 'arch_oak_log',
    barkBlock: 'minecraft:oak_log',
    biomeWeights: { temperate_forest: 1, temperate_grass: 0.6 },
    assetAliases: { oak_tree: null, grand_oak_tree: 'grand_oak' },
  },
  norway_spruce: {
    variants: ['tall_spire', 'broad_alpine', 'windswept', 'snow_laden'],
    minHeightM: 16,
    maxHeightM: 26,
    minSpreadM: 7,
    maxSpreadM: 11,
    minTrunkSectionM2: 4,
    maxTrunkSectionM2: 13,
    minClearanceM: 0.5,
    defaultLeafSpecies: 'conifer',
    barkLayer: 'arch_timber_frame',
    barkBlock: 'minecraft:spruce_log',
    biomeWeights: { temperate_forest: 0.6, alpine_rock: 0.8, tundra: 0.3, snow_peak: 0.2 },
    assetAliases: {},
  },
  scots_pine: {
    variants: ['flat_crown', 'mountain_tall', 'wind_crooked', 'twin_fork'],
    minHeightM: 15,
    maxHeightM: 23,
    minSpreadM: 8,
    maxSpreadM: 13,
    minTrunkSectionM2: 4,
    maxTrunkSectionM2: 13,
    minClearanceM: 6,
    defaultLeafSpecies: 'conifer',
    barkLayer: 'arch_pine_bark',
    barkBlock: 'minecraft:pine_log',
    biomeWeights: { temperate_forest: 0.5, alpine_rock: 0.5, tundra: 0.2 },
    assetAliases: { pine_tree: null },
  },
  silver_birch: {
    variants: ['slender', 'twin_stem', 'leaning', 'grove_tall'],
    minHeightM: 11,
    maxHeightM: 16,
    minSpreadM: 5,
    maxSpreadM: 8,
    minTrunkSectionM2: 1,
    maxTrunkSectionM2: 2,
    minClearanceM: 3,
    defaultLeafSpecies: 'birch',
    barkLayer: 'arch_birch_log',
    barkBlock: 'minecraft:birch_log',
    biomeWeights: { temperate_forest: 0.7, temperate_grass: 0.5, tundra: 0.3 },
    assetAliases: { birch_tree: null },
  },
  weeping_willow: {
    variants: ['weeping_wide', 'river_arch', 'gnarled_bank'],
    minHeightM: 11,
    maxHeightM: 14,
    minSpreadM: 11,
    maxSpreadM: 15,
    minTrunkSectionM2: 4,
    maxTrunkSectionM2: 13,
    minClearanceM: 1.5,
    defaultLeafSpecies: 'willow',
    barkLayer: 'arch_willow_bark',
    barkBlock: 'minecraft:willow_log',
    biomeWeights: { riverbed: 1, temperate_grass: 0.4 },
    assetAliases: {},
  },
  alpine_snag: {
    variants: ['larch_gold', 'lightning_snag', 'leaning_deadwood'],
    minHeightM: 9,
    maxHeightM: 16,
    minSpreadM: 5,
    maxSpreadM: 9,
    minTrunkSectionM2: 1,
    maxTrunkSectionM2: 9,
    minClearanceM: 0,
    defaultLeafSpecies: null,
    barkLayer: 'arch_deadwood_bark',
    barkBlock: 'minecraft:deadwood_log',
    biomeWeights: { alpine_rock: 0.6, snow_peak: 0.4, tundra: 0.3 },
    assetAliases: {},
  },
  orchard_tree: {
    variants: ['apple_full', 'pear_pyramidal', 'plum_compact'],
    minHeightM: 6,
    maxHeightM: 8,
    minSpreadM: 5,
    maxSpreadM: 7,
    minTrunkSectionM2: 1,
    maxTrunkSectionM2: 4,
    minClearanceM: 2,
    defaultLeafSpecies: 'oak',
    barkLayer: 'arch_oak_log',
    barkBlock: 'minecraft:oak_log',
    biomeWeights: { temperate_grass: 0.8 },
    assetAliases: { apple_tree: 'apple_full', pear_tree: 'pear_pyramidal' },
  },
  blossom_maple: {
    variants: ['sakura_wide', 'sakura_graceful', 'maple_autumn', 'maple_park'],
    minHeightM: 8,
    maxHeightM: 12,
    minSpreadM: 7,
    maxSpreadM: 11,
    minTrunkSectionM2: 1,
    maxTrunkSectionM2: 4,
    minClearanceM: 2,
    defaultLeafSpecies: 'sakura',
    barkLayer: 'arch_cherry_bark',
    barkBlock: 'minecraft:cherry_log',
    biomeWeights: { temperate_grass: 0.5, temperate_forest: 0.3 },
    assetAliases: {},
  },
  savanna_cypress: {
    variants: ['umbrella_acacia', 'savanna_twin', 'columnar_cypress', 'harbor_palm'],
    minHeightM: 10,
    maxHeightM: 17,
    minSpreadM: 3,
    maxSpreadM: 15,
    minTrunkSectionM2: 1,
    maxTrunkSectionM2: 4,
    minClearanceM: 1.5,
    defaultLeafSpecies: 'acacia',
    barkLayer: 'arch_dark_oak_log',
    barkBlock: 'minecraft:dark_oak_log',
    biomeWeights: { savanna: 1, desert_sand: 0.2 },
    assetAliases: {},
  },
  urban_street_tree: {
    variants: ['plane_boulevard', 'linden_plaza', 'ginkgo_gold', 'urban_oak_pruned'],
    minHeightM: 8,
    maxHeightM: 13,
    minSpreadM: 5,
    maxSpreadM: 8,
    minTrunkSectionM2: 1,
    maxTrunkSectionM2: 1,
    minClearanceM: 3.5,
    defaultLeafSpecies: 'linden_urban',
    barkLayer: 'arch_oak_log',
    barkBlock: 'minecraft:oak_log',
    biomeWeights: { temperate_grass: 0.3 },
    assetAliases: { grand_linden_tree: 'linden_plaza' },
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

/** Scatter/POI asset id that draws the world's imported species from a biome palette. */
export const TREE_PALETTE_ASSET = 'wild_tree';

/** A tree asset resolved to its catalog species and an optional pinned design variant. */
interface TreeAssetRef {
  readonly speciesId: TreeSpeciesId;
  readonly design: string | null;
}

const TREE_ASSET_REFS: ReadonlyMap<string, TreeAssetRef> = new Map(
  TREE_SPECIES_IDS.flatMap((speciesId) => [
    [speciesId, { speciesId, design: null }] as const,
    ...Object.entries(TREE_SPECIES_META[speciesId].assetAliases).map(
      ([alias, design]) => [alias, { speciesId, design }] as const,
    ),
  ]),
);

const bareAssetId = (asset: string): string => asset.slice(asset.lastIndexOf('/') + 1);

/** Resolves a species id or `assetAliases` id (any `pkg/` prefix) to its species; else `null`. */
export const resolveTreeAsset = (asset: string): TreeAssetRef | null =>
  TREE_ASSET_REFS.get(bareAssetId(asset)) ?? null;

/** How world tree stamping reads one asset id (any `pkg/` prefix stripped). */
type TreeAssetClass =
  | { readonly kind: 'species'; readonly ref: TreeAssetRef }
  | { readonly kind: 'palette' }
  | { readonly kind: 'unknown_tree'; readonly id: string }
  | { readonly kind: 'none' };

/**
 * The one tree asset classifier: a catalog species id or alias, the `wild_tree` biome palette,
 * any other `*_tree` id (never stampable), or a non-tree asset.
 */
export const classifyTreeAsset = (asset: string): TreeAssetClass => {
  const id = bareAssetId(asset);
  const ref = TREE_ASSET_REFS.get(id);
  if (ref) return { kind: 'species', ref };
  if (id === TREE_PALETTE_ASSET) return { kind: 'palette' };
  return id.endsWith('_tree') ? { kind: 'unknown_tree', id } : { kind: 'none' };
};

/** True for every asset world tree stamping owns: species ids, aliases and the biome palette. */
export const isTreeAsset = (asset: string): boolean => {
  const { kind } = classifyTreeAsset(asset);
  return kind === 'species' || kind === 'palette';
};

/**
 * Deterministic biome palette pick: draws one of `available` species weighted by its
 * `biomeWeights[biome]` using the caller's uniform `u` in `[0, 1)`. Returns `null` when no
 * available species grows in `biome` (an empty palette places no tree).
 */
export const pickTreePaletteSpecies = (
  biome: WorldBiomeId,
  available: readonly TreeSpeciesId[],
  u: number,
): TreeSpeciesId | null => {
  const weighted = available
    .map((id) => [id, TREE_SPECIES_META[id].biomeWeights[biome] ?? 0] as const)
    .filter(([, w]) => w > 0);
  const total = weighted.reduce((sum, [, w]) => sum + w, 0);
  if (total <= 0) return null;
  let acc = Math.min(Math.max(u, 0), 1 - Number.EPSILON) * total;
  for (const [id, w] of weighted) {
    if (acc < w) return id;
    acc -= w;
  }
  return weighted[weighted.length - 1]![0];
};

const PALETTE_CROWN_RADIUS_M =
  Math.max(...TREE_SPECIES_IDS.map((id) => TREE_SPECIES_META[id].maxSpreadM)) / 2;

/** Crown clearance radius of a tree asset (half its widest catalog spread), else `null`. */
export const treeCrownRadiusM = (asset: string): number | null => {
  const ref = resolveTreeAsset(asset);
  if (ref) return TREE_SPECIES_META[ref.speciesId].maxSpreadM / 2;
  return classifyTreeAsset(asset).kind === 'palette' ? PALETTE_CROWN_RADIUS_M : null;
};
