import type { WorldProduct } from '../../../../compiler/world/contract';
import { pushQuadDepth, type GreedyMeshBuffers } from './worldBuffer';
import type { RegionDownsample } from './worldPyramid';
import { RISER_DIRS, type RiserDir } from './worldRisers';
import {
  emitWaterfallChutes,
  pushImpactCascadeQuad,
  pushMergedCascadeManifold,
  type CascadeImpactSegment,
} from './worldWaterCasc';
import {
  buildWaterGrid,
  cellSampleAt,
  createCornerTable,
  isWetCell,
  resolveSharedCorner,
  waterRiserCorners,
  type CornerTable,
  type SolvedCorner,
  type WaterGrid,
} from './worldWaterChutes';
import { emitCoarseDeepWaterBlocks, isCellInCoarseBlock } from './worldWaterCoarse';
import {
  CASCADE_MIN_DROP_M,
  WATER_DROP_THRESHOLD,
  pushClippedDryRiser,
  pushWaterRiserQuad,
  safeQuadNormal,
} from './worldWaterFlow';

const WATER_UV_METRES = 8;

interface CascadeEdgeDrop {
  readonly hiA: number;
  readonly hiB: number;
  readonly loA: number;
  readonly loB: number;
  readonly cA: SolvedCorner;
  readonly cB: SolvedCorner;
  readonly mergeable: boolean;
}

const probeCascadeEdgeDrop = (
  grid: WaterGrid,
  table: CornerTable,
  x: number,
  z: number,
  d: RiserDir,
): CascadeEdgeDrop | null => {
  const cell = cellSampleAt(grid, x, z);
  const nb = cellSampleAt(grid, x + d.dx, z + d.dz);
  if (!cell.wet || !nb.wet) return null;
  const gentleRiver = grid.smoothRivers && (cell.isRiver || nb.isRiver);
  if (gentleRiver && cell.waterLevel - nb.waterLevel < WATER_DROP_THRESHOLD) return null;
  if (!gentleRiver && nb.waterLevel >= cell.waterLevel) return null;
  const [vxA, vzA, seedA, vxB, vzB, seedB] = waterRiserCorners(x, z, d.axis, d.sign);
  const [cA, cB] = [
    resolveSharedCorner(grid, table, vxA, vzA, seedA),
    resolveSharedCorner(grid, table, vxB, vzB, seedB),
  ];
  const flip = d.axis === 'x' ? 1 : 2;
  const loA = Math.min(
    cA.y,
    Math.max(resolveSharedCorner(grid, table, vxA, vzA, seedA ^ flip).y, nb.height),
  );
  const loB = Math.min(
    cB.y,
    Math.max(resolveSharedCorner(grid, table, vxB, vzB, seedB ^ flip).y, nb.height),
  );
  const dropOk =
    cell.waterLevel - nb.waterLevel >= WATER_DROP_THRESHOLD ||
    Math.max(cA.y - loA, cB.y - loB) >= CASCADE_MIN_DROP_M;
  if (!dropOk || (cA.y - loA <= 0.15 && cB.y - loB <= 0.15)) return null;
  return {
    hiA: cA.y,
    hiB: cB.y,
    loA,
    loB,
    cA,
    cB,
    mergeable: Math.abs(cA.y - cB.y) <= 1e-4 && Math.abs(loA - loB) <= 1e-4,
  };
};

const hasMatchingNeighborDrop = (
  grid: WaterGrid,
  table: CornerTable,
  x: number,
  z: number,
  d: RiserDir,
  seed: CascadeEdgeDrop,
): boolean => {
  const edge = probeCascadeEdgeDrop(grid, table, x, z, d);
  return Boolean(
    edge &&
    Math.abs((edge.hiA + edge.hiB) * 0.5 - (seed.hiA + seed.hiB) * 0.5) <= 0.25 &&
    Math.abs((edge.loA + edge.loB) * 0.5 - (seed.loA + seed.loB) * 0.5) <= 0.25,
  );
};

const runNeighborPoints = (d: RiserDir, fixed: number, uStart: number, uEnd: number) =>
  d.axis === 'x'
    ? d.sign > 0
      ? { leftPt: [fixed, uEnd] as const, rightPt: [fixed, uStart - 1] as const }
      : { leftPt: [fixed, uStart - 1] as const, rightPt: [fixed, uEnd] as const }
    : d.sign > 0
      ? { leftPt: [uStart - 1, fixed] as const, rightPt: [uEnd, fixed] as const }
      : { leftPt: [uEnd, fixed] as const, rightPt: [uStart - 1, fixed] as const };

