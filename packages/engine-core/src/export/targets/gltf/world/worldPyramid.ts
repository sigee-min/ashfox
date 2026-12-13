import type { WorldProduct } from '../../../../compiler/world/contract';
import {
  ensureChunkColumnScratch,
  PORTAL_OR_SKYLIGHT_FLAG,
  ROAD_CELL_FLAG,
  sampleVoxelColumnWater,
  writeColumnSample,
  type ChunkColumnScratch,
} from './worldColumns';

/**
 * How a coarse region derives its columns from the LOD0 block grid instead of sampling the
 * heightfield again:
 * - `ceilMax` (chunk LOD1+): a cell shows the highest LOD0 block it overlaps, rounded up to a
 *   multiple of `layerM`, so a coarse top is never below the LOD0 top anywhere under it.
 * - `min` (horizon): a cell shows the lowest LOD0 block it overlaps, so the horizon never pokes
 *   above the streamed terrain.
 * For `ceilMax`, a portal or skylight instead rounds its lowest opening column down and draws its
 * material from opening columns at that height. Without an opening, roads use their highest road
 * columns for material selection. Otherwise the chosen height determines the candidates.
 * Within the candidate set, the most frequent atlas slot wins, then the lowest slot index.
 */
export interface RegionDownsample {
  readonly mode: 'ceilMax' | 'min';
  /** Height quantum of `ceilMax` tops and the vertical wall layer of the region. */
  readonly layerM: number;
  /** Nominal LOD0 block step of the world (`computeWorldBaseStep`). */
  readonly baseStepM: number;
}

/** LOD0 column partition of one world axis: every chunk fits whole columns, as LOD0 meshes. */
interface AxisColumns {
  readonly n0: number;
  readonly w0: number;
  readonly count: number;
}

const axisColumns = (hf: WorldProduct['heightfield'], baseStepM: number): AxisColumns => {
  const n0 = Math.max(1, Math.round(hf.chunkSize / baseStepM));
  return { n0, w0: hf.chunkSize / n0, count: hf.chunksPerAxis * n0 };
};

/** Global LOD0 column index containing world coordinate `w` (clamped to the world). */
const columnIndexAt = (hf: WorldProduct['heightfield'], a: AxisColumns, w: number): number => {
  const half = hf.size * 0.5;
  const chunk = Math.max(0, Math.min(hf.chunksPerAxis - 1, Math.floor((w + half) / hf.chunkSize)));
  const local = Math.floor((w + half - chunk * hf.chunkSize) / a.w0 + 1e-9);
  return chunk * a.n0 + Math.max(0, Math.min(a.n0 - 1, local));
};

const columnCentre = (hf: WorldProduct['heightfield'], a: AxisColumns, g: number): number => {
  const chunk = Math.floor(g / a.n0);
  return -hf.size * 0.5 + chunk * hf.chunkSize + ((g % a.n0) + 0.5) * a.w0;
};

/** Per cell, the first and last global LOD0 column its interval overlaps. */
const cellColumnRanges = (
  hf: WorldProduct['heightfield'],
  a: AxisColumns,
  origin: number,
  stepM: number,
  n: number,
): Int32Array => {
  const eps = 1e-6;
  const out = new Int32Array(n * 2);
  for (let j = 0; j < n; j += 1) {
    out[j * 2] = columnIndexAt(hf, a, origin + j * stepM + eps);
    out[j * 2 + 1] = columnIndexAt(hf, a, origin + (j + 1) * stepM - eps);
  }
  return out;
};

interface BaseSamples {
  readonly key: string;
  readonly gx0: number;
  readonly gz0: number;
  readonly width: number;
  readonly scratch: ChunkColumnScratch;
}

// LOD1 and LOD2 of one chunk overlap the same LOD0 columns: the second fill reuses the first.
const lastBase = new WeakMap<WorldProduct, BaseSamples>();

const sampleBaseColumns = (
  product: WorldProduct,
  a: AxisColumns,
  xr: Int32Array,
  zr: Int32Array,
): BaseSamples => {
  const hf = product.heightfield;
  const [gx0, gx1, gz0, gz1] = [xr[0]!, xr[xr.length - 1]!, zr[0]!, zr[zr.length - 1]!];
  const key = `${a.n0}|${gx0}|${gx1}|${gz0}|${gz1}`;
  const hit = lastBase.get(product);
  if (hit?.key === key) return hit;
  const width = gx1 - gx0 + 1;
  const height = gz1 - gz0 + 1;
  const scratch = ensureChunkColumnScratch(null, width * height);
  for (let z = 0; z < height; z += 1) {
    const wz = columnCentre(hf, a, gz0 + z);
    for (let x = 0; x < width; x += 1) {
      writeColumnSample(product, scratch, z * width + x, columnCentre(hf, a, gx0 + x), wz);
    }
  }
  const base = { key, gx0, gz0, width, scratch };
  lastBase.set(product, base);
  return base;
};

