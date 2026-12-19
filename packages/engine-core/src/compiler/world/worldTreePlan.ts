import { placementWorldDirection } from './footprint';
/**
 * Deterministic block-structure placement SSOT for catalog trees and natural props. One hash of
 * `(worldSeed + seed_offset, bx, bz)` picks a tree's design variant, quarter turn, X mirror and
 * tier-permitted root embed; a natural prop stamps the design its asset id names, turned by its
 * placement and mirrored by hash. LOD0/LOD1/LOD2 stamping, colliders, horizon silhouettes and
 * volume Y ranges all read this one plan.
 */
import { columnAddress, worldLod0ColumnGrid, type ColumnGrid } from './columnGrid';
import type { WorldProduct } from './contract';
import { resolveNaturalPropAsset, type NaturalPropSpecies } from './naturalCatalog';
import { worldBlockHash } from '../../math/blockHash';
import { type BlockStampPlan, type TreeStampPlan, resolveTreeStamp } from './treeStamp';

export interface NaturalStampPlan extends BlockStampPlan {
  readonly species: NaturalPropSpecies;
}

/** Chunk margin floor (m) for catalog-less worlds. */
const MIN_CHUNK_MARGIN_M = 8;

const MARGIN_CACHE = new WeakMap<WorldProduct, number>();

const toRotSteps = (rotationY: number): 0 | 1 | 2 | 3 =>
  (((Math.round(rotationY / (Math.PI * 0.5)) % 4) + 4) % 4) as 0 | 1 | 2 | 3;

/**
 * Resolves a placed natural asset (`sandstone_rock`, `field_hedge`, ...) to the design of its
 * imported family, turned by the placement's quarter turn; `null` when the asset is not natural
 * or its family is not imported.
 */
const planNaturalStamp = (
  product: Pick<WorldProduct, 'growth' | 'naturalProps' | 'source'>,
  asset: string,
  bx: number,
  bz: number,
  rotationY: number,
): NaturalStampPlan | null => {
  const hit = resolveNaturalPropAsset(product.growth, asset);
  const variant = hit && product.naturalProps?.[hit.family]?.find((v) => v.design === hit.design);
  if (!hit || !variant) return null;
  const family = product.growth.families[hit.family]!;

  const h = worldBlockHash(bx, 0, bz, product.source.terrain.seed + family.salt);
  return {
    species: family.species,
    variant,
    rotSteps: toRotSteps(rotationY),
    mirrorX: (h & 1) === 1,
    yEmbed: 0,
  };
};

/** World `(dx, dz)` of a variant's local `(lx, lz)` under continuous yaw/scale or prop quarter-turn. */
export const placeTreeOffset = (
  plan: BlockStampPlan,
  lx: number,
  lz: number,
): readonly [number, number] => {
  const mx = plan.mirrorX ? -lx : lx;
  if (plan.yawRad !== undefined && plan.variant.hierarchy) {
    const scale = plan.scale ?? 1;
    const sx = mx * scale;
    const sz = lz * scale;
    const c = Math.cos(plan.yawRad);
    const s = Math.sin(plan.yawRad);
    return [sx * c + sz * s, -sx * s + sz * c];
  }
  const [x, , z] = placementWorldDirection({ facingDeg: plan.rotSteps * 90 }, [mx, 0, lz]);
  return [x, z];
};

/**
 * Cross-chunk index margin: `max(8, widest scaled catalog crown or prop + 2)` so every chunk (and
 * its one-block apron) sees each tree whose canopy reaches it with zero seams.
 */
export const treeChunkMarginM = (product: WorldProduct): number => {
  const hit = MARGIN_CACHE.get(product);
  if (hit !== undefined) return hit;
  let reach = 0;
  for (const variants of Object.values(product.trees ?? {})) {
    for (const v of variants ?? []) reach = Math.max(reach, Math.ceil(v.maxRadius * 1.16));
  }
  for (const variants of Object.values(product.naturalProps ?? {})) {
    for (const v of variants ?? []) reach = Math.max(reach, v.maxRadius);
  }
  const margin = Math.max(MIN_CHUNK_MARGIN_M, reach + 2);
  MARGIN_CACHE.set(product, margin);
  return margin;
};

export type StampCatalog = Pick<WorldProduct, 'growth' | 'source' | 'trees' | 'naturalProps'>;

export type BlockStampEntry = {
  readonly asset: string;
  readonly stamp: TreeStampPlan | NaturalStampPlan;
  readonly tree: TreeStampPlan | null;
  readonly x: number;
  readonly z: number;
  readonly groundY: number;
};

type BlockStampResolution =
  | { readonly kind: 'none' }
  | { readonly kind: 'ok'; readonly entry: BlockStampEntry }
  | { readonly kind: 'rejected'; readonly reason: string };

/** The local origin denotes the centre of the anchor voxel, even on fractional world origins. */
export const resolveBlockStamp = (
  catalog: StampCatalog,
  asset: string,
  [x, groundY, z]: readonly [number, number, number],
  rotationY: number,
  grid: ColumnGrid,
  treeDesign?: string,
): BlockStampResolution => {
  const { step } = worldLod0ColumnGrid(grid);
  const index = (v: number) => columnAddress(grid, v, step) - columnAddress(grid, 0, step);
  const bx = index(x),
    bz = index(z);
  const treeResult = resolveTreeStamp(catalog, asset, bx, bz, treeDesign);
  if (treeResult.kind === 'rejected') return treeResult;
  const tree = treeResult.kind === 'ok' ? treeResult.plan : null;
  const stamp = tree ?? planNaturalStamp(catalog, asset, bx, bz, rotationY);
  return stamp ? { kind: 'ok', entry: { asset, stamp, tree, x, z, groundY } } : { kind: 'none' };
};

export const planBlockStamp = (
  catalog: StampCatalog,
  asset: string,
  position: readonly [number, number, number],
  rotationY: number,
  grid: ColumnGrid,
  treeDesign?: string,
): BlockStampEntry | null => {
  const result = resolveBlockStamp(catalog, asset, position, rotationY, grid, treeDesign);
  return result.kind === 'ok' ? result.entry : null;
};
