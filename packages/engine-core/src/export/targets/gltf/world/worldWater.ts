import { WATER_UV_METRES } from './waterUv';
import type { WorldProduct } from '../../../../compiler/world/contract';
import {
  packWaterDepth,
  pushQuadCascade,
  pushQuadDepth,
  pushQuadFlat,
  type GreedyMeshBuffers,
} from './worldBuffer';
import { computePointSkyAccess } from './worldSkyLight';
import { visitCutsAtPoint } from './worldSubCuts';
import { subterraneanIndex } from './worldSubIndex';
import { baseWaterColumns, type RegionDownsample } from './worldPyramid';
import { RISER_DIRS, type RiserDir } from './worldRisers';
import type { PointExposureSampler } from './worldSkyExposure';
import { createWaterMeshBuffers, fillWaterSkyExposure } from './worldSkyExposure';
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
  haloWetLevel,
  isWetCell,
  resolveSharedCorner,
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
  type RiserCornerAttrs,
} from './worldWaterFlow';
import { waterRiserCorners } from './worldWaterHalo';

const emitSubterraneanWater = (
  grid: Pick<WaterGrid, 'product' | 'originX' | 'originZ' | 'n' | 'stepM'>,
  buf: GreedyMeshBuffers,
): void => {
  if (!buf.skyAccess || !subterraneanIndex(grid.product).hasWater) return;
  const cells: { wy: number; depth: number; sky: number; lx: number; lz: number }[] = [];
  for (let lz = 0; lz < grid.n; lz += 1) {
    const wz = grid.originZ + (lz + 0.5) * grid.stepM;
    for (let lx = 0; lx < grid.n; lx += 1) {
      const wx = grid.originX + (lx + 0.5) * grid.stepM;
      let best = Infinity;
      let wl: number | undefined;
      let floor = 0;
      let ceiling = 0;
      visitCutsAtPoint(grid.product, wx, wz, grid.stepM, (cut, owner) => {
        if (best < 0) return;
        if (owner.kind === 'chamber') {
          best = -1;
          wl = owner.chamber.waterLevel;
        } else {
          const da = (wx - owner.a.center[0]) ** 2 + (wz - owner.a.center[2]) ** 2;
          const db = (wx - owner.b.center[0]) ** 2 + (wz - owner.b.center[2]) ** 2;
          const distance = Math.min(da, db);
          const local = da <= db ? owner.a : owner.b;
          if (distance >= best || distance > (local.radius + 0.5) ** 2) return;
          best = distance;
          wl = local.waterLevel;
        }
        floor = cut.floorY;
        ceiling = cut.ceilingY;
      });
      if (wl === undefined || wl - floor <= 0.05 || wl >= ceiling - 0.5) continue;
      cells.push({
        wy: wl,
        depth: wl - floor,
        sky: computePointSkyAccess(grid.product, wx, wl, wz, true),
        lx,
        lz,
      });
    }
  }
  if (!cells.length) return;
  while (buf.skyAccess.length < buf.positions.length / 3) buf.skyAccess.push(1.0);
  for (const w of cells) {
    const x0 = grid.originX + w.lx * grid.stepM;
    const z0 = grid.originZ + w.lz * grid.stepM;
    const x1 = x0 + grid.stepM;
    const z1 = z0 + grid.stepM;
    pushQuadFlat(
      buf,
      [x0, w.wy, z0, x0, w.wy, z1, x1, w.wy, z1, x1, w.wy, z0],
      [0, 1, 0],
      [
        x0 / WATER_UV_METRES,
        z0 / WATER_UV_METRES,
        x0 / WATER_UV_METRES,
        z1 / WATER_UV_METRES,
        x1 / WATER_UV_METRES,
        z1 / WATER_UV_METRES,
        x1 / WATER_UV_METRES,
        z0 / WATER_UV_METRES,
      ],
    );
    buf.uv1?.push(0.05, 0.05, 0.05, 0.05, 0.05, 0.05, 0.05, 0.05);
    const packedD = packWaterDepth(w.depth, 0);
    pushQuadDepth(buf, packedD, packedD, packedD, packedD);
    pushQuadCascade(buf, [0, 0, 0], [0, 0, 0], [0, 0, 0], [0, 0, 0]);
    buf.skyAccess.push(w.sky, w.sky, w.sky, w.sky);
  }
};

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
  const cWl = haloWetLevel(grid, x, z);
  const nWl = haloWetLevel(grid, x + d.dx, z + d.dz);
  if (cWl === null || nWl === null || (cWl !== undefined && nWl !== undefined && cWl === nWl)) {
    return null;
  }
  const cell = cellSampleAt(grid, x, z);
  const nb = cellSampleAt(grid, x + d.dx, z + d.dz);
  // Equal wet neighbours join before any sloped edge, so both endpoints are shared.
  if (!cell.wet || !nb.wet || cell.waterLevel === nb.waterLevel) return null;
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
  const maxGap = Math.max(cA.y - loA, cB.y - loB);
  const dropOk =
    cell.waterLevel - nb.waterLevel >= WATER_DROP_THRESHOLD || maxGap >= CASCADE_MIN_DROP_M;
  if (!dropOk || maxGap <= 0.15) return null;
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

