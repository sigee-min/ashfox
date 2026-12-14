import { placementWorldDirection } from './footprint';
/**
 * Deterministic block-structure placement SSOT for catalog trees and natural props. One hash of
 * `(worldSeed, bx, bz, speciesId)` picks a tree's design variant, quarter turn, X mirror and
 * tier-permitted root embed; a natural prop stamps the design its asset id names, turned by its
 * placement and mirrored by hash. LOD0/LOD1/LOD2 stamping, colliders, horizon silhouettes and
 * volume Y ranges all read this one plan.
 */
import { columnAddress, worldLod0ColumnGrid, type ColumnGrid } from './columnGrid';
import type { WorldProduct } from './contract';
import type { WorldTreeVariant } from './treeVariant';
import {
  NATURAL_PROP_FAMILIES,
  NATURAL_PROP_META,
  resolveNaturalPropAsset,
  type NaturalPropSpecies,
} from './naturalCatalog';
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

interface NaturalStampPlan extends BlockStampPlan {
  readonly species: NaturalPropSpecies;
}

/** Chunk margin floor (m) for catalog-less worlds. */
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

const toRotSteps = (rotationY: number): 0 | 1 | 2 | 3 =>
  (((Math.round(rotationY / (Math.PI * 0.5)) % 4) + 4) % 4) as 0 | 1 | 2 | 3;

/**
 * Resolves a placed natural asset (`sandstone_rock`, `field_hedge`, ...) to the design of its
 * imported family, turned by the placement's quarter turn; `null` when the asset is not natural
 * or its family is not imported.
 */
const planNaturalStamp = (
  product: Pick<WorldProduct, 'naturalProps' | 'source'>,
  asset: string,
  bx: number,
  bz: number,
  rotationY: number,
): NaturalStampPlan | null => {
  const hit = resolveNaturalPropAsset(asset);
  const variant = hit && product.naturalProps?.[hit.family]?.find((v) => v.design === hit.design);
  if (!hit || !variant) return null;
  const salt = NATURAL_PROP_FAMILIES.indexOf(hit.family) * 7907 + 977;
  const h = worldBlockHash(bx, 0, bz, product.source.terrain.seed + salt);
  return {
    species: NATURAL_PROP_META[hit.family].species,
    variant,
    rotSteps: toRotSteps(rotationY),
    mirrorX: (h & 1) === 1,
    yEmbed: 0,
  };
};

/** World `(dx, dz)` of a variant's local `(lx, lz)` under the plan's mirror then quarter turn. */
export const placeTreeOffset = (
  plan: BlockStampPlan,
  lx: number,
  lz: number,
): readonly [number, number] => {
  const [x, , z] = placementWorldDirection({ facingDeg: plan.rotSteps * 90 }, [
    plan.mirrorX ? -lx : lx,
    0,
    lz,
  ]);
  return [x, z];
};

/**
 * Cross-chunk index margin: `max(8, widest catalog crown or prop + 2)` so every chunk (and its one-block
 * apron) sees each tree whose canopy reaches it and wide crowns stamp with zero seams.
 */
export const treeChunkMarginM = (product: WorldProduct): number => {
  const hit = MARGIN_CACHE.get(product);
  if (hit !== undefined) return hit;
  let reach = 0;
  for (const variants of [
    ...Object.values(product.trees ?? {}),
    ...Object.values(product.naturalProps ?? {}),
  ]) {
    for (const v of variants ?? []) reach = Math.max(reach, v.maxRadius);
  }
  const margin = Math.max(MIN_CHUNK_MARGIN_M, reach + 2);
  MARGIN_CACHE.set(product, margin);
  return margin;
};

export type StampCatalog = Pick<WorldProduct, 'source' | 'trees' | 'naturalProps'>;

/** The local origin denotes the centre of the anchor voxel, even on fractional world origins. */
export const planBlockStamp = (
  catalog: StampCatalog,
  asset: string,
  [x, groundY, z]: readonly [number, number, number],
  rotationY: number,
  grid: ColumnGrid,
) => {
  const { step } = worldLod0ColumnGrid(grid);
  const index = (v: number) => columnAddress(grid, v, step) - columnAddress(grid, 0, step);
  const bx = index(x),
    bz = index(z);
  const tree = planTreeStamp(catalog, asset, bx, bz);
  const stamp = tree ?? planNaturalStamp(catalog, asset, bx, bz, rotationY);
  return stamp ? { asset, stamp, tree, x, z, groundY } : null;
};