const extendCascadeRunEnd = (
  grid: WaterGrid,
  table: CornerTable,
  d: RiserDir,
  fixed: number,
  uStart: number,
  seed: CascadeEdgeDrop,
): { readonly uEnd: number; readonly endDrop: CascadeEdgeDrop } => {
  if (!seed.mergeable) return { uEnd: uStart + 1, endDrop: seed };
  let uEnd = uStart + 1;
  let endDrop = seed;
  while (uEnd < grid.n) {
    const [nx, nz] = d.axis === 'x' ? [fixed, uEnd] : [uEnd, fixed];
    const next = probeCascadeEdgeDrop(grid, table, nx, nz, d);
    if (
      !next ||
      !next.mergeable ||
      Math.abs(next.hiA - seed.hiA) > 1e-4 ||
      Math.abs(next.loA - seed.loA) > 1e-4
    ) {
      break;
    }
    endDrop = next;
    uEnd += 1;
  }
  return { uEnd, endDrop };
};

const emitSingleCascadeRun = (
  grid: WaterGrid,
  table: CornerTable,
  buf: GreedyMeshBuffers,
  impacts: CascadeImpactSegment[],
  d: RiserDir,
  fixed: number,
  uStart: number,
  uEnd: number,
  seed: CascadeEdgeDrop,
  endDrop: CascadeEdgeDrop,
): void => {
  const ep = runNeighborPoints(d, fixed, uStart, uEnd);
  const reverse = (d.axis === 'x' && d.sign > 0) || (d.axis === 'z' && d.sign < 0);
  const startCorner = reverse ? endDrop.cA : seed.cA;
  const endCorner = reverse ? seed.cB : endDrop.cB;
  const leftCheek = !hasMatchingNeighborDrop(grid, table, ep.leftPt[0], ep.leftPt[1], d, seed);
  const rightCheek = !hasMatchingNeighborDrop(grid, table, ep.rightPt[0], ep.rightPt[1], d, seed);
  pushMergedCascadeManifold(
    buf,
    {
      ax: startCorner.px,
      az: startCorner.pz,
      bx: endCorner.px,
      bz: endCorner.pz,
      loA: reverse ? endDrop.loA : seed.loA,
      loB: reverse ? seed.loB : endDrop.loB,
      hiA: reverse ? endDrop.hiA : seed.hiA,
      hiB: reverse ? seed.hiB : endDrop.hiB,
      dirX: d.dx,
      dirZ: d.dz,
      leftCheek,
      rightCheek,
      leftTuck: startCorner.tuckX === 0 && startCorner.tuckZ === 0,
      rightTuck: endCorner.tuckX === 0 && endCorner.tuckZ === 0,
    },
    impacts,
  );
};

const emitCascadeRunsOnSlice = (
  grid: WaterGrid,
  table: CornerTable,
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
    const seed = probeCascadeEdgeDrop(grid, table, x, z, d);
    if (!seed) {
      u += 1;
      continue;
    }
    const { uEnd, endDrop } = extendCascadeRunEnd(grid, table, d, fixed, u, seed);
    for (let k = u; k < uEnd; k += 1) {
      const [kx, kz] = d.axis === 'x' ? [fixed, k] : [k, fixed];
      handledMask[kz * grid.n + kx]! |= bit;
    }
    emitSingleCascadeRun(grid, table, buf, impacts, d, fixed, u, uEnd, seed, endDrop);
    u = uEnd;
  }
};

const emitGreedyCascadeRuns = (
  grid: WaterGrid,
  table: CornerTable,
  buf: GreedyMeshBuffers,
  impacts: CascadeImpactSegment[],
  handledMask: Uint8Array,
): void => {
  for (let dIdx = 0; dIdx < RISER_DIRS.length; dIdx += 1) {
    const d = RISER_DIRS[dIdx]!;
    const bit = 1 << dIdx;
    for (let fixed = 0; fixed < grid.n; fixed += 1) {
      emitCascadeRunsOnSlice(grid, table, buf, impacts, handledMask, d, bit, fixed);
    }
  }
};

