import type { WorldProduct } from '../../../../compiler/world/contract';
import { pushQuadDepth, pushQuadFlat, pushQuadUv1, type GreedyMeshBuffers } from './worldBuffer';
import { isWetColumn, sampleVoxelColumnWater } from './worldColumns';
import { sampleDownsampledWaterColumn, type RegionDownsample } from './worldPyramid';
import { RISER_DIRS, type RiserDir } from './worldRisers';
import {
  WATER_DROP_THRESHOLD,
  applyBridgeWaterCaps,
  axisSlope,
  bridgeWaterCap,
  createWaterFlowSampler,
  emitWaterfallSheets,
  populateWaterFlowGrid,
  pushClippedDryRiser,
  pushRiserStreams,
  safeQuadNormal,
  solveCornerReach,
  type WaterCellSample,
  type WaterCornerSolution,
  type WaterFlowSampler,
} from './worldWaterFlow';

const CORNER_OFFSETS = [
  [-1, -1],
  [0, -1],
  [-1, 0],
  [0, 0],
] as const;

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
  readonly isRiver: Uint8Array;
  readonly sampler: WaterFlowSampler;
  readonly smoothRivers: boolean;
  readonly downsample?: RegionDownsample;
}

const cellSampleAt = (grid: WaterGrid, x: number, z: number): WaterCellSample => {
  const { n, originX, originZ, stepM } = grid;
  if (x >= 0 && z >= 0 && x < n && z < n) {
    const idx = z * n + x;
    const height = grid.heights[idx]!;
    const waterLevel = grid.waterTops[idx]!;
    return {
      height,
      waterLevel,
      wet: isWetColumn(height, waterLevel),
      isRiver: grid.isRiver[idx] === 1,
      fx: grid.flowX[idx]!,
      fz: grid.flowZ[idx]!,
    };
  }
  const wx = originX + (x + 0.5) * stepM;
  const wz = originZ + (z + 0.5) * stepM;
  const col = grid.downsample
    ? sampleDownsampledWaterColumn(
        grid.product,
        originX + x * stepM,
        originZ + z * stepM,
        stepM,
        grid.downsample,
      )
    : sampleVoxelColumnWater(grid.product, wx, wz);
  if (!isWetColumn(col.height, col.waterLevel)) {
    return {
      height: col.height,
      waterLevel: col.waterLevel,
      wet: false,
      isRiver: false,
      fx: 0,
      fz: 0,
    };
  }
  const isRiver = grid.sampler.isRiverAt(wx, wz);
  const waterLevel = isRiver
    ? bridgeWaterCap(grid.product.bridges, wx, wz, col.height, col.waterLevel)
    : col.waterLevel;
  const [fx, fz] = grid.sampler.sampleAt(wx, wz);
  return { height: col.height, waterLevel, wet: true, isRiver, fx, fz };
};

const isWetCell = (grid: WaterGrid, idx: number): boolean =>
  isWetColumn(grid.heights[idx]!, grid.waterTops[idx]!);

const resolveCornerAt = (
  grid: WaterGrid,
  vx: number,
  vz: number,
  seedIdx: number,
): WaterCornerSolution => {
  const cells = CORNER_OFFSETS.map(([dx, dz]) => cellSampleAt(grid, vx + dx, vz + dz));
  return solveCornerReach(cells, seedIdx, grid.smoothRivers);
};

const sampleCornerHeightInReach = (
  grid: WaterGrid,
  vx: number,
  vz: number,
  refLevel: number,
): number | null => {
  let best = -1;
  let bestDiff = Infinity;
  for (let k = 0; k < 4; k += 1) {
    const [dx, dz] = CORNER_OFFSETS[k]!;
    const c = cellSampleAt(grid, vx + dx, vz + dz);
    if (!c.wet) continue;
    const diff = Math.abs(c.waterLevel - refLevel);
    if (diff < WATER_DROP_THRESHOLD && diff < bestDiff) {
      bestDiff = diff;
      best = k;
    }
  }
  return best >= 0 ? resolveCornerAt(grid, vx, vz, best).y : null;
};

