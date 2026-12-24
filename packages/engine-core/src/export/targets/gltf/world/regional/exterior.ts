/**
 * The ring of a regional world (#3721): bare terrain and water beyond the authored bounds, so that
 * no supported view shows where the world was cut.
 *
 * Owner: regional delivery.
 * Guarantees:
 * - The roots reach beyond the authored bounds by the smaller of two distances, so clear air has
 *   a bound too. The haze length of the world's look, one over its `fog_density`, holds in air
 *   thicker than 0.000136 per metre. In thinner and in clear air the other holds: about 7,330 m
 *   at one-metre blocks, from where on the highest supported view sees the end less than a degree
 *   under the horizon.
 * - Every tile above an end of the tree has all four children, so the roots are covered once.
 * - A tile is as coarse as half its side of distance to the bounds allows, so every tile that
 *   touches them from outside is finest. A finest ring tile is built as any finest tile, from its
 *   own ground and that around it, and carries its mesh only.
 * - A coarser ring tile reads the ground at half its cell and is reduced by one step, so it is what
 *   a parent of finest tiles would be, less the noise finer than two of its columns: octaves of
 *   the terrain, and surface patches, of which the heaviest block stays.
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

/** The highest supported view in blocks, and the angle under the horizon of #3721. */
const VIEW_BLOCKS = 128;
const EDGE_RADIANS = Math.PI / 180;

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

/** The plan as columns `column` blocks apart show it: finer patches go to their heaviest block. */
const seenFrom = (plan: RegionalPlan, column: number): RegionalPlan => ({
  ...plan,
  surfaces: plan.surfaces.map((mix) => {
    if (mix.patchBlocks >= 2 * column) return mix;
    const most = Math.max(...mix.layers.map((layer) => layer.weight));
    const only = mix.layers.findIndex((layer) => layer.weight === most);
    const layers = mix.layers.map((layer, at) => ({ ...layer, weight: at === only ? 1 : 0 }));
    return { ...mix, layers };
  }),
});

export const exteriorOf = (plan: RegionalPlan, context: RegionalContext, fogDensity: number) => {
  const terrain = normalizeTerrain(plan.terrain);
  const { minTx, minTz, maxTx, maxTz, tileBlocks } = terrain;
  const sight = (VIEW_BLOCKS * terrain.blockMeters) / Math.tan(EDGE_RADIANS);
  const reach = Math.min(1 / fogDensity, sight);
  const needed = Math.max(-minTx, maxTx, -minTz, maxTz) + reach / REGION_TILE_METERS;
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
  /** What a tile of `level` reads at `(tx, tz)`: a whole finest tile, or a quarter of a coarser. */
  const slice = (tx: number, tz: number, level = 0): TileSlice => {
    const stride = level ? 2 ** (level - 1) : 1;
    const span = tileBlocks * stride;
    const ground = sample(tx * span, tz * span, stride, plan.ground.shoreBlocks);
    const seen = level ? seenFrom(plan, 2 ** level) : plan;
    return { ...sliceOf(exteriorTile(seen, ground), context), bare: true };
  };
  /** The job of a coarse ring tile, from its four quarters. */
  const jobOf = (level: number, x: number, z: number): RegionalJob => {
    const children = [0, 1, 2, 3].map((at) => {
      const { columns } = slice(2 * x + (at & 1), 2 * z + (at >> 1), level);
      return { columns, lights: [], errorTicks: 0 };
    });
    return { kind: 'parent', level, x, z, children };
  };
  return { rootLevel, roots, split, holds, slice, jobOf };
};

export type Exterior = ReturnType<typeof exteriorOf>;
