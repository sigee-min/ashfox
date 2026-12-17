import type { WorldProduct } from './contract';
import type { WorldTreeVariant } from './treeVariant';
import { TREE_SCALE_TIERS, resolveTreeAsset, type TreeSpeciesId } from './treeCatalog';
import { worldBlockHash } from '../../math/blockHash';

/** One placement of a compiled block or tapered tree variant. */
export interface BlockStampPlan {
  readonly variant: WorldTreeVariant;
  /** Cardinal turn for block-stamped natural props (`0..3`); continuous trees use `yawRad`. */
  readonly rotSteps: 0 | 1 | 2 | 3;
  /** Continuous yaw in `[0, 2π)` for tapered tree hierarchies. */
  readonly yawRad?: number;
  /** Continuous scale multiplier for tapered tree hierarchies (bounded per tier). */
  readonly scale?: number;
  readonly mirrorX: boolean;
  /** `-1` sinks a forest tree one block; small-tier roots are already authored below grade. */
  readonly yEmbed: -1 | 0;
}

export interface TreeStampPlan extends BlockStampPlan {
  readonly speciesId: TreeSpeciesId;
  readonly yawRad: number;
  readonly scale: number;
}

const scaleRangeForTier = (tier: keyof typeof TREE_SCALE_TIERS): readonly [number, number] => {
  if (tier === 'street') return [0.96, 1.04];
  if (tier === 'courtyard') return [0.94, 1.08];
  return [0.84, 1.16];
};

/**
 * Resolves a placed tree asset to its catalog stamp with deterministic continuous yaw and scale
 * derived from the placement seed `(worldSeed + species.salt, bx, bz)`.
 */
export const planTreeStamp = (
  product: Pick<WorldProduct, 'growth' | 'trees' | 'source'>,
  asset: string,
  bx: number,
  bz: number,
  design?: string,
): TreeStampPlan | null => {
  const speciesId = resolveTreeAsset(product.growth, asset);
  const variants = speciesId ? product.trees?.[speciesId] : undefined;
  if (!speciesId || !variants || variants.length === 0) return null;
  const salt = product.growth.species[speciesId]!.salt;
  const h = worldBlockHash(bx, 0, bz, product.source.terrain.seed + salt);
  const h2 = worldBlockHash(bx, 17, bz, product.source.terrain.seed + salt + 0x9e37);
  const variant =
    design === undefined
      ? variants[h % variants.length]
      : variants.find((v) => v.design === design);
  if (!variant) throw new Error('Unknown tree design ' + design);
  const tier = product.growth.species[speciesId]!.tier;
  const canEmbed = TREE_SCALE_TIERS[tier].rootEmbedM === 1;
  const yawRad = ((h2 & 0xffff) / 65536) * Math.PI * 2;
  const [minScale, maxScale] = scaleRangeForTier(tier);
  const scale = minScale + (((h2 >>> 16) & 0xffff) / 65535) * (maxScale - minScale);
  const rotSteps = (Math.round(yawRad / (Math.PI * 0.5)) & 3) as 0 | 1 | 2 | 3;
  return {
    speciesId,
    variant,
    rotSteps,
    yawRad,
    scale,
    mirrorX: ((h >>> 12) & 1) === 1,
    yEmbed: canEmbed && ((h >>> 13) & 3) === 0 ? -1 : 0,
  };
};