const smoothCornerNormal = (
  grid: WaterGrid,
  vx: number,
  vz: number,
  yC: number,
  refLevel: number,
): readonly [number, number, number] => {
  const dx = axisSlope(
    sampleCornerHeightInReach(grid, vx - 1, vz, refLevel),
    yC,
    sampleCornerHeightInReach(grid, vx + 1, vz, refLevel),
    grid.stepM,
  );
  const dz = axisSlope(
    sampleCornerHeightInReach(grid, vx, vz - 1, refLevel),
    yC,
    sampleCornerHeightInReach(grid, vx, vz + 1, refLevel),
    grid.stepM,
  );
  const len = Math.hypot(-dx, 1, -dz) || 1;
  return [-dx / len, 1 / len, -dz / len];
};

const isCellFlat = (grid: WaterGrid, x: number, z: number): boolean => {
  const idx = z * grid.n + x;
  if (!grid.smoothRivers) return true;
  if (grid.flowKeys[idx] !== 0 || grid.isRiver[idx] === 1) return false;
  const level = grid.waterTops[idx]!;
  return (
    resolveCornerAt(grid, x, z, 3).y === level &&
    resolveCornerAt(grid, x, z + 1, 1).y === level &&
    resolveCornerAt(grid, x + 1, z + 1, 0).y === level &&
    resolveCornerAt(grid, x + 1, z, 2).y === level
  );
};

const isMatchingWaterCell = (
  grid: WaterGrid,
  x: number,
  z: number,
  level: number,
  flowKey: number,
): boolean => {
  const idx = z * grid.n + x;
  return (
    !grid.visited[idx] &&
    isWetCell(grid, idx) &&
    grid.waterTops[idx] === level &&
    grid.flowKeys[idx] === flowKey &&
    isCellFlat(grid, x, z)
  );
};

const cornerWaterDepth = (grid: WaterGrid, vx: number, vz: number, surfaceY: number): number => {
  let wetCount = 0;
  let hasRiver = false;
  let maxBed = -Infinity;
  for (const [dx, dz] of CORNER_OFFSETS) {
    const col = cellSampleAt(grid, vx + dx, vz + dz);
    if (!col.wet) continue;
    wetCount += 1;
    if (col.isRiver) hasRiver = true;
    if (
      col.waterLevel < surfaceY + WATER_DROP_THRESHOLD &&
      col.height < surfaceY &&
      col.height > maxBed
    ) {
      maxBed = col.height;
    }
  }
  if (!hasRiver && wetCount < 4) return 0;
  if (wetCount === 0) return 0;
  const depth = maxBed > -Infinity ? Math.max(0.35, surfaceY - maxBed) : 0.35;
  return Math.max(0.35, wetCount < 4 ? depth * 0.75 : depth);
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
  let [sx, sz] = [0, 0];
  for (let dz = 0; dz < d; dz += 1) {
    const rowBase = (z + dz) * grid.n + x;
    for (let dx = 0; dx < w; dx += 1) {
      sx += grid.flowX[rowBase + dx]!;
      sz += grid.flowZ[rowBase + dx]!;
    }
  }
  const area = w * d;
  return area > 0 ? [sx / area, sz / area] : [0, 0];
};

