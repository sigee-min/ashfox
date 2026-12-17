import { transformTreeHierarchyToWorld } from '../../../../compiler/structure/tree/hierarchy';
import type { TreeHierarchy } from '../../../../compiler/structure/tree/limbSample';
import type { WorldProduct } from '../../../../compiler/world/contract';
import { sampleGridBilinear } from '../../../../compiler/world/noise';
import { worldBlockHash } from '../../../../math/blockHash';
import type { BlockPropEntry } from './worldTreeIndex';

const clampCoord = (v: number, lo: number, hi: number): number => (v < lo ? lo : v > hi ? hi : v);

/** Single-chunk ownership test for a world-space point clamped inside the world boundary. */
export const isWorldPointOwnedByChunk = (
  x: number,
  z: number,
  originX: number,
  originZ: number,
  spanM: number,
  worldHalf: number,
): boolean => {
  const eps = 1e-4;
  const ox = clampCoord(x, -worldHalf, worldHalf - eps);
  const oz = clampCoord(z, -worldHalf, worldHalf - eps);
  return ox >= originX && ox < originX + spanM && oz >= originZ && oz < originZ + spanM;
};

/** Stable per-tree world identity seed shared by wood, crown lobes, and wind sway. */
export const worldTreeInstanceId = (
  product: Pick<WorldProduct, 'source'>,
  x: number,
  groundY: number,
  z: number,
): number =>
  worldBlockHash(
    Math.round(x * 2),
    Math.round(groundY),
    Math.round(z * 2),
    product.source.terrain.seed ^ 0x2617,
  );

/**
 * Resolves a placed tree entry's canonical world-space `TreeHierarchy`, applying continuous yaw,
 * continuous scale, mirror, embed, and slope-conforming root flares (for non-street tiers).
 */
export const resolveWorldTreeHierarchy = (
  product: WorldProduct,
  entry: BlockPropEntry,
): TreeHierarchy | null => {
  const tree = entry.tree;
  const base = tree?.variant.hierarchy;
  if (!tree || !base) return null;
  const hf = product.heightfield;
  const tier = product.growth.species[tree.speciesId]!.tier;
  return transformTreeHierarchyToWorld(base, {
    x: entry.x,
    groundY: entry.groundY,
    z: entry.z,
    yawRad: tree.yawRad,
    scale: tree.scale,
    mirrorX: tree.mirrorX,
    yEmbed: tree.yEmbed,
    treeId: worldTreeInstanceId(product, entry.x, entry.groundY, entry.z),
    conformRoots: tier !== 'street',
    sampleGroundY: (wx, wz) => sampleGridBilinear(hf.heights, hf.gridSize, hf.size, wx, wz),
  });
};
