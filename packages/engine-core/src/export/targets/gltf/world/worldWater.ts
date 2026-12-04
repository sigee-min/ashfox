import type { WorldProduct } from '../../../../compiler/world/contract';
import { pushQuadDepth, pushQuadFlat, pushQuadUv1, type GreedyMeshBuffers } from './worldBuffer';
import { isWetColumn, sampleVoxelColumnWater } from './worldColumns';
import { RISER_DIRS, type RiserDir } from './worldRisers';
import { createWaterFlowSampler, quantizeWaterFlowKey } from './worldWaterFlow';

/** One chunk's quantized column grid; neighbours outside it resolve from world-level data. */
interface WaterGrid {
  readonly product: WorldProduct;
  readonly heights: Float32Array;
  readonly waterTops: Float32Array;
  readonly n: number;
  readonly originX: number;
  readonly originZ: number;
  readonly stepM: number;
  readonly visited: Uint8Array;
  readonly flowKeys: Int16Array;
  readonly flowX: Float32Array;
  readonly flowZ: Float32Array;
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

const isWetCell = (grid: WaterGrid, idx: number): boolean =>
  isWetColumn(grid.heights[idx]!, grid.waterTops[idx]!);

// Greedy rects merge only wet cells on the exact same quantized level and flow heading bin:
// never across a step or between still lakes and flowing river reaches.
const isMatchingWaterCell = (
  grid: WaterGrid,
  idx: number,
  level: number,
  flowKey: number,
): boolean =>
  !grid.visited[idx] &&
  isWetCell(grid, idx) &&
  grid.waterTops[idx] === level &&
  grid.flowKeys[idx] === flowKey;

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
      1,
      1,
      1,
      1,
      1,
      1,
      1,
    );
    pushQuadUv1(buf, 0, -1);
    pushQuadDepth(buf, 0.05, 0.05, 0.25, 0.25);
  }
};

const cornerWaterDepth = (grid: WaterGrid, vx: number, vz: number, level: number): number => {
  let maxBed = -Infinity;
  for (const [dx, dz] of [
    [-1, -1],
    [0, -1],
    [-1, 0],
    [0, 0],
  ] as const) {
    const col = columnAt(grid, vx + dx, vz + dz);
    if (!isWetColumn(col.height, col.waterLevel) || col.height >= level) return 0;
    if (col.height > maxBed) maxBed = col.height;
  }
  return maxBed > -Infinity ? Math.max(0.05, level - maxBed) : 0;
};

const resolveQuadFlow = (
  grid: WaterGrid,
  x: number,
  z: number,
  w: number,
  d: number,
  flowKey: number,
): readonly [number, number] => {
  if (flowKey === 0) return [0, 0];
  let sx = 0;
  let sz = 0;
  for (let dz = 0; dz < d; dz += 1) {
    const rowBase = (z + dz) * grid.n + x;
    for (let dx = 0; dx < w; dx += 1) {
      sx += grid.flowX[rowBase + dx]!;
      sz += grid.flowZ[rowBase + dx]!;
    }
  }
  const len = Math.hypot(sx, sz);
  return len > 1e-6 ? [sx / len, sz / len] : [0, 0];
};

const emitWaterQuad = (
  grid: WaterGrid,
  buf: GreedyMeshBuffers,
  x: number,
  z: number,
  w: number,
  d: number,
  level: number,
  flowKey: number,
): void => {
  const { originX, originZ, stepM } = grid;
  const x0 = originX + x * stepM;
  const x1 = originX + (x + w) * stepM;
  const z0 = originZ + z * stepM;
  const z1 = originZ + (z + d) * stepM;
  const [fx, fz] = resolveQuadFlow(grid, x, z, w, d, flowKey);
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
    1,
    1,
    1,
  );
  pushQuadUv1(buf, fx, fz);
  pushQuadDepth(
    buf,
    cornerWaterDepth(grid, x, z, level),
    cornerWaterDepth(grid, x, z + d, level),
    cornerWaterDepth(grid, x + w, z + d, level),
    cornerWaterDepth(grid, x + w, z, level),
  );
};

