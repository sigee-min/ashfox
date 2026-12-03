import type { WorldProduct } from '../../../../compiler/world/contract';
import { pushQuadFlat, type GreedyMeshBuffers } from './worldBuffer';
import { isWetColumn, sampleVoxelColumnWater } from './worldColumns';
import { RISER_DIRS, type RiserDir } from './worldRisers';
import { WATER_BANDS } from './worldSurfaceTable';

/** One chunk's quantized column grid; neighbours outside it resolve from world-level data. */
interface WaterGrid {
  readonly product: WorldProduct;
  readonly heights: Float32Array;
  readonly waterTops: Float32Array;
  readonly n: number;
  readonly originX: number;
  readonly originZ: number;
  readonly stepM: number;
  readonly bands: Int8Array;
  readonly visited: Uint8Array;
}

const columnAt = (
  grid: WaterGrid,
  x: number,
  z: number,
): { readonly height: number; readonly waterLevel: number } => {
  const { n } = grid;
  if (x >= 0 && z >= 0 && x < n && z < n) {
    const idx = z * n + x;
    return { height: grid.heights[idx]!, waterLevel: grid.waterTops[idx]! };
  }
  return sampleVoxelColumnWater(
    grid.product,
    grid.originX + (x + 0.5) * grid.stepM,
    grid.originZ + (z + 0.5) * grid.stepM,
  );
};

// Greedy rects merge only cells on the exact same quantized level and band: never across a step.
const isMatchingWaterCell = (grid: WaterGrid, idx: number, level: number, band: number): boolean =>
  !grid.visited[idx] && grid.bands[idx] === band && grid.waterTops[idx] === level;

const emitWaterfallSheets = (
  product: WorldProduct,
  originX: number,
  originZ: number,
  spanM: number,
  buf: GreedyMeshBuffers,
): void => {
  for (const wf of product.waterfalls) {
    if (
      wf.top[0] < originX ||
      wf.top[0] >= originX + spanM ||
      wf.top[2] < originZ ||
      wf.top[2] >= originZ + spanM
    ) {
      continue;
    }
    // Perpendicular chosen so the quad winding (b-p, b+p, t+p, t-p) faces downstream, like NORMAL.
    const perpX = wf.direction[1] * wf.width * 0.5;
    const perpZ = -wf.direction[0] * wf.width * 0.5;
    const [tx, ty, tz] = wf.top;
    const [bx, by, bz] = wf.bottom;
    const nLen = Math.hypot(wf.direction[0], 0.25, wf.direction[1]) || 1;
    pushQuadFlat(
      buf,
      bx - perpX,
      by,
      bz - perpZ,
      bx + perpX,
      by,
      bz + perpZ,
      tx + perpX,
      ty,
      tz + perpZ,
      tx - perpX,
      ty,
      tz - perpZ,
      wf.direction[0] / nLen,
      0.25 / nLen,
      wf.direction[1] / nLen,
      0,
      0,
      1,
      0,
      1,
      1,
      0,
      1,
      0.95,
      0.95,
      1,
      1,
      0.72,
      0.9,
      0.98,
    );
  }
};

const emitWaterQuad = (
  grid: WaterGrid,
  buf: GreedyMeshBuffers,
  x: number,
  z: number,
  w: number,
  d: number,
  level: number,
  band: number,
): void => {
  const { originX, originZ, stepM } = grid;
  const x0 = originX + x * stepM;
  const x1 = originX + (x + w) * stepM;
  const z0 = originZ + z * stepM;
  const z1 = originZ + (z + d) * stepM;
  pushQuadFlat(
    buf,
    x0,
    level,
    z0,
    x0,
    level,
    z1,
    x1,
    level,
    z1,
    x1,
    level,
    z0,
    0,
    1,
    0,
    0,
    0,
    0,
    1,
    1,
    1,
    1,
    0,
    1,
    1,
    1,
    1,
    WATER_BANDS[band]![0],
    WATER_BANDS[band]![1],
    WATER_BANDS[band]![2],
  );
};