const SLOT_COUNT_MAX = 256;
const slotCounts = new Uint16Array(SLOT_COUNT_MAX);

type CellRange = readonly [number, number, number, number];

/** Calls `visit` with the base-scratch index of every LOD0 column in `range`. */
const forEachColumn = (base: BaseSamples, range: CellRange, visit: (i: number) => void): void => {
  const [x0, x1, z0, z1] = range;
  for (let z = z0; z <= z1; z += 1) {
    for (let x = x0; x <= x1; x += 1) visit((z - base.gz0) * base.width + (x - base.gx0));
  }
};

/** Picks the dominant slot among columns at `best` that match any required flag bit. */
const pickTileColumn = (
  base: BaseSamples,
  range: CellRange,
  best: number,
  requiredFlags: number,
): number => {
  const src = base.scratch;
  const chosen: number[] = [];
  forEachColumn(base, range, (i) => {
    if (requiredFlags !== 0 && (src.flags[i]! & requiredFlags) === 0) return;
    if (src.heights[i] !== best) return;
    chosen.push(i);
    slotCounts[src.slots[i]!] = slotCounts[src.slots[i]!]! + 1;
  });
  let pick = chosen[0]!;
  for (const i of chosen) {
    const [s, p] = [src.slots[i]!, src.slots[pick]!];
    if (slotCounts[s]! > slotCounts[p]! || (slotCounts[s] === slotCounts[p] && s < p)) pick = i;
  }
  for (const i of chosen) slotCounts[src.slots[i]!] = 0;
  return pick;
};

const pickDominantWetWaterLevel = (wetLevels: readonly number[]): number => {
  if (wetLevels.length === 0) return -1e6;
  const counts = new Map<number, number>();
  let best = wetLevels[0]!;
  let bestCount = 0;
  for (const level of wetLevels) {
    const count = (counts.get(level) ?? 0) + 1;
    counts.set(level, count);
    if (count > bestCount || (count === bestCount && level > best)) {
      bestCount = count;
      best = level;
    }
  }
  return best;
};

const collectCellStats = (
  base: BaseSamples,
  range: CellRange,
  sign: number,
): {
  best: number;
  roadBest: number;
  openBest: number;
  water: number;
  flag: number;
} => {
  const src = base.scratch;
  let best = NaN;
  let roadBest = NaN;
  let openBest = NaN;
  const wetLevels: number[] = [];
  let flag = 0;
  forEachColumn(base, range, (i) => {
    const h = src.heights[i]!;
    const f = src.flags[i]!;
    if (Number.isNaN(best) || sign * (h - best) > 0) best = h;
    if ((f & PORTAL_OR_SKYLIGHT_FLAG) !== 0 && (Number.isNaN(openBest) || h < openBest)) {
      openBest = h;
    }
    if ((f & ROAD_CELL_FLAG) !== 0 && (Number.isNaN(roadBest) || h > roadBest)) roadBest = h;
    const wt = src.waterTops[i]!;
    if (wt > h + 0.05) wetLevels.push(wt);
    flag |= f;
  });
  return {
    best,
    roadBest,
    openBest,
    water: pickDominantWetWaterLevel(wetLevels),
    flag,
  };
};

const resolveCellHeight = (
  ds: RegionDownsample,
  best: number,
  openBest: number,
  preserveOpen: boolean,
): number => {
  if (preserveOpen) return Math.floor(openBest / ds.layerM + 1e-9) * ds.layerM;
  return ds.mode === 'ceilMax' ? Math.ceil(best / ds.layerM - 1e-9) * ds.layerM : best;
};

