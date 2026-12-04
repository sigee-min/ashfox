import type { WorldProduct } from '../../../../compiler/world/contract';
import { chunkLodBlockSizes } from './worldBorder';

/**
 * Chunk LOD rings, one formula for both switch inputs a loader may use.
 *
 * Distance is measured from the camera to the nearest point of the chunk's bounding sphere
 * (`max(0, |camera - centre| - radius)`), never to its centre, so no block of a coarse level is
 * ever nearer than its ring. A level hands over to the next once its blocks shrink to about 10 px
 * in the reference view (1080 px tall, 60 degree vertical field of view): a 1 m block is 9.7 px at
 * 96 m, so ring k starts at 96 m times the block size of level k - 1.
 *
 * `MSFT_screencoverage` is the same switch expressed as the fraction of the reference viewport
 * height the bounding sphere covers at that distance; the last level is never culled (0).
 */
const REFERENCE_VFOV_RAD = Math.PI / 3;
const RING_METRES_PER_BLOCK_M = 96;

/** Ring start distance of each chunk LOD, finest first (the chunk meta `lodDistances`). */
export const worldLodDistances = (
  hf: WorldProduct['heightfield'],
): readonly [number, number, number] => {
  const [b0, b1] = chunkLodBlockSizes(hf);
  return [0, RING_METRES_PER_BLOCK_M * b0!, RING_METRES_PER_BLOCK_M * b1!];
};

/**
 * Fraction of the reference viewport height covered by a sphere of `radius` whose nearest point
 * is `distance` away.
 */
export const sphereScreenCoverage = (radius: number, distance: number): number =>
  Math.min(1, radius / ((distance + radius) * Math.tan(REFERENCE_VFOV_RAD / 2)));

/**
 * `MSFT_screencoverage` of LOD0 and its `MSFT_lod` alternates: the coverage at each next ring's
 * start, then 0 so the coarsest level is never culled.
 */
export const worldLodScreenCoverage = (
  distances: readonly [number, number, number],
  radius: number,
): readonly [number, number, number] => {
  const at = (d: number): number => Math.round(sphereScreenCoverage(radius, d) * 1e4) / 1e4;
  return [at(distances[1]), at(distances[2]), 0];
};
