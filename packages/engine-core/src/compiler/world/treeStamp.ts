import type { WorldProduct } from './contract';
import type { WorldTreeVariant } from './treeVariant';
import {
  TREE_SPECIES_IDS,
  TREE_SPECIES_META,
  TREE_SCALE_TIERS,
  resolveTreeAsset,
  type TreeSpeciesId,
} from './treeCatalog';
import { worldBlockHash } from './worldBlockHash';

/** One placement of a compiled block variant: design, quarter turn, X mirror, ground embed. */
export interface BlockStampPlan {
  readonly variant: WorldTreeVariant;
  readonly rotSteps: 0 | 1 | 2 | 3;
  readonly mirrorX: boolean;
  /** `-1` sinks a forest tree one block; small-tier roots are already authored below grade. */
  readonly yEmbed: -1 | 0;
}

export interface TreeStampPlan extends BlockStampPlan {
  readonly speciesId: TreeSpeciesId;
}

const speciesSalt = (speciesId: TreeSpeciesId): number =>
  TREE_SPECIES_IDS.indexOf(speciesId) * 7919 + 131;

/**
 * Resolves a placed tree asset to its catalog stamp, or `null` when the asset is not a tree
 * or the world imports no variants of its species (nothing is stamped for it).
 */
export const planTreeStamp = (
  product: Pick<WorldProduct, 'trees' | 'source'>,
  asset: string,
  bx: number,
  bz: number,
): TreeStampPlan | null => {
  const speciesId = resolveTreeAsset(asset);
  const variants = speciesId ? product.trees?.[speciesId] : undefined;
  if (!speciesId || !variants || variants.length === 0) return null;
  const h = worldBlockHash(bx, 0, bz, product.source.terrain.seed + speciesSalt(speciesId));
  const variant = variants[h % variants.length]!;
  const tier = TREE_SPECIES_META[speciesId].tier;
  // Forest retains the existing embed. Small tiers already bury roots in their authored grid;
  // a further block would leave their integral height/clearance envelope.
  const canEmbed = TREE_SCALE_TIERS[tier].rootEmbedM === 1;
  return {
    speciesId,
    variant,
    rotSteps: ((h >>> 10) & 3) as 0 | 1 | 2 | 3,
    mirrorX: ((h >>> 12) & 1) === 1,
    yEmbed: canEmbed && ((h >>> 13) & 3) === 0 ? -1 : 0,
  };
};