/** Reduces one cell's LOD0 columns into `out[cellIdx]` (preserving road surfaces, open portals/skylights, and exact wet lake/sea levels). */
const reduceCell = (
  base: BaseSamples,
  range: CellRange,
  ds: RegionDownsample,
  out: ChunkColumnScratch,
  cellIdx: number,
): void => {
  const src = base.scratch;
  const { best, roadBest, openBest, water, flag } = collectCellStats(
    base,
    range,
    ds.mode === 'ceilMax' ? 1 : -1,
  );
  const preserveOpen = ds.mode === 'ceilMax' && !Number.isNaN(openBest);
  const preserveRoad = ds.mode === 'ceilMax' && !Number.isNaN(roadBest);
  const refH = preserveOpen ? openBest : preserveRoad ? roadBest : best;
  const materialFlags = preserveOpen ? PORTAL_OR_SKYLIGHT_FLAG : preserveRoad ? ROAD_CELL_FLAG : 0;
  const pick = pickTileColumn(base, range, refH, materialFlags);
  const h = resolveCellHeight(ds, best, openBest, preserveOpen);
  out.heights[cellIdx] = h;
  out.biomes[cellIdx] = src.biomes[pick]!;
  out.tiles[cellIdx] = src.tiles[pick]!;
  out.slots[cellIdx] = src.slots[pick]!;
  out.keys[cellIdx] = src.slots[pick]!;
  out.flags[cellIdx] = flag;
  out.waterTops[cellIdx] = water > h + 0.05 ? water : -1e6;
};

/**
 * Fills the `n x n` cells of `stepM` starting at (originX, originZ) from the LOD0 block grid,
 * per `ds`. Every cell reduces the LOD0 columns its interval overlaps, on the column grid each
 * owning chunk meshes LOD0 with, so a coarse cell and the LOD0 blocks under it always agree.
 */
export const fillDownsampledColumnScratch = (
  product: WorldProduct,
  originX: number,
  originZ: number,
  stepM: number,
  n: number,
  ds: RegionDownsample,
  scratch: ChunkColumnScratch,
): void => {
  const hf = product.heightfield;
  const a = axisColumns(hf, ds.baseStepM);
  const xr = cellColumnRanges(hf, a, originX, stepM, n);
  const zr = cellColumnRanges(hf, a, originZ, stepM, n);
  const base = sampleBaseColumns(product, a, xr, zr);
  scratch.seed = base.scratch.seed;
  for (let z = 0; z < n; z += 1) {
    for (let x = 0; x < n; x += 1) {
      const range = [xr[x * 2]!, xr[x * 2 + 1]!, zr[z * 2]!, zr[z * 2 + 1]!] as const;
      reduceCell(base, range, ds, scratch, z * n + x);
    }
  }
};

/** Reduces a single coarse cell's overlapping LOD0 water columns identically to `reduceCell`. */
export const sampleDownsampledWaterColumn = (
  product: WorldProduct,
  cellOriginX: number,
  cellOriginZ: number,
  stepM: number,
  ds: RegionDownsample,
): { readonly height: number; readonly waterLevel: number } => {
  const hf = product.heightfield;
  const a = axisColumns(hf, ds.baseStepM);
  const eps = 1e-6;
  const x0 = columnIndexAt(hf, a, cellOriginX + eps);
  const x1 = columnIndexAt(hf, a, cellOriginX + stepM - eps);
  const z0 = columnIndexAt(hf, a, cellOriginZ + eps);
  const z1 = columnIndexAt(hf, a, cellOriginZ + stepM - eps);
  const sign = ds.mode === 'ceilMax' ? 1 : -1;
  let best = NaN;
  const wetLevels: number[] = [];
  for (let z = z0; z <= z1; z += 1) {
    const wz = columnCentre(hf, a, z);
    for (let x = x0; x <= x1; x += 1) {
      const col = sampleVoxelColumnWater(product, columnCentre(hf, a, x), wz);
      if (Number.isNaN(best) || sign * (col.height - best) > 0) best = col.height;
      if (col.waterLevel > col.height + 0.05) wetLevels.push(col.waterLevel);
    }
  }
  const h = ds.mode === 'ceilMax' ? Math.ceil(best / ds.layerM - 1e-9) * ds.layerM : best;
  const water = pickDominantWetWaterLevel(wetLevels);
  return { height: h, waterLevel: water > h + 0.05 ? water : -1e6 };
};

/** Reuse the terrain reduction's source columns. Water simplifies triangles only after
 * solving physical connectivity on the same lattice as streamed LOD0. */
export const baseWaterColumns = (
  product: WorldProduct,
  ox: number,
  oz: number,
  span: number,
  baseStepM: number,
) => {
  const a = axisColumns(product.heightfield, baseStepM);
  const range = (origin: number) => cellColumnRanges(product.heightfield, a, origin, span, 1);
  const { scratch, width } = sampleBaseColumns(product, a, range(ox), range(oz));
  return { n: width, stepM: span / width, heights: scratch.heights, waterTops: scratch.waterTops };
};
