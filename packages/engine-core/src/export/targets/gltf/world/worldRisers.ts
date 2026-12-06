import type { WorldProduct } from '../../../../compiler/world/contract';
import type { TerrainMeshBuffers } from './worldBuffer';
import type { ChunkColumnScratch } from './worldColumns';
import { collectMergedCaveAndBasementIntervals, type SolidInterval } from './worldSubCuts';
import { emitGreedySubterraneanCaps } from './worldSubMesh';

export interface RiserDir {
  readonly dx: number;
  readonly dz: number;
  readonly axis: 'x' | 'z';
  readonly sign: 1 | -1;
}

export const RISER_DIRS: readonly RiserDir[] = [
  { dx: 1, dz: 0, axis: 'x', sign: 1 },
  { dx: -1, dz: 0, axis: 'x', sign: -1 },
  { dx: 0, dz: 1, axis: 'z', sign: 1 },
  { dx: 0, dz: -1, axis: 'z', sign: -1 },
];

/** One meshed region (a chunk LOD or the horizon) whose side walls are being emitted. */
export interface RiserGrid {
  readonly product: WorldProduct;
  readonly scratch: ChunkColumnScratch;
  readonly n: number;
  readonly originX: number;
  readonly originZ: number;
  readonly stepM: number;
  /** Real LOD0 mesh step: the column grid the min-wall rule reads the neighbour on. */
  readonly lod0Step: number;
  /** Vertical wall layer: walls are cut on world multiples of it. */
  readonly layerM: number;
  /** Set for a ceil-max pyramid level: every top lies on `layerM` multiples. */
  readonly quantized: boolean;
}

export const subtractInterval = (
  solid: readonly SolidInterval[],
  cut: SolidInterval,
): readonly SolidInterval[] => {
  const out: SolidInterval[] = [];
  for (const [lo, hi] of solid) {
    if (cut[1] <= lo || cut[0] >= hi) {
      out.push([lo, hi]);
      continue;
    }
    if (cut[0] > lo) out.push([lo, cut[0]]);
    if (cut[1] < hi) out.push([cut[1], hi]);
  }
  return out;
};

/** Returns solid column Y intervals between `floor` and `top` after subtracting caves and basements. */
export const columnSolidIntervals = (
  product: WorldProduct,
  wx: number,
  wz: number,
  top: number,
  floor: number,
  stepM = 1,
): readonly SolidInterval[] => {
  let intervals: readonly SolidInterval[] = [[floor, top]];
  const cuts = collectMergedCaveAndBasementIntervals(product, wx, wz, stepM);
  for (const cut of cuts) {
    if (cut[0] < top - 0.5 && cut[1] > cut[0] + 0.5) {
      intervals = subtractInterval(intervals, cut);
    }
  }
  return intervals;
};

/** Emits 2D-greedy-merged vaulted cave floors (+Y) and ceilings (-Y) across all LODs. */
export const emitWatertightCaveCaps = (g: RiserGrid, buf: TerrainMeshBuffers): void => {
  emitGreedySubterraneanCaps(g.product, g.scratch.heights, g.n, g.originX, g.originZ, g.stepM, buf);
};