const pushCellCornerNormals = (
  stepM: number,
  buf: GreedyMeshBuffers,
  c00: SolvedCorner,
  c01: SolvedCorner,
  c11: SolvedCorner,
  c10: SolvedCorner,
): void => {
  const g0 = [stepM * (c01.y - c11.y), stepM * stepM, stepM * (c00.y - c01.y)] as const;
  const g1 = [stepM * (c00.y - c10.y), stepM * stepM, stepM * (c10.y - c11.y)] as const;
  const avgLen = Math.hypot(g0[0] + g1[0], g0[1] + g1[1], g0[2] + g1[2]) || 1;
  const fb = [
    (g0[0] + g1[0]) / avgLen,
    (g0[1] + g1[1]) / avgLen,
    (g0[2] + g1[2]) / avgLen,
  ] as const;
  buf.normals.push(
    ...safeQuadNormal([c00.nx, c00.ny, c00.nz], fb, g0, g1),
    ...safeQuadNormal([c01.nx, c01.ny, c01.nz], fb, g0, g1),
    ...safeQuadNormal([c11.nx, c11.ny, c11.nz], fb, g0, g1),
    ...safeQuadNormal([c10.nx, c10.ny, c10.nz], fb, g0, g1),
  );
};

const pushCellQuadGeom = (
  grid: WaterGrid,
  buf: GreedyMeshBuffers,
  c00: SolvedCorner,
  c01: SolvedCorner,
  c11: SolvedCorner,
  c10: SolvedCorner,
): void => {
  const base = buf.positions.length / 3;
  buf.positions.push(
    c00.px,
    c00.y,
    c00.pz,
    c01.px,
    c01.y,
    c01.pz,
    c11.px,
    c11.y,
    c11.pz,
    c10.px,
    c10.y,
    c10.pz,
  );
  pushCellCornerNormals(grid.stepM, buf, c00, c01, c11, c10);
  buf.uvs.push(
    c00.px / WATER_UV_METRES,
    c00.pz / WATER_UV_METRES,
    c01.px / WATER_UV_METRES,
    c01.pz / WATER_UV_METRES,
    c11.px / WATER_UV_METRES,
    c11.pz / WATER_UV_METRES,
    c10.px / WATER_UV_METRES,
    c10.pz / WATER_UV_METRES,
  );
  for (let i = 0; i < 16; i += 1) buf.colors.push(1);
  buf.indices.push(base, base + 1, base + 2, base, base + 2, base + 3);
};

const emitWaterCell = (
  grid: WaterGrid,
  table: CornerTable,
  buf: GreedyMeshBuffers,
  impacts: readonly CascadeImpactSegment[],
  x: number,
  z: number,
): void => {
  if (!isWetCell(grid, z * grid.n + x)) return;
  const c00 = resolveSharedCorner(grid, table, x, z, 3);
  const c01 = resolveSharedCorner(grid, table, x, z + 1, 1);
  const c11 = resolveSharedCorner(grid, table, x + 1, z + 1, 0);
  const c10 = resolveSharedCorner(grid, table, x + 1, z, 2);
  pushCellQuadGeom(grid, buf, c00, c01, c11, c10);
  buf.uv1?.push(c00.fx, c00.fz, c01.fx, c01.fz, c11.fx, c11.fz, c10.fx, c10.fz);
  pushQuadDepth(buf, c00.depth, c01.depth, c11.depth, c10.depth);
  pushImpactCascadeQuad(
    buf,
    impacts,
    c00.px,
    c00.y,
    c00.pz,
    c01.px,
    c01.y,
    c01.pz,
    c11.px,
    c11.y,
    c11.pz,
    c10.px,
    c10.y,
    c10.pz,
  );
  if (buf.cascade) {
    const cBase = buf.cascade.length - 12;
    buf.cascade[cBase] = c00.crestMask;
    buf.cascade[cBase + 3] = c01.crestMask;
    buf.cascade[cBase + 6] = c11.crestMask;
    buf.cascade[cBase + 9] = c10.crestMask;
  }
};

