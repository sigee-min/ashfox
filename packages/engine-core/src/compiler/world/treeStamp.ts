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

type TreeStampResolution =
  | { readonly kind: 'none' }
  | { readonly kind: 'ok'; readonly plan: TreeStampPlan }
  | { readonly kind: 'rejected'; readonly reason: string };

const scaleRangeForTier = (tier: keyof typeof TREE_SCALE_TIERS): readonly [number, number] => {
  if (tier === 'street') return [0.96, 1.04];
  if (tier === 'courtyard') return [0.94, 1.08];
  return [0.84, 1.16];
};

const formatClearanceM = (value: number): string => `${Number(value.toFixed(3))}m`;

const clearanceViolation = (
  speciesId: TreeSpeciesId,
  variant: WorldTreeVariant,
  minClearanceM: number,
  scale: number,
  yEmbed: -1 | 0,
): string | null => {
  if (variant.canopyClearanceM === null) return null;
  const measuredClearanceM = variant.canopyClearanceM * scale + yEmbed;
  if (measuredClearanceM >= minClearanceM) return null;
  return (
    `tree ${speciesId}.${variant.design} canopy clearance ` +
    `${formatClearanceM(measuredClearanceM)} is below species minimum ` +
    `${formatClearanceM(minClearanceM)}`
  );
};

/**
 * Resolves a placed tree asset to its catalog stamp with deterministic continuous yaw and scale
 * derived from the placement seed `(worldSeed + species.salt, bx, bz)`, enforcing the authored
 * `tree_species.clearance` minimum against the final scaled and embedded canopy.
 */
export const resolveTreeStamp = (
  product: Pick<WorldProduct, 'growth' | 'trees' | 'source'>,
  asset: string,
  bx: number,
  bz: number,
  design?: string,
): TreeStampResolution => {
  const speciesId = resolveTreeAsset(product.growth, asset);
  const variants = speciesId ? product.trees?.[speciesId] : undefined;
  if (!speciesId || !variants || variants.length === 0) return { kind: 'none' };
  const species = product.growth.species[speciesId]!;
  const h = worldBlockHash(bx, 0, bz, product.source.terrain.seed + species.salt);
  const h2 = worldBlockHash(bx, 17, bz, product.source.terrain.seed + species.salt + 0x9e37);
  const variant =
    design === undefined
      ? variants[h % variants.length]
      : variants.find((v) => v.design === design);
  if (!variant) throw new Error('Unknown tree design ' + design);
  const canEmbed = TREE_SCALE_TIERS[species.tier].rootEmbedM === 1;
  const yawRad = ((h2 & 0xffff) / 65536) * Math.PI * 2;
  const [minScale, maxScale] = scaleRangeForTier(species.tier);
  const scale = minScale + (((h2 >>> 16) & 0xffff) / 65535) * (maxScale - minScale);
  const yEmbed: -1 | 0 = canEmbed && ((h >>> 13) & 3) === 0 ? -1 : 0;
  const violation = clearanceViolation(speciesId, variant, species.minClearanceM, scale, yEmbed);
  if (violation) return { kind: 'rejected', reason: violation };
  const rotSteps = (Math.round(yawRad / (Math.PI * 0.5)) & 3) as 0 | 1 | 2 | 3;
  return {
    kind: 'ok',
    plan: {
      speciesId,
      variant,
      rotSteps,
      yawRad,
      scale,
      mirrorX: ((h >>> 12) & 1) === 1,
      yEmbed,
    },
  };
};