const pushCellQuadGeom = (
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
  buf.normals.push(
    c00.nx,
    c00.ny,
    c00.nz,
    c01.nx,
    c01.ny,
    c01.nz,
    c11.nx,
    c11.ny,
    c11.nz,
    c10.nx,
    c10.ny,
    c10.nz,
  );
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
  if (!isWetCell(grid, x, z)) return;
  const c00 = resolveSharedCorner(grid, table, x, z, 3);
  const c01 = resolveSharedCorner(grid, table, x, z + 1, 1);
  const c11 = resolveSharedCorner(grid, table, x + 1, z + 1, 0);
  const c10 = resolveSharedCorner(grid, table, x + 1, z, 2);
  pushCellQuadGeom(buf, c00, c01, c11, c10);
  buf.uv1?.push(c00.fx, c00.fz, c01.fx, c01.fz, c11.fx, c11.fz, c10.fx, c10.fz);
  pushQuadDepth(buf, c00.packedDepth, c01.packedDepth, c11.packedDepth, c10.packedDepth);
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

const cornerWaveAttrs = (c: SolvedCorner): RiserCornerAttrs => ({
  depth: c.packedDepth,
  fx: c.fx,
  fz: c.fz,
  crest: c.crestMask,
});

const emitWaterRiser = (
  grid: WaterGrid,
  table: CornerTable,
  buf: GreedyMeshBuffers,
  x: number,
  z: number,
  d: RiserDir,
): void => {
  const cWl = haloWetLevel(grid, x, z);
  const nWl = haloWetLevel(grid, x + d.dx, z + d.dz);
  if (cWl !== undefined && cWl !== null && nWl !== undefined && nWl !== null && cWl === nWl) {
    return;
  }
  const cell = cellSampleAt(grid, x, z);
  const nb = cellSampleAt(grid, x + d.dx, z + d.dz);
  if (nb.wet && cell.waterLevel === nb.waterLevel) return;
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
      cornerWaveAttrs(cA),
      cornerWaveAttrs(cB),
    );
    return;
  }
  const flip = d.axis === 'x' ? 1 : 2;
  const [nbA, nbB] = [
    resolveSharedCorner(grid, table, vxA, vzA, seedA ^ flip),
    resolveSharedCorner(grid, table, vxB, vzB, seedB ^ flip),
  ];
  const [loA, loB] = [
    Math.min(cA.y, Math.max(nbA.y, nb.height)),
    Math.min(cB.y, Math.max(nbB.y, nb.height)),
  ];
  if (Math.max(cA.y - loA, cB.y - loB) > 1e-4) {
    pushWaterRiserQuad(
      buf,
      [cA.px, loA, cA.pz, cB.px, loB, cB.pz, cB.y, cA.y],
      [d.dx, 0, d.dz],
      cornerWaveAttrs(nbA),
      cornerWaveAttrs(nbB),
      cornerWaveAttrs(cA),
      cornerWaveAttrs(cB),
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
  if (!isWetCell(grid, x, z)) return;
  const idx = z * grid.n + x;
  for (let dIdx = 0; dIdx < RISER_DIRS.length; dIdx += 1) {
    if ((cascadeHandled[idx]! & (1 << dIdx)) !== 0) continue;
    emitWaterRiser(grid, table, buf, x, z, RISER_DIRS[dIdx]!);
  }
};

const pushHaloCellImpacts = (
  grid: WaterGrid,
  table: CornerTable,
  impacts: CascadeImpactSegment[],
  x: number,
  z: number,
): void => {
  if (!isWetCell(grid, x, z)) return;
  for (const d of RISER_DIRS) {
    const drop = probeCascadeEdgeDrop(grid, table, x, z, d);
    if (!drop) continue;
    impacts.push({
      ax: drop.cA.px + d.dx * 0.18,
      az: drop.cA.pz + d.dz * 0.18,
      bx: drop.cB.px + d.dx * 0.18,
      bz: drop.cB.pz + d.dz * 0.18,
      dirX: d.dx,
      dirZ: d.dz,
      lo: (drop.loA + drop.loB) * 0.5,
    });
  }
};

const collectHaloCascadeImpacts = (
  grid: WaterGrid,
  table: CornerTable,
  impacts: CascadeImpactSegment[],
): void => {
  for (let z = -2; z < grid.n + 2; z += 1) {
    const inZ = z >= 0 && z < grid.n;
    for (let x = -2; x < grid.n + 2; x += 1) {
      if (inZ && x >= 0 && x < grid.n) continue;
      pushHaloCellImpacts(grid, table, impacts, x, z);
    }
  }
};

const emitAllWaterQuads = (
  grid: WaterGrid,
  buf: GreedyMeshBuffers,
  impacts: CascadeImpactSegment[],
  skyExposureSampler?: PointExposureSampler,
): void => {
  const count = grid.n * grid.n;
  const table = createCornerTable(grid.n);
  const cascadeHandled = new Uint8Array(count);
  emitGreedyCascadeRuns(grid, table, buf, impacts, cascadeHandled);
  collectHaloCascadeImpacts(grid, table, impacts);
  emitWaterfallChutes(
    grid.product,
    grid.originX,
    grid.originZ,
    grid.n * grid.stepM,
    grid.stepM,
    buf,
    impacts,
  );
  const coarse = emitCoarseDeepWaterBlocks(
    grid,
    table,
    buf,
    cascadeHandled,
    impacts,
    skyExposureSampler,
  );
  for (let z = 0; z < grid.n; z += 1) {
    for (let x = 0; x < grid.n; x += 1) {
      if (!isCellInCoarseBlock(coarse, x, z)) emitWaterCell(grid, table, buf, impacts, x, z);
    }
  }
  for (let z = 0; z < grid.n; z += 1) {
    for (let x = 0; x < grid.n; x += 1) {
      if (!isCellInCoarseBlock(coarse, x, z))
        emitCellRisers(grid, table, buf, cascadeHandled, x, z);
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
  skyExposureSampler?: PointExposureSampler,
): GreedyMeshBuffers | null => {
  const buf = createWaterMeshBuffers(Boolean(skyExposureSampler));
  const base = downsample
    ? baseWaterColumns(product, originX, originZ, n * stepM, downsample.baseStepM)
    : { heights, waterTops, n, stepM };
  const grid = buildWaterGrid(
    product,
    base.heights,
    base.waterTops,
    base.n,
    originX,
    originZ,
    base.stepM,
    smoothRivers,
    downsample ? Math.max(4, Math.min(16, 2 * Math.round(stepM / base.stepM))) : 4,
  );
  emitAllWaterQuads(grid, buf, [], skyExposureSampler);
  emitSubterraneanWater(grid, buf);
  fillWaterSkyExposure(buf, skyExposureSampler);
  return buf.indices.length > 0 ? buf : null;
};