const emitWaterRectAt = (grid: WaterGrid, buf: GreedyMeshBuffers, x: number, z: number): void => {
  const { n, bands, visited } = grid;
  const idx = z * n + x;
  const band = bands[idx]!;
  if (visited[idx] || band < 0) return;
  const level = grid.waterTops[idx]!;
  let w = 1;
  while (x + w < n && isMatchingWaterCell(grid, idx + w, level, band)) w += 1;
  let d = 1;
  for (; z + d < n; d += 1) {
    const rowBase = (z + d) * n + x;
    let ok = true;
    for (let dx = 0; dx < w && ok; dx += 1)
      ok = isMatchingWaterCell(grid, rowBase + dx, level, band);
    if (!ok) break;
  }
  for (let dz = 0; dz < d; dz += 1) visited.fill(1, (z + dz) * n + x, (z + dz) * n + x + w);
  emitWaterQuad(grid, buf, x, z, w, d, level, band);
};

/**
 * Closes the water surface where it steps down: toward a lower water level or a dry column whose
 * terrain top sits below this level. The face spans from the higher of the neighbour's surface and
 * this column's own terrain top (the terrain riser owns everything below it) up to the level.
 */
const emitWaterRiser = (
  grid: WaterGrid,
  buf: GreedyMeshBuffers,
  x: number,
  z: number,
  d: RiserDir,
): void => {
  const idx = z * grid.n + x;
  const level = grid.waterTops[idx]!;
  const nb = columnAt(grid, x + d.dx, z + d.dz);
  const nbTop = isWetColumn(nb.height, nb.waterLevel) ? nb.waterLevel : nb.height;
  const lo = Math.max(nbTop, grid.heights[idx]!);
  if (lo >= level) return;
  const { originX, originZ, stepM } = grid;
  const band = grid.bands[idx]!;
  // Edge line at the shared face, ordered so (a, b, b-top, a-top) winds toward +d.
  const ex = originX + (x + (d.dx > 0 ? 1 : 0)) * stepM;
  const ez = originZ + (z + (d.dz > 0 ? 1 : 0)) * stepM;
  const [ax, az, bx, bz] =
    d.axis === 'x'
      ? d.sign > 0
        ? [ex, ez + stepM, ex, ez]
        : [ex, ez, ex, ez + stepM]
      : d.sign > 0
        ? [ex, ez, ex + stepM, ez]
        : [ex + stepM, ez, ex, ez];
  pushQuadFlat(
    buf,
    ax,
    lo,
    az,
    bx,
    lo,
    bz,
    bx,
    level,
    bz,
    ax,
    level,
    az,
    d.dx,
    0,
    d.dz,
    0,
    0,
    1,
    0,
    1,
    1,
    0,
    1,
    1,
    1,
    1,
    1,
    WATER_BANDS[band]![0],
    WATER_BANDS[band]![1],
    WATER_BANDS[band]![2],
  );
};

const forEachCell = (n: number, visit: (x: number, z: number) => void): void => {
  for (let z = 0; z < n; z += 1) {
    for (let x = 0; x < n; x += 1) visit(x, z);
  }
};

/**
 * Emits greedy-merged depth/foam water surface quads and step risers from quantized columns.
 * `bands` holds each column's band from the column authority (-1 = dry); water is never
 * reclassified here.
 */
export const emitWaterSurfaceFromArrays = (
  product: WorldProduct,
  heights: Float32Array,
  waterTops: Float32Array,
  bands: Int8Array,
  n: number,
  originX: number,
  originZ: number,
  stepM: number,
  visitedScratch?: Uint8Array,
): GreedyMeshBuffers | null => {
  const count = n * n;
  const buf: GreedyMeshBuffers = {
    positions: [],
    normals: [],
    uvs: [],
    colors: [],
    indices: [],
  };
  const visited =
    visitedScratch && visitedScratch.length >= count ? visitedScratch : new Uint8Array(count);
  visited.fill(0, 0, count);
  const grid: WaterGrid = {
    product,
    heights,
    waterTops,
    n,
    originX,
    originZ,
    stepM,
    bands,
    visited,
  };
  forEachCell(n, (x, z) => emitWaterRectAt(grid, buf, x, z));
  forEachCell(n, (x, z) => {
    if (bands[z * n + x]! >= 0) for (const d of RISER_DIRS) emitWaterRiser(grid, buf, x, z, d);
  });
  emitWaterfallSheets(product, originX, originZ, n * stepM, buf);
  return buf.indices.length > 0 ? buf : null;
};
