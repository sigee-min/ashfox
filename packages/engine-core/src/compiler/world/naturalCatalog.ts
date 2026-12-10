import { NATURAL_PROP_FAMILIES, type NaturalPropFamily } from '../../project/world/contract';
import type { WorldTreeVariant } from './treeVariant';

export { NATURAL_PROP_FAMILIES, type NaturalPropFamily };

/**
 * Canonical non-tree natural block-structure registry: boulders, fallen logs and shrubs/hedges.
 * Each family is one imported `role = prop` structure (`nature/<family>.ashfox`) whose own
 * `export design` names are the placeable asset ids (`sandstone_rock`, `field_hedge`, ...);
 * world stamping places the compiled design through the shared tree/prop block stamper.
 */

/** Collision/flora class of a natural family: rocks and logs block movement, shrubs do not. */
export type NaturalPropSpecies = 'rock' | 'log' | 'shrub';

export interface NaturalPropMeta {
  readonly family: NaturalPropFamily;
  readonly structureRef: `nature/${NaturalPropFamily}`;
  /** Own `export design` names in declaration order; each is a placeable asset id. */
  readonly variants: readonly string[];
  readonly species: NaturalPropSpecies;
}

const ROWS: Readonly<Record<NaturalPropFamily, Omit<NaturalPropMeta, 'family' | 'structureRef'>>> =
  {
    natural_boulder: {
      variants: ['sandstone_rock', 'glacial_boulder', 'granite_boulder', 'mossy_outcrop'],
      species: 'rock',
    },
    deadfall: { variants: ['oak_log', 'spruce_log', 'mossy_stump'], species: 'log' },
    shrub_hedge: {
      variants: ['berry_bush', 'boxwood_bush', 'lilac_bush', 'field_hedge'],
      species: 'shrub',
    },
  };

/** Sealed registry of every natural family, in `NATURAL_PROP_FAMILIES` order. */
export const NATURAL_PROP_META: Readonly<Record<NaturalPropFamily, NaturalPropMeta>> =
  Object.freeze(
    Object.fromEntries(
      NATURAL_PROP_FAMILIES.map((family) => [
        family,
        Object.freeze({ family, structureRef: `nature/${family}` as const, ...ROWS[family] }),
      ]),
    ) as Record<NaturalPropFamily, NaturalPropMeta>,
  );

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
export const resolveNaturalPropAsset = (asset: string): NaturalPropAsset | null => {
  const design = bareAssetId(asset);
  const family = NATURAL_PROP_FAMILIES.find((f) => ROWS[f].variants.includes(design));
  return family ? { family, design } : null;
};

/** Families a world imports, in registry order. */
export const importedNaturalFamilies = (
  catalog: WorldNaturalCatalog,
): readonly NaturalPropFamily[] => NATURAL_PROP_FAMILIES.filter((f) => catalog[f] !== undefined);

/** The `world.import` hint that makes a natural family stampable. */
export const naturalImportHint = (family: NaturalPropFamily): string =>
  `add import "../structures/${NATURAL_PROP_META[family].structureRef}.ashfox" as ${family}`;
