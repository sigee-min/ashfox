/**
 * The ring of a regional world (#3721): bare terrain and water beyond the authored bounds, so that
 * no supported view shows where the world was cut.
 *
 * Owner: regional delivery.
 * Guarantees:
 * - The roots reach at least `EXTERIOR_METERS` beyond the authored bounds, and every tile above an
 *   end of the tree has all four children, so the roots are covered exactly once.
 * - A tile is as coarse as half its side of distance to the bounds allows, so every tile that
 *   touches them from outside is finest. A finest ring tile is built as any finest tile, from its
 *   own ground and that around it, and carries its mesh only.
 * - A coarser ring tile reads the ground at half its cell and is reduced by one step, so it is what
 *   a parent of finest tiles would be.
 */
import { exteriorTile, type RegionalPlan } from '../../../../../compiler/world/regional';
import {
  exteriorSampler,
  floorDiv,
  normalizeTerrain,
  REGION_TILE_METERS,
  type TileRange,
} from '../../../../../compiler/world/regions';
import { sliceOf, type TileSlice } from './leafInput';
import type { RegionalContext, RegionalJob } from './types';

/** The highest viewpoint a runtime supports, above the ground at the border. */
const VIEWPOINT_METERS = 128;
/** How far under the true horizon the edge of the world may stand, seen from that viewpoint. */
const EDGE_DEGREES = 1;
/** Ground this far beyond the bounds keeps the edge that close to the horizon. */
export const EXTERIOR_METERS = VIEWPOINT_METERS / Math.tan((EDGE_DEGREES * Math.PI) / 180);

/** Whether the tile `(level, x, z)` covers a finest tile of the authored bounds. */
export const inBounds = (bounds: TileRange, level: number, x: number, z: number): boolean => {
  const side = 2 ** level;
  return (
    x * side < bounds.maxTx &&
    (x + 1) * side > bounds.minTx &&
    z * side < bounds.maxTz &&
    (z + 1) * side > bounds.minTz
  );
};

export const exteriorOf = (plan: RegionalPlan, context: RegionalContext) => {
  const terrain = normalizeTerrain(plan.terrain);
  const { minTx, minTz, maxTx, maxTz, tileBlocks } = terrain;
  const needed = Math.max(-minTx, maxTx, -minTz, maxTz) + EXTERIOR_METERS / REGION_TILE_METERS;
  // Four roots around the centre, each the least power of two that reaches far enough.
  const rootLevel = Math.ceil(Math.log2(needed));
  const roots: readonly (readonly [number, number])[] = [
    [-1, -1],
    [0, -1],
    [-1, 0],
    [0, 0],
  ];
  const sample = exteriorSampler(terrain, plan.summary, 2 ** rootLevel * tileBlocks);

  /** Whether the tile has four children: every tile nearer to the bounds than half its side. */
  const split = (level: number, x: number, z: number): boolean => {
    const side = 2 ** level;
    const gap = (at: number, min: number, max: number) =>
      Math.max(at * side - max, min - (at + 1) * side);
    return level > 0 && Math.max(gap(x, minTx, maxTx), gap(z, minTz, maxTz)) < side / 2;
  };
  const holds = (level: number, x: number, z: number): boolean => {
    if (level === rootLevel) return roots.some(([rx, rz]) => rx === x && rz === z);
    const [px, pz] = [floorDiv(x, 2), floorDiv(z, 2)];
    return split(level + 1, px, pz) && holds(level + 1, px, pz);
  };
  /** A square of columns `stride` blocks apart; `(tx, tz)` counts squares of that width. */
  const slice = (tx: number, tz: number, stride = 1): TileSlice => {
    const span = tileBlocks * stride;
    const ground = sample(tx * span, tz * span, stride, plan.ground.shoreBlocks);
    return { ...sliceOf(exteriorTile(plan, ground), context), bare: true };
  };
  /** The job of a coarse ring tile, from its four quarters. */
  const jobOf = (level: number, x: number, z: number): RegionalJob => {
    const stride = 2 ** (level - 1);
    const children = [0, 1, 2, 3].map((at) => {
      const { columns } = slice(2 * x + (at & 1), 2 * z + (at >> 1), stride);
      return { columns, lights: [], errorTicks: 0 };
    });
    return { kind: 'parent', level, x, z, children };
  };
  return { rootLevel, roots, split, holds, slice, jobOf };
};

export type Exterior = ReturnType<typeof exteriorOf>;