const emitFlatWaterQuad = (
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

const pushSlopedWaterCell = (
  grid: WaterGrid,
  buf: GreedyMeshBuffers,
  x: number,
  z: number,
): void => {
  const { originX, originZ, stepM } = grid;
  const level = grid.waterTops[z * grid.n + x]!;
  const c00 = resolveCornerAt(grid, x, z, 3);
  const c01 = resolveCornerAt(grid, x, z + 1, 1);
  const c11 = resolveCornerAt(grid, x + 1, z + 1, 0);
  const c10 = resolveCornerAt(grid, x + 1, z, 2);
  const [x0, x1, z0, z1] = [
    originX + x * stepM,
    originX + (x + 1) * stepM,
    originZ + z * stepM,
    originZ + (z + 1) * stepM,
  ];
  const g0 = [stepM * (c01.y - c11.y), stepM * stepM, stepM * (c00.y - c01.y)] as const;
  const g1 = [stepM * (c00.y - c10.y), stepM * stepM, stepM * (c10.y - c11.y)] as const;
  const avgLen = Math.hypot(g0[0] + g1[0], g0[1] + g1[1], g0[2] + g1[2]) || 1;
  const fb = [
    (g0[0] + g1[0]) / avgLen,
    (g0[1] + g1[1]) / avgLen,
    (g0[2] + g1[2]) / avgLen,
  ] as const;
  const base = buf.positions.length / 3;
  buf.positions.push(x0, c00.y, z0, x0, c01.y, z1, x1, c11.y, z1, x1, c10.y, z0);
  buf.normals.push(
    ...safeQuadNormal(smoothCornerNormal(grid, x, z, c00.y, level), fb, g0, g1),
    ...safeQuadNormal(smoothCornerNormal(grid, x, z + 1, c01.y, level), fb, g0, g1),
    ...safeQuadNormal(smoothCornerNormal(grid, x + 1, z + 1, c11.y, level), fb, g0, g1),
    ...safeQuadNormal(smoothCornerNormal(grid, x + 1, z, c10.y, level), fb, g0, g1),
  );
  buf.uvs.push(0, 0, 0, 1, 1, 1, 1, 0);
  for (let i = 0; i < 16; i += 1) buf.colors.push(1);
  buf.indices.push(base, base + 1, base + 2, base, base + 2, base + 3);
  buf.uv1?.push(c00.fx, c00.fz, c01.fx, c01.fz, c11.fx, c11.fz, c10.fx, c10.fz);
  pushQuadDepth(
    buf,
    cornerWaterDepth(grid, x, z, c00.y),
    cornerWaterDepth(grid, x, z + 1, c01.y),
    cornerWaterDepth(grid, x + 1, z + 1, c11.y),
    cornerWaterDepth(grid, x + 1, z, c10.y),
  );
};

const emitWaterRectAt = (grid: WaterGrid, buf: GreedyMeshBuffers, x: number, z: number): void => {
  const { n, visited } = grid;
  const idx = z * n + x;
  if (visited[idx] || !isWetCell(grid, idx)) return;
  if (!isCellFlat(grid, x, z)) {
    visited[idx] = 1;
    pushSlopedWaterCell(grid, buf, x, z);
    return;
  }
  const level = grid.waterTops[idx]!;
  const flowKey = grid.flowKeys[idx]!;
  let w = 1;
  while (x + w < n && isMatchingWaterCell(grid, x + w, z, level, flowKey)) w += 1;
  let d = 1;
  for (; z + d < n; d += 1) {
    let ok = true;
    for (let dx = 0; dx < w && ok; dx += 1) {
      ok = isMatchingWaterCell(grid, x + dx, z + d, level, flowKey);
    }
    if (!ok) break;
  }
  for (let dz = 0; dz < d; dz += 1) visited.fill(1, (z + dz) * n + x, (z + dz) * n + x + w);
  emitFlatWaterQuad(grid, buf, x, z, w, d, level, flowKey);
};

const riserCorners = (
  x: number,
  z: number,
  d: RiserDir,
): readonly [number, number, number, number, number, number] => {
  if (d.axis === 'x') return d.sign > 0 ? [x + 1, z + 1, 0, x + 1, z, 2] : [x, z, 3, x, z + 1, 1];
  return d.sign > 0 ? [x, z + 1, 1, x + 1, z + 1, 0] : [x + 1, z, 2, x, z, 3];
};

const emitWaterRiser = (
  grid: WaterGrid,
  buf: GreedyMeshBuffers,
  x: number,
  z: number,
  d: RiserDir,
): void => {
  const cell = cellSampleAt(grid, x, z);
  const nb = cellSampleAt(grid, x + d.dx, z + d.dz);
  if (nb.wet) {
    const gentleRiver = grid.smoothRivers && (cell.isRiver || nb.isRiver);
    const skip = gentleRiver
      ? cell.waterLevel - nb.waterLevel < WATER_DROP_THRESHOLD
      : nb.waterLevel >= cell.waterLevel;
    if (skip) return;
  }
  const [vxA, vzA, seedA, vxB, vzB, seedB] = riserCorners(x, z, d);
  const hiA = resolveCornerAt(grid, vxA, vzA, seedA).y;
  const hiB = resolveCornerAt(grid, vxB, vzB, seedB).y;
  const [ax, az, bx, bz] = [
    grid.originX + vxA * grid.stepM,
    grid.originZ + vzA * grid.stepM,
    grid.originX + vxB * grid.stepM,
    grid.originZ + vzB * grid.stepM,
  ];
  if (!nb.wet) {
    if (!cell.isRiver) {
      pushClippedDryRiser(buf, d, ax, az, bx, bz, Math.max(nb.height, cell.height), hiA, hiB);
    }
    return;
  }
  const flip = d.axis === 'x' ? 1 : 2;
  const loA = Math.min(hiA, Math.max(resolveCornerAt(grid, vxA, vzA, seedA ^ flip).y, cell.height));
  const loB = Math.min(hiB, Math.max(resolveCornerAt(grid, vxB, vzB, seedB ^ flip).y, cell.height));
  if (loA >= hiA - 1e-5 && loB >= hiB - 1e-5) return;
  pushRiserStreams(buf, [ax, loA, az, bx, loB, bz, hiB, hiA], [d.dx, 0, d.dz]);
};

const emitAllWaterQuads = (grid: WaterGrid, buf: GreedyMeshBuffers): void => {
  for (let z = 0; z < grid.n; z += 1) {
    for (let x = 0; x < grid.n; x += 1) emitWaterRectAt(grid, buf, x, z);
  }
  for (let z = 0; z < grid.n; z += 1) {
    for (let x = 0; x < grid.n; x += 1) {
      if (!isWetCell(grid, z * grid.n + x)) continue;
      for (const d of RISER_DIRS) emitWaterRiser(grid, buf, x, z, d);
    }
  }
};

const createWaterMeshBuffers = (): GreedyMeshBuffers => ({
  positions: [],
  normals: [],
  uvs: [],
  uv1: [],
  depth: [],
  colors: [],
  indices: [],
});

/** Emits continuous sloped river ribbons (or discrete stepped slabs when `smoothRivers` is false). */
export const emitWaterSurfaceFromArrays = (
  product: WorldProduct,
  heights: Float32Array,
  waterTops: Float32Array,
  n: number,
  originX: number,
  originZ: number,
  stepM: number,
  visitedScratch?: Uint8Array,
  smoothRivers = true,
  downsample?: RegionDownsample,
): GreedyMeshBuffers | null => {
  const count = n * n;
  const buf = createWaterMeshBuffers();
  const visited =
    visitedScratch && visitedScratch.length >= count ? visitedScratch : new Uint8Array(count);
  visited.fill(0, 0, count);
  const sampler = createWaterFlowSampler(product);
  const { flowKeys, flowX, flowZ, isRiver } = populateWaterFlowGrid(
    heights,
    waterTops,
    n,
    originX,
    originZ,
    stepM,
    sampler,
  );
  const grid: WaterGrid = {
    product,
    heights,
    waterTops: applyBridgeWaterCaps(
      product.bridges,
      heights,
      waterTops,
      isRiver,
      n,
      originX,
      originZ,
      stepM,
    ),
    n,
    originX,
    originZ,
    stepM,
    visited,
    flowKeys,
    flowX,
    flowZ,
    isRiver,
    sampler,
    smoothRivers,
    downsample,
  };
  emitAllWaterQuads(grid, buf);
  emitWaterfallSheets(product, originX, originZ, n * stepM, buf);
  return buf.indices.length > 0 ? buf : null;
};
