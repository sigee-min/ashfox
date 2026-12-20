import type { WorldProduct } from './contract';
import type { WorldTreeVariant } from './treeVariant';
import { TREE_SCALE_TIERS, resolveTreeAsset, type TreeSpeciesId } from './treeCatalog';
import { resolveTreeVariantForPlacement } from './treeHeight';
import { worldBlockHash } from '../../math/blockHash';

/** One placement of a compiled voxel tree or natural prop variant. */
export interface BlockStampPlan {
  readonly variant: WorldTreeVariant;
  /** Quarter turn (`0..3`) aligning voxel logs and leaves cleanly to the chunk grid. */
  readonly rotSteps: 0 | 1 | 2 | 3;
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

const formatClearanceM = (value: number): string => `${Number(value.toFixed(3))}m`;

const clearanceViolation = (
  speciesId: TreeSpeciesId,
  variant: WorldTreeVariant,
  minClearanceM: number,
  yEmbed: -1 | 0,
): string | null => {
  if (variant.canopyClearanceM === null) return null;
  const measuredClearanceM = variant.canopyClearanceM + yEmbed;
  if (measuredClearanceM >= minClearanceM) return null;
  return (
    `tree ${speciesId}.${variant.design} canopy clearance ` +
    `${formatClearanceM(measuredClearanceM)} is below species minimum ` +
    `${formatClearanceM(minClearanceM)}`
  );
};

/**
 * Resolves a placed tree asset to its grid-aligned voxel stamp with connected geometry derived
 * once from `tree_species.height` after embed and quantization, enforcing `tree_species.clearance`
 * on the actual resulting cells.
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
  const baseVariant =
    design === undefined
      ? variants[h % variants.length]
      : variants.find((v) => v.design === design);
  if (!baseVariant) throw new Error('Unknown tree design ' + design);
  const canEmbed = TREE_SCALE_TIERS[species.tier].rootEmbedM === 1;
  const yawRad = ((h2 & 0xffff) / 65536) * Math.PI * 2;
  const rotSteps = (Math.round(yawRad / (Math.PI * 0.5)) & 3) as 0 | 1 | 2 | 3;
  const yEmbed: -1 | 0 = canEmbed && ((h >>> 13) & 3) === 0 ? -1 : 0;
  const variant = resolveTreeVariantForPlacement(baseVariant, species, yEmbed);
  const violation = clearanceViolation(speciesId, variant, species.minClearanceM, yEmbed);
  if (violation) return { kind: 'rejected', reason: violation };
  return {
    kind: 'ok',
    plan: {
      speciesId,
      variant,
      rotSteps,
      yawRad,
      scale: 1,
      mirrorX: ((h >>> 12) & 1) === 1,
      yEmbed,
    },
  };
};