const emitWaterRiser = (
  grid: WaterGrid,
  table: CornerTable,
  buf: GreedyMeshBuffers,
  x: number,
  z: number,
  d: RiserDir,
): void => {
  const cell = cellSampleAt(grid, x, z);
  const nb = cellSampleAt(grid, x + d.dx, z + d.dz);
  if (nb.wet) {
    const gentleRiver = grid.smoothRivers && (cell.isRiver || nb.isRiver);
    if (gentleRiver || nb.waterLevel >= cell.waterLevel) return;
    if (cell.waterLevel - nb.waterLevel >= WATER_DROP_THRESHOLD) return;
  }
  const [vxA, vzA, seedA, vxB, vzB, seedB] = waterRiserCorners(x, z, d.axis, d.sign);
  const [cA, cB] = [
    resolveSharedCorner(grid, table, vxA, vzA, seedA),
    resolveSharedCorner(grid, table, vxB, vzB, seedB),
  ];
  if (!nb.wet) {
    pushClippedDryRiser(
      buf,
      d,
      grid.originX + vxA * grid.stepM,
      grid.originZ + vzA * grid.stepM,
      grid.originX + vxB * grid.stepM,
      grid.originZ + vzB * grid.stepM,
      Math.max(nb.height, cell.height),
      cA.y,
      cB.y,
      cA.depth,
      cB.depth,
      cA.crestMask,
      cB.crestMask,
    );
    return;
  }
  const flip = d.axis === 'x' ? 1 : 2;
  const loA = Math.min(
    cA.y,
    Math.max(resolveSharedCorner(grid, table, vxA, vzA, seedA ^ flip).y, nb.height),
  );
  const loB = Math.min(
    cB.y,
    Math.max(resolveSharedCorner(grid, table, vxB, vzB, seedB ^ flip).y, nb.height),
  );
  if (loA < cA.y - 1e-5 || loB < cB.y - 1e-5) {
    pushWaterRiserQuad(
      buf,
      [cA.px, loA, cA.pz, cB.px, loB, cB.pz, cB.y, cA.y],
      [d.dx, 0, d.dz],
      cA.depth,
      cB.depth,
      cA.crestMask,
      cB.crestMask,
    );
  }
};

const emitCellRisers = (
  grid: WaterGrid,
  table: CornerTable,
  buf: GreedyMeshBuffers,
  cascadeHandled: Uint8Array,
  x: number,
  z: number,
): void => {
  const idx = z * grid.n + x;
  if (!isWetCell(grid, idx)) return;
  for (let dIdx = 0; dIdx < RISER_DIRS.length; dIdx += 1) {
    if ((cascadeHandled[idx]! & (1 << dIdx)) === 0) {
      emitWaterRiser(grid, table, buf, x, z, RISER_DIRS[dIdx]!);
    }
  }
};

const emitAllWaterQuads = (
  grid: WaterGrid,
  buf: GreedyMeshBuffers,
  impacts: CascadeImpactSegment[],
): void => {
  const count = grid.n * grid.n;
  const table = createCornerTable(grid.n);
  const cascadeHandled = new Uint8Array(count);
  emitGreedyCascadeRuns(grid, table, buf, impacts, cascadeHandled);
  emitWaterfallChutes(
    grid.product,
    grid.originX,
    grid.originZ,
    grid.n * grid.stepM,
    grid.stepM,
    buf,
    impacts,
  );
  const coarse = emitCoarseDeepWaterBlocks(grid, table, buf, cascadeHandled, impacts);
  for (let z = 0; z < grid.n; z += 1) {
    for (let x = 0; x < grid.n; x += 1) {
      if (!isCellInCoarseBlock(coarse, x, z)) emitWaterCell(grid, table, buf, impacts, x, z);
    }
  }
  for (let z = 0; z < grid.n; z += 1) {
    for (let x = 0; x < grid.n; x += 1) {
      if (!isCellInCoarseBlock(coarse, x, z)) {
        emitCellRisers(grid, table, buf, cascadeHandled, x, z);
      }
    }
  }
};

/** Emits T-junction-free welded water surfaces, unified bevel+flush cascades, and plunge-pool boil. */
export const emitWaterSurfaceFromArrays = (
  product: WorldProduct,
  heights: Float32Array,
  waterTops: Float32Array,
  n: number,
  originX: number,
  originZ: number,
  stepM: number,
  _visitedScratch?: Uint8Array,
  smoothRivers = true,
  downsample?: RegionDownsample,
): GreedyMeshBuffers | null => {
  const buf: GreedyMeshBuffers = {
    positions: [],
    normals: [],
    uvs: [],
    uv1: [],
    depth: [],
    cascade: [],
    colors: [],
    indices: [],
  };
  const grid = buildWaterGrid(
    product,
    heights,
    waterTops,
    n,
    originX,
    originZ,
    stepM,
    smoothRivers,
    downsample,
  );
  emitAllWaterQuads(grid, buf, []);
  return buf.indices.length > 0 ? buf : null;
};
