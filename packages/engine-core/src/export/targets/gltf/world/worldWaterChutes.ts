import type { WorldProduct } from '../../../../compiler/world/contract';
import { pushQuadFlat, type GreedyMeshBuffers } from './worldBuffer';
import { isWetColumn, sampleVoxelColumnWater } from './worldColumns';
import { sampleDownsampledWaterColumn, type RegionDownsample } from './worldPyramid';
import { RISER_DIRS, type RiserDir } from './worldRisers';
import { pushMergedCascadeManifold, type CascadeImpactSegment } from './worldWaterCasc';
import {
  CASCADE_MIN_DROP_M,
  WATER_DROP_THRESHOLD,
  applyBridgeWaterCaps,
  bridgeWaterCap,
  createWaterFlowSampler,
  populateWaterFlowGrid,
  solveCornerReach,
  type WaterCellSample,
  type WaterCornerSolution,
  type WaterFlowSampler,
} from './worldWaterFlow';

const WATER_UV_METRES = 8;
const RIVER_BANK_TUCK_M = 0.25;
const CORNER_OFFSETS = [
  [-1, -1],
  [0, -1],
  [-1, 0],
  [0, 0],
] as const;

export interface WaterGrid {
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

export const buildWaterGrid = (
  product: WorldProduct,
  heights: Float32Array,
  waterTops: Float32Array,
  n: number,
  originX: number,
  originZ: number,
  stepM: number,
  visited: Uint8Array,
  smoothRivers: boolean,
  downsample?: RegionDownsample,
): WaterGrid => {
  const sampler = createWaterFlowSampler(product);
  const { flowKeys, flowX, flowZ, isRiver } = populateWaterFlowGrid(
    heights,
    waterTops,
    n,
    originX,
    originZ,
    stepM,
    sampler,
    product.waterfalls,
  );
  return {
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
};

export const isWetCell = (grid: WaterGrid, idx: number): boolean =>
  isWetColumn(grid.heights[idx]!, grid.waterTops[idx]!);

export const cellSampleAt = (grid: WaterGrid, x: number, z: number): WaterCellSample => {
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

export const resolveCornerAt = (
  grid: WaterGrid,
  vx: number,
  vz: number,
  seedIdx: number,
): WaterCornerSolution => {
  const cells = CORNER_OFFSETS.map(([dx, dz]) => cellSampleAt(grid, vx + dx, vz + dz));
  return solveCornerReach(cells, seedIdx, grid.smoothRivers);
};

/** Averages downstream flow `(fx, fz)` over a flat merged quad `[x..x+w, z..z+d]`. */
export const resolveQuadFlowMean = (
  flowX: Float32Array,
  flowZ: Float32Array,
  n: number,
  x: number,
  z: number,
  w: number,
  d: number,
  flowKey: number,
): readonly [number, number] => {
  if (flowKey === 0) return [0, 0];
  let [sx, sz] = [0, 0];
  for (let dz = 0; dz < d; dz += 1) {
    const rowBase = (z + dz) * n + x;
    for (let dx = 0; dx < w; dx += 1) {
      sx += flowX[rowBase + dx]!;
      sz += flowZ[rowBase + dx]!;
    }
  }
  const area = w * d;
  return area > 0 ? [sx / area, sz / area] : [0, 0];
};

export const depthsMatchBathymetry = (seedDepth: number, candDepth: number): boolean =>
  (seedDepth >= 3.5 && candDepth >= 3.5) || Math.abs(seedDepth - candDepth) <= 0.15;

/** Emits an upward-facing flat water quad `[x0..x1, z0..z1]` with continuous world-meter UVs. */
export const pushFlatWaterQuadVerts = (
  buf: GreedyMeshBuffers,
  x0: number,
  z0: number,
  x1: number,
  z1: number,
  level: number,
): void => {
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
    x0 / WATER_UV_METRES,
    z0 / WATER_UV_METRES,
    x0 / WATER_UV_METRES,
    z1 / WATER_UV_METRES,
    x1 / WATER_UV_METRES,
    z1 / WATER_UV_METRES,
    x1 / WATER_UV_METRES,
    z0 / WATER_UV_METRES,
    1,
    1,
    1,
    1,
    1,
    1,
    1,
  );
};

export const waterRiserCorners = (
  x: number,
  z: number,
  axis: 'x' | 'z',
  sign: number,
): readonly [number, number, number, number, number, number] =>
  axis === 'x'
    ? sign > 0
      ? [x + 1, z + 1, 0, x + 1, z, 2]
      : [x, z, 3, x, z + 1, 1]
    : sign > 0
      ? [x, z + 1, 1, x + 1, z + 1, 0]
      : [x + 1, z, 2, x, z, 3];

const shouldTuckBank = (
  heights: Float32Array,
  waterTops: Float32Array,
  n: number,
  nx: number,
  nz: number,
  level: number,
): boolean => {
  if (nx < 0 || nz < 0 || nx >= n || nz >= n) return false;
  const idx = nz * n + nx;
  return !isWetColumn(heights[idx]!, waterTops[idx]!) && heights[idx]! >= level - 0.05;
};

/** Computes `[x-, x+, z-, z+]` bank-tuck offsets (`0.25m` max) into adjacent dry risers. */
export const computeRiverBankTuck = (
  heights: Float32Array,
  waterTops: Float32Array,
  isRiver: Uint8Array,
  n: number,
  stepM: number,
  x: number,
  z: number,
  level: number,
): readonly [number, number, number, number] => {
  if (isRiver[z * n + x] !== 1) return [0, 0, 0, 0];
  const t = Math.min(RIVER_BANK_TUCK_M, stepM * 0.45);
  return [
    shouldTuckBank(heights, waterTops, n, x - 1, z, level) ? t : 0,
    shouldTuckBank(heights, waterTops, n, x + 1, z, level) ? t : 0,
    shouldTuckBank(heights, waterTops, n, x, z - 1, level) ? t : 0,
    shouldTuckBank(heights, waterTops, n, x, z + 1, level) ? t : 0,
  ];
};

interface CascadeEdgeDrop {
  readonly hi: number;
  readonly lo: number;
  readonly mergeable: boolean;
}

const probeCascadeEdgeDrop = (
  grid: WaterGrid,
  x: number,
  z: number,
  d: RiserDir,
): CascadeEdgeDrop | null => {
  const cell = cellSampleAt(grid, x, z);
  if (!cell.wet) return null;
  const nb = cellSampleAt(grid, x + d.dx, z + d.dz);
  if (!nb.wet) return null;
  const gentleRiver = grid.smoothRivers && (cell.isRiver || nb.isRiver);
  if (gentleRiver && cell.waterLevel - nb.waterLevel < WATER_DROP_THRESHOLD) return null;
  if (!gentleRiver && nb.waterLevel >= cell.waterLevel) return null;
  const [vxA, vzA, seedA, vxB, vzB, seedB] = waterRiserCorners(x, z, d.axis, d.sign);
  const [hiA, hiB] = [
    resolveCornerAt(grid, vxA, vzA, seedA).y,
    resolveCornerAt(grid, vxB, vzB, seedB).y,
  ];
  const flip = d.axis === 'x' ? 1 : 2;
  const loA = Math.min(hiA, Math.max(resolveCornerAt(grid, vxA, vzA, seedA ^ flip).y, cell.height));
  const loB = Math.min(hiB, Math.max(resolveCornerAt(grid, vxB, vzB, seedB ^ flip).y, cell.height));
  if (Math.max(hiA - loA, hiB - loB) < CASCADE_MIN_DROP_M) return null;
  return {
    hi: (hiA + hiB) * 0.5,
    lo: (loA + loB) * 0.5,
    mergeable: Math.abs(hiA - hiB) <= 0.35 && Math.abs(loA - loB) <= 0.35,
  };
};

const hasMatchingNeighborDrop = (
  grid: WaterGrid,
  x: number,
  z: number,
  d: RiserDir,
  hi: number,
  lo: number,
): boolean => {
  const edge = probeCascadeEdgeDrop(grid, x, z, d);
  return Boolean(edge && Math.abs(edge.hi - hi) <= 0.25 && Math.abs(edge.lo - lo) <= 0.25);
};

const runEndpointsForDir = (
  grid: WaterGrid,
  d: RiserDir,
  fixed: number,
  uStart: number,
  uEnd: number,
) => {
  const { originX, originZ, stepM } = grid;
  if (d.axis === 'x') {
    const faceX = originX + (fixed + (d.sign > 0 ? 1 : 0)) * stepM;
    const [z0, z1] = [originZ + uStart * stepM, originZ + uEnd * stepM];
    return d.sign > 0
      ? {
          ax: faceX,
          az: z1,
          bx: faceX,
          bz: z0,
          leftPt: [fixed, uEnd] as const,
          rightPt: [fixed, uStart - 1] as const,
        }
      : {
          ax: faceX,
          az: z0,
          bx: faceX,
          bz: z1,
          leftPt: [fixed, uStart - 1] as const,
          rightPt: [fixed, uEnd] as const,
        };
  }
  const faceZ = originZ + (fixed + (d.sign > 0 ? 1 : 0)) * stepM;
  const [x0, x1] = [originX + uStart * stepM, originX + uEnd * stepM];
  return d.sign > 0
    ? {
        ax: x0,
        az: faceZ,
        bx: x1,
        bz: faceZ,
        leftPt: [uStart - 1, fixed] as const,
        rightPt: [uEnd, fixed] as const,
      }
    : {
        ax: x1,
        az: faceZ,
        bx: x0,
        bz: faceZ,
        leftPt: [uEnd, fixed] as const,
        rightPt: [uStart - 1, fixed] as const,
      };
};

const extendCascadeRunEnd = (
  grid: WaterGrid,
  d: RiserDir,
  fixed: number,
  uStart: number,
  seed: CascadeEdgeDrop,
): number => {
  if (!seed.mergeable) return uStart + 1;
  let uEnd = uStart + 1;
  while (uEnd < grid.n) {
    const [nx, nz] = d.axis === 'x' ? [fixed, uEnd] : [uEnd, fixed];
    const next = probeCascadeEdgeDrop(grid, nx, nz, d);
    if (
      !next ||
      !next.mergeable ||
      Math.abs(next.hi - seed.hi) > 0.25 ||
      Math.abs(next.lo - seed.lo) > 0.25
    ) {
      break;
    }
    uEnd += 1;
  }
  return uEnd;
};

const emitCascadeRunsOnSlice = (
  grid: WaterGrid,
  buf: GreedyMeshBuffers,
  impacts: CascadeImpactSegment[],
  handledMask: Uint8Array,
  d: RiserDir,
  bit: number,
  fixed: number,
): void => {
  let u = 0;
  while (u < grid.n) {
    const [x, z] = d.axis === 'x' ? [fixed, u] : [u, fixed];
    const seed = probeCascadeEdgeDrop(grid, x, z, d);
    if (!seed) {
      u += 1;
      continue;
    }
    const uEnd = extendCascadeRunEnd(grid, d, fixed, u, seed);
    for (let k = u; k < uEnd; k += 1) {
      const [kx, kz] = d.axis === 'x' ? [fixed, k] : [k, fixed];
      handledMask[kz * grid.n + kx]! |= bit;
    }
    const ep = runEndpointsForDir(grid, d, fixed, u, uEnd);
    const leftCheek = !hasMatchingNeighborDrop(
      grid,
      ep.leftPt[0],
      ep.leftPt[1],
      d,
      seed.hi,
      seed.lo,
    );
    const rightCheek = !hasMatchingNeighborDrop(
      grid,
      ep.rightPt[0],
      ep.rightPt[1],
      d,
      seed.hi,
      seed.lo,
    );
    pushMergedCascadeManifold(
      buf,
      ep.ax,
      ep.az,
      ep.bx,
      ep.bz,
      seed.lo,
      seed.hi,
      d.dx,
      d.dz,
      leftCheek,
      rightCheek,
      impacts,
    );
    u = uEnd;
  }
};

/** Greedily merges contiguous cliff-edge drop cells into watertight parabolic cascade manifolds. */
export const emitGreedyCascadeRuns = (
  grid: WaterGrid,
  buf: GreedyMeshBuffers,
  impacts: CascadeImpactSegment[],
  handledMask: Uint8Array,
): void => {
  for (let dIdx = 0; dIdx < RISER_DIRS.length; dIdx += 1) {
    const d = RISER_DIRS[dIdx]!;
    const bit = 1 << dIdx;
    for (let fixed = 0; fixed < grid.n; fixed += 1) {
      emitCascadeRunsOnSlice(grid, buf, impacts, handledMask, d, bit, fixed);
    }
  }
};
