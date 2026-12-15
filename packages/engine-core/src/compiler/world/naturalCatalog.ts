import type { NaturalPropFamily } from '../../project/world/contract';
import type { WorldTreeVariant } from './treeVariant';
export interface NaturalProfiles {
  readonly designs: Readonly<Record<string, string>>;
  readonly families: Readonly<Record<string, NaturalPropMeta>>;
}
export type { NaturalPropFamily };
/** Collision/flora class of a natural family: rocks and logs block movement, shrubs do not. */
export type NaturalPropSpecies = 'rock' | 'log' | 'shrub';

export interface NaturalPropMeta {
  readonly family: NaturalPropFamily;
  readonly salt: number;
  readonly structureRef: `nature/${NaturalPropFamily}`;
  /** Own `export design` names in declaration order; each is a placeable asset id. */
  readonly variants: readonly string[];
  readonly tags: readonly string[];
  readonly species: NaturalPropSpecies;
}

/**
 * Compiled natural props a world stamps (`WorldProduct.naturalProps`, one entry per imported
 * family), variants in design declaration order.
 */
export type WorldNaturalCatalog = Readonly<
  Partial<Record<NaturalPropFamily, readonly WorldTreeVariant[]>>
>;

/** One placeable natural asset: its family and the family design it names. */
interface NaturalPropAsset {
  readonly family: NaturalPropFamily;
  readonly design: string;
}

const bareAssetId = (asset: string): string => asset.slice(asset.lastIndexOf('/') + 1);

/** Resolves a placed asset id (any `pkg/` prefix) to its natural family design; else `null`. */
export const resolveNaturalPropAsset = (
  growth: NaturalProfiles,
  asset: string,
): NaturalPropAsset | null => {
  const design = bareAssetId(asset);
  const family = Object.hasOwn(growth.designs, design) ? growth.designs[design] : undefined;
  return family ? { family, design } : null;
};

/** Families a world imports, in registry order. */
export const importedNaturalFamilies = (
  catalog: WorldNaturalCatalog,
): readonly NaturalPropFamily[] => Object.keys(catalog);

/** The `world.import` hint that makes a natural family stampable. */
export const naturalImportHint = (family: NaturalPropFamily): string =>
  `add import "../structures/nature/${family}.ashfox" as ${family}`;
