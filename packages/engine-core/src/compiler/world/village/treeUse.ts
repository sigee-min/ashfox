import { forestTier } from '../../../../../library/sdk/language/world';
import { type TreeSpeciesId } from '../treeCatalog';
import { failTreeUse, resolveTreeUse } from '../treeImports';
import type { PlannedVillage } from './contract';

/** The catalog species a world imports: every tree a village plants must resolve to one. */
export interface VillageTreeScope {
  readonly growth: import('../growth').Growth;
  readonly available: readonly TreeSpeciesId[];
  /** True when the world imports the `shrub_hedge` natural family villages plant from. */
  readonly shrubs: boolean;
  readonly file: string;
}

/**
 * Fails closed with the world tree `world.import` diagnostic, at the settlement, when the
 * world does not import the species a village plants: tree stamping would place nothing.
 */
export const assertVillageTree = (
  village: Pick<PlannedVillage, 'name' | 'span'>,
  trees: VillageTreeScope,
  asset: TreeSpeciesId,
): void => {
  if (trees.growth.species[asset]!.tier === forestTier) {
    failTreeUse(
      {
        expected: `village ${village.name} asset ${asset} to have a street or courtyard tier`,
        actual: 'forest tree in settlement',
      },
      village.span,
      trees.file,
    );
  }
  const use = { kind: 'village', name: village.name, asset, biomes: [] } as const;
  const resolved = resolveTreeUse(trees.growth, use, trees.available);
  if (resolved && 'diagnostic' in resolved)
    failTreeUse(resolved.diagnostic, village.span, trees.file);
};
