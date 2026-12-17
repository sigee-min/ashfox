import type { WorldProduct } from '../../src/compiler/world';
import { sampleVoxelColumnElevation } from '../../src/compiler/world/terrain';

/** Tallest ledge a walker steps over. */
export const MAX_STEP_M = 1.05;

/** Top of everything a walker can bump into: terrain, walls, stairs, shoulders and slabs. */
export const solidSurface = (w: WorldProduct): ((x: number, z: number) => number) => {
  const tops = new Map<string, number>();
  for (const b of w.civilBlocks ?? []) {
    if (b.kind === 'foundation') continue;
    const low = b.shape === 'stair' || (b.shape === 'slab' && b.half !== 'top');
    const key = `${b.x},${b.z}`;
    tops.set(key, Math.max(tops.get(key) ?? -Infinity, b.y + (low ? 0.5 : 1)));
  }
  const { heights, gridSize, size, chunkSize } = w.heightfield;
  return (x, z) =>
    Math.max(
      sampleVoxelColumnElevation(heights, gridSize, size, chunkSize, x, z),
      tops.get(`${Math.floor(x)},${Math.floor(z)}`) ?? -Infinity,
    );
};
