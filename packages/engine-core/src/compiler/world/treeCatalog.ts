import { streetZone, forestTier, isTreeReference } from '../../../../library/sdk/language/world';
import type { TreeSpeciesId, WorldBiomeId } from '../../project/world/contract';
export interface TreeProfiles {
  readonly species: Readonly<Record<string, TreeSpeciesMeta>>;
}
export type { TreeSpeciesId };
export type StreetOrCourtyardSpeciesId = TreeSpeciesId;
/** Scale envelopes in metres; forest retains the existing species-specific bounds. */
export const TREE_SCALE_TIERS = Object.freeze({
  [streetZone]: Object.freeze({
    minHeightM: 6.2,
    maxHeightM: 7.5,
    minSpreadM: 3,
    maxSpreadM: 4,
    minTrunkSectionM2: 1,
    maxTrunkSectionM2: 1,
    minClearanceM: 2.4,
    rootEmbedM: 0,
    pitWidthM: 1.4,
  }),
  courtyard: Object.freeze({
    minHeightM: 5,
    maxHeightM: 8,
    minSpreadM: 0,
    maxSpreadM: 6,
    minTrunkSectionM2: 1,
    maxTrunkSectionM2: 1,
    minClearanceM: 2.2,
    rootEmbedM: 0,
  }),
  [forestTier]: Object.freeze({
    minHeightM: 9,
    maxHeightM: 26,
    minSpreadM: 3,
    maxSpreadM: 17,
    minTrunkSectionM2: 1,
    maxTrunkSectionM2: 13,
    minClearanceM: 0,
    rootEmbedM: 1,
  }),
});

type TreeScaleTier = keyof typeof TREE_SCALE_TIERS;

export interface TreeSpeciesMeta {
  readonly tags: readonly string[];
  readonly tier: TreeScaleTier;
  readonly salt: number;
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
  /** Default foliage surface tile; `null` only for leafless deadwood snags. */
  readonly defaultLeafSpecies: string | null;
  readonly barkLayer: string;
  readonly barkBlock: string;
  /** Relative scatter weight per biome in `0..1`; absent biomes never host the species. */
  readonly yardWeights: readonly {
    readonly min?: number;
    readonly below?: number;
    readonly weight: number;
  }[];
  readonly biomeWeights: Readonly<Partial<Record<WorldBiomeId, number>>>;
}

/** Scatter/POI asset id that draws the world's imported species from a biome palette. */
export const TREE_PALETTE_ASSET = 'wild_tree';

const bareAssetId = (asset: string): string => asset.slice(asset.lastIndexOf('/') + 1);

/** Resolves a catalog species id (any `pkg/` prefix) to its species; else `null`. */
export const resolveTreeAsset = (growth: TreeProfiles, asset: string): TreeSpeciesId | null => {
  const id = bareAssetId(asset);
  return Object.hasOwn(growth.species, id) ? id : null;
};

export const isVillageTree = (growth: TreeProfiles, asset: string): boolean => {
  const id = resolveTreeAsset(growth, asset);
  return id !== null && id === asset && growth.species[id]!.tier !== forestTier;
};

/** How world tree stamping reads one asset id (any `pkg/` prefix stripped). */
type TreeAssetClass =
  | { readonly kind: 'species'; readonly speciesId: TreeSpeciesId }
  | { readonly kind: 'palette' }
  | { readonly kind: 'unknown_tree'; readonly id: string }
  | { readonly kind: 'none' };

/**
 * The one tree asset classifier: a catalog species id, the `wild_tree` biome palette, any
 * other `*_tree` id (never stampable), or a non-tree asset.
 */
export const classifyTreeAsset = (growth: TreeProfiles, asset: string): TreeAssetClass => {
  const speciesId = resolveTreeAsset(growth, asset);
  if (speciesId) return { kind: 'species', speciesId };
  const id = bareAssetId(asset);
  if (id === TREE_PALETTE_ASSET) return { kind: 'palette' };
  return isTreeReference(id) ? { kind: 'unknown_tree', id } : { kind: 'none' };
};

/** True for every asset world tree stamping owns: species ids and the biome palette. */
export const isTreeAsset = (growth: TreeProfiles, asset: string): boolean => {
  const { kind } = classifyTreeAsset(growth, asset);
  return kind === 'species' || kind === 'palette';
};

/**
 * Deterministic biome palette pick: draws one of `available` species weighted by its
 * `biomeWeights[biome]` using the caller's uniform `u` in `[0, 1)`. Returns `null` when no
 * available species grows in `biome` (an empty palette places no tree).
 */
export const pickTreePaletteSpecies = (
  growth: TreeProfiles,
  biome: WorldBiomeId,
  available: readonly TreeSpeciesId[],
  u: number,
  insideSettlement: boolean,
): TreeSpeciesId | null => {
  const weighted = available
    .map((id) => [id, growth.species[id]!.biomeWeights[biome] ?? 0] as const)
    .filter(([id, w]) => w > 0 && (!insideSettlement || isVillageTree(growth, id)));
  const total = weighted.reduce((sum, [, w]) => sum + w, 0);
  if (total <= 0) return null;
  let acc = Math.min(Math.max(u, 0), 1 - Number.EPSILON) * total;
  for (const [id, w] of weighted) {
    if (acc < w) return id;
    acc -= w;
  }
  return weighted[weighted.length - 1]![0];
};

/** Crown clearance radius of a tree asset (half its widest catalog spread), else `null`. */
export const treeCrownRadiusM = (
  growth: TreeProfiles,
  asset: string,
  palette?: readonly string[],
): number | null => {
  const speciesId = resolveTreeAsset(growth, asset);
  if (speciesId) return growth.species[speciesId]!.maxSpreadM / 2;
  return classifyTreeAsset(growth, asset).kind === 'palette'
    ? Math.max(
        0,
        ...(palette ?? Object.keys(growth.species)).map((id) => growth.species[id]!.maxSpreadM),
      ) / 2
    : null;
};
