import type { WorldProduct } from '../../../../compiler/world/contract';
import { TERRAIN_ATLAS_TILES, atlasTileIndex } from './worldAtlas';
import type { TerrainMeshBuffers } from './worldBuffer';
import type { ChunkColumnScratch } from './worldColumns';
import { collectMergedCaveAndBasementIntervals, type SolidInterval } from './worldSubCuts';
import { emitGreedySubterraneanCaps } from './worldSubMesh';
import { STRATA_MID_DEPTH, TERRAIN_SURFACE_STRATA } from './worldSurfaceTable';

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

const subtractInterval = (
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
const columnSolidIntervals = (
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

/** Subtracts outer neighbor solid intervals from a cell column's solid Y spans. */
export const collectExposedRiserSpans = (
  g: RiserGrid,
  wx: number,
  wz: number,
  outerWx: number,
  outerWz: number,
  top: number,
  neighborTop: number,
): readonly SolidInterval[] => {
  const hf = g.product.heightfield;
  const deepFloor = Math.min(
    neighborTop,
    top,
    hf.heightMin - 8,
    hf.seaLevel - 28,
    hf.oceanFloor - 8,
  );
  let exposed = columnSolidIntervals(g.product, wx, wz, top, deepFloor, g.stepM);
  for (const sb of columnSolidIntervals(
    g.product,
    outerWx,
    outerWz,
    neighborTop,
    deepFloor,
    g.stepM,
  )) {
    exposed = subtractInterval(exposed, sb);
  }
  return exposed;
};

/** Top-tile `[topCap, midLayer, deepLayer]` atlas indices and fallback cliff tuple. */
export const STRATA_INDICES: readonly (readonly [number, number, number])[] =
  TERRAIN_ATLAS_TILES.map((tile) => {
    const s = TERRAIN_SURFACE_STRATA[tile];
    return [atlasTileIndex(s.topCap), atlasTileIndex(s.midLayer), atlasTileIndex(s.deepLayer)];
  });
export const FALLBACK_STRATA = STRATA_INDICES[atlasTileIndex('alpine_cliff')]!;

/** Splits a vertical exposed riser interval into top cap, mid strata, and deep rock bands. */
export const buildStrataBandsForSpan = (
  yBot: number,
  yTop: number,
  top: number,
  strata: readonly [number, number, number],
): readonly (readonly [number, number, number])[] => {
  const topCapBot = Math.max(yBot, top - 1);
  const midBot = Math.max(yBot, top - 1 - STRATA_MID_DEPTH);
  const bands: [number, number, number][] = [];
  if (yTop > topCapBot && topCapBot < top) {
    bands.push([topCapBot, yTop, strata[0]]);
  } else if (yTop === top && yTop - yBot >= 1 && yBot < top - 1) {
    bands.push([top - 1, top, strata[0]]);
  }
  const midTop = Math.min(yTop, top - 1);
  if (midTop > midBot) bands.push([midBot, midTop, strata[1]]);
  const deepTop = Math.min(yTop, midBot);
  if (deepTop > yBot) bands.push([yBot, deepTop, strata[2]]);
  return bands.length > 0 ? bands : [[yBot, yTop, strata[0]]];
};

/** Emits 2D-greedy-merged vaulted cave floors (+Y) and ceilings (-Y) across all LODs. */
export const emitWatertightCaveCaps = (g: RiserGrid, buf: TerrainMeshBuffers): void => {
  emitGreedySubterraneanCaps(g.product, g.scratch.heights, g.n, g.originX, g.originZ, g.stepM, buf);
};
