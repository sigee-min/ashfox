/**
 * Deterministic catalog tree placement SSOT. One hash of `(worldSeed, bx, bz, speciesId)` picks a
 * placement's design variant, quarter turn, X mirror and one-block root embed; LOD0/LOD1/LOD2
 * stamping, trunk colliders, horizon silhouettes and volume Y ranges all read this one plan.
 */
import type { WorldProduct } from '../../../../compiler/world/contract';
import type { WorldTreeVariant } from '../../../../compiler/world/treeVariant';
import {
  TREE_SPECIES_IDS,
  resolveTreeAsset,
  type TreeSpeciesId,
} from '../../../../compiler/world/treeCatalog';
import { worldBlockHash } from './worldBlockHash';

export interface TreeStampPlan {
  readonly speciesId: TreeSpeciesId;
  readonly variant: WorldTreeVariant;
  readonly rotSteps: 0 | 1 | 2 | 3;
  readonly mirrorX: boolean;
  /** `-1` sinks the whole tree one block so its root flare reads as grown into the ground. */
  readonly yEmbed: -1 | 0;
}

/** Chunk margin floor (m) for catalog-less worlds and small natural props. */
const MIN_CHUNK_MARGIN_M = 8;

const MARGIN_CACHE = new WeakMap<WorldProduct, number>();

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
  const ref = resolveTreeAsset(asset);
  const variants = ref ? product.trees?.[ref.speciesId] : undefined;
  if (!ref || !variants || variants.length === 0) return null;
  const h = worldBlockHash(bx, 0, bz, product.source.terrain.seed + speciesSalt(ref.speciesId));
  const index =
    ref.design === null ? h % variants.length : variants.findIndex((v) => v.design === ref.design);
  if (index < 0) return null;
  return {
    speciesId: ref.speciesId,
    variant: variants[index]!,
    rotSteps: ((h >>> 10) & 3) as 0 | 1 | 2 | 3,
    mirrorX: ((h >>> 12) & 1) === 1,
    yEmbed: ((h >>> 13) & 3) === 0 ? -1 : 0,
  };
};

/** World `(dx, dz)` of a variant's local `(lx, lz)` under the plan's mirror then quarter turn. */
export const placeTreeOffset = (
  plan: TreeStampPlan,
  lx: number,
  lz: number,
): readonly [number, number] => {
  const mx = plan.mirrorX ? -lx : lx;
  if (plan.rotSteps === 1) return [lz, -mx];
  if (plan.rotSteps === 2) return [-mx, -lz];
  if (plan.rotSteps === 3) return [-lz, mx];
  return [mx, lz];
};

/**
 * Cross-chunk index margin: `max(8, widest catalog crown + 2)` so every chunk (and its one-block
 * apron) sees each tree whose canopy reaches it and wide crowns stamp with zero seams.
 */
export const treeChunkMarginM = (product: WorldProduct): number => {
  const hit = MARGIN_CACHE.get(product);
  if (hit !== undefined) return hit;
  let reach = 0;
  for (const variants of Object.values(product.trees ?? {})) {
    for (const v of variants ?? []) reach = Math.max(reach, v.maxRadius);
  }
  const margin = Math.max(MIN_CHUNK_MARGIN_M, reach + 2);
  MARGIN_CACHE.set(product, margin);
  return margin;
};
