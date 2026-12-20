import type { WorldProduct } from '../../../../compiler/world/contract';

import { chunkLodBlockSizes } from './worldBorder';
import type { GreedyMeshBuffers } from './worldBuffer';

/**
 * World-space geometric error budget for chunk LOD transitions:
 * each level `k` approximates terrain with block size `b_k`, introducing at most `0.5 * b_k`
 * metres of quantization error. Switching when angular error `e / d <= WORLD_LOD_MAX_ANGULAR_ERROR_RAD`
 * yields stable thresholds proportional to block size across arbitrary world scales.
 */
const WORLD_LOD_MAX_ANGULAR_ERROR_RAD = 0.0125;

/** Worst-case world-space height error (metres) of stepping into each chunk LOD tier. */
const worldLodErrors = (hf: WorldProduct['heightfield']): readonly [number, number, number] => {
  const [b0, b1] = chunkLodBlockSizes(hf);
  return [0, b0! * 0.5, b1! * 0.5];
};

/** Ring start distance of each chunk LOD derived from world-space error (`extras.ashfoxLod.distances`). */
export const worldLodDistances = (
  hf: WorldProduct['heightfield'],
): readonly [number, number, number] => {
  const [, e1, e2] = worldLodErrors(hf);
  return [0, e1 / WORLD_LOD_MAX_ANGULAR_ERROR_RAD, e2 / WORLD_LOD_MAX_ANGULAR_ERROR_RAD];
};

const expandPositionsBounds = (
  positions: readonly number[] | undefined,
  min: [number, number, number],
  max: [number, number, number],
): void => {
  if (!positions) return;
  for (let i = 0; i < positions.length; i += 3) {
    const [x, y, z] = [positions[i]!, positions[i + 1]!, positions[i + 2]!];
    if (x < min[0]) min[0] = x;
    if (x > max[0]) max[0] = x;
    if (y < min[1]) min[1] = y;
    if (y > max[1]) max[1] = y;
    if (z < min[2]) min[2] = z;
    if (z > max[2]) max[2] = z;
  }
};

/** Computes tight `[min, max]` geometry bounds covering LOD0/1/2 terrain, water, flora, and props. */
export const measureChunkBoundsFromLods = (
  lods: readonly {
    readonly terrain: { readonly positions: readonly number[] };
    readonly windows?: { readonly positions: readonly number[] };
    readonly water?: { readonly positions: readonly number[] } | null;
    readonly flora?: { readonly positions: readonly number[] } | null;
    readonly leaves?: { readonly positions: readonly number[] } | null;
  }[],
  fallbackMin: readonly [number, number, number],
  fallbackMax: readonly [number, number, number],
  expandExtras?: (min: [number, number, number], max: [number, number, number]) => void,
): {
  readonly boundsMin: readonly [number, number, number];
  readonly boundsMax: readonly [number, number, number];
  readonly sphere: readonly [number, number, number, number];
} => {
  const min: [number, number, number] = [fallbackMin[0], fallbackMin[1], fallbackMin[2]];
  const max: [number, number, number] = [fallbackMax[0], fallbackMax[1], fallbackMax[2]];
  for (const reg of lods) {
    expandPositionsBounds(reg.terrain.positions, min, max);
    expandPositionsBounds(reg.windows?.positions, min, max);
    expandPositionsBounds(reg.water?.positions, min, max);
    expandPositionsBounds(reg.flora?.positions, min, max);
    expandPositionsBounds(reg.leaves?.positions, min, max);
  }
  expandExtras?.(min, max);
  const [cx, cy, cz] = [(min[0] + max[0]) * 0.5, (min[1] + max[1]) * 0.5, (min[2] + max[2]) * 0.5];
  return {
    boundsMin: min,
    boundsMax: max,
    sphere: [cx, cy, cz, Math.hypot(max[0] - cx, max[1] - cy, max[2] - cz)],
  };
};

export interface HorizonMesh {
  readonly positions: number[];
  readonly normals: number[];
  readonly entries: number[];
  vCoords?: number[];
  readonly indices: number[];
  readonly water: GreedyMeshBuffers;
}