const emitWaterRectAt = (grid: WaterGrid, buf: GreedyMeshBuffers, x: number, z: number): void => {
  const { n, visited } = grid;
  const idx = z * n + x;
  if (visited[idx] || !isWetCell(grid, idx)) return;
  const level = grid.waterTops[idx]!;
  const flowKey = grid.flowKeys[idx]!;
  let w = 1;
  while (x + w < n && isMatchingWaterCell(grid, idx + w, level, flowKey)) w += 1;
  let d = 1;
  for (; z + d < n; d += 1) {
    const rowBase = (z + d) * n + x;
    let ok = true;
    for (let dx = 0; dx < w && ok; dx += 1)
      ok = isMatchingWaterCell(grid, rowBase + dx, level, flowKey);
    if (!ok) break;
  }
  for (let dz = 0; dz < d; dz += 1) visited.fill(1, (z + dz) * n + x, (z + dz) * n + x + w);
  emitWaterQuad(grid, buf, x, z, w, d, level, flowKey);
};

/**
 * Closes the water surface where it steps down: toward a lower water level or a dry column whose
 * terrain top sits below this level. The face spans from the higher of the neighbour's surface and
 * this column's own terrain top (the terrain riser owns everything below it) up to the level.
 */
const riserEdge = (grid: WaterGrid, x: number, z: number, d: RiserDir) => {
  const { originX, originZ, stepM } = grid;
  const ex = originX + (x + (d.dx > 0 ? 1 : 0)) * stepM;
  const ez = originZ + (z + (d.dz > 0 ? 1 : 0)) * stepM;
  if (d.axis === 'x') return d.sign > 0 ? [ex, ez + stepM, ex, ez] : [ex, ez, ex, ez + stepM];
  return d.sign > 0 ? [ex, ez, ex + stepM, ez] : [ex + stepM, ez, ex, ez];
};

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
  const [ax, az, bx, bz] = riserEdge(grid, x, z, d) as [number, number, number, number];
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
    1,
    1,
    1,
  );
  pushQuadUv1(buf, 0, -1);
  pushQuadDepth(buf, 0.05, 0.05, 0.25, 0.25);
};

const forEachCell = (n: number, visit: (x: number, z: number) => void): void => {
  for (let z = 0; z < n; z += 1) {
    for (let x = 0; x < n; x += 1) visit(x, z);
  }
};

const populateWaterFlowGrid = (
  product: WorldProduct,
  heights: Float32Array,
  waterTops: Float32Array,
  n: number,
  originX: number,
  originZ: number,
  stepM: number,
): {
  readonly flowKeys: Int16Array;
  readonly flowX: Float32Array;
  readonly flowZ: Float32Array;
} => {
  const count = n * n;
  const flowKeys = new Int16Array(count);
  const flowX = new Float32Array(count);
  const flowZ = new Float32Array(count);
  const sampler = createWaterFlowSampler(product);
  for (let z = 0; z < n; z += 1) {
    const wz = originZ + (z + 0.5) * stepM;
    const row = z * n;
    for (let x = 0; x < n; x += 1) {
      const idx = row + x;
      if (!isWetColumn(heights[idx]!, waterTops[idx]!)) continue;
      const [fx, fz] = sampler.sampleAt(originX + (x + 0.5) * stepM, wz);
      flowX[idx] = fx;
      flowZ[idx] = fz;
      flowKeys[idx] = quantizeWaterFlowKey(fx, fz);
    }
  }
  return { flowKeys, flowX, flowZ };
};

/** Emits greedy-merged water surface quads and step risers from quantized columns. */
export const emitWaterSurfaceFromArrays = (
  product: WorldProduct,
  heights: Float32Array,
  waterTops: Float32Array,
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
    uv1: [],
    depth: [],
    colors: [],
    indices: [],
  };
  const visited =
    visitedScratch && visitedScratch.length >= count ? visitedScratch : new Uint8Array(count);
  visited.fill(0, 0, count);
  const { flowKeys, flowX, flowZ } = populateWaterFlowGrid(
    product,
    heights,
    waterTops,
    n,
    originX,
    originZ,
    stepM,
  );
  const grid: WaterGrid = {
    product,
    heights,
    waterTops,
    n,
    originX,
    originZ,
    stepM,
    visited,
    flowKeys,
    flowX,
    flowZ,
  };
  forEachCell(n, (x, z) => emitWaterRectAt(grid, buf, x, z));
  forEachCell(n, (x, z) => {
    if (isWetCell(grid, z * n + x)) for (const d of RISER_DIRS) emitWaterRiser(grid, buf, x, z, d);
  });
  emitWaterfallSheets(product, originX, originZ, n * stepM, buf);
  return buf.indices.length > 0 ? buf : null;
};
