import { WATER_UV_METRES } from './waterUv';
import type { GreedyMeshBuffers } from './worldBuffer';
import type { PointExposureSampler } from './worldSkyExposure';
import type { CascadeImpactSegment } from './worldWaterCasc';
import {
  cellSampleAt,
  resolveSharedCorner,
  type CornerTable,
  type SolvedCorner,
  type WaterGrid,
} from './worldWaterChutes';

const COARSE_MIN_DEPTH_M = 3.5;
const IMPACT_CLEAR_PAD_M = 1.2;

interface CoarseWaterPlan {
  readonly blockSize: number;
  readonly bxCount: number;
  readonly bzCount: number;
  readonly mask: Uint8Array;
}

const hasNearbyImpact = (
  grid: WaterGrid,
  impacts: readonly CascadeImpactSegment[],
  x0: number,
  z0: number,
): boolean => {
  if (impacts.length === 0) return false;
  const minX = grid.originX + x0 * grid.stepM - IMPACT_CLEAR_PAD_M;
  const maxX = grid.originX + (x0 + grid.blockSize) * grid.stepM + IMPACT_CLEAR_PAD_M;
  const minZ = grid.originZ + z0 * grid.stepM - IMPACT_CLEAR_PAD_M;
  const maxZ = grid.originZ + (z0 + grid.blockSize) * grid.stepM + IMPACT_CLEAR_PAD_M;
  for (const imp of impacts) {
    const sMinX = Math.min(imp.ax, imp.bx);
    const sMaxX = Math.max(imp.ax, imp.bx);
    const sMinZ = Math.min(imp.az, imp.bz);
    const sMaxZ = Math.max(imp.az, imp.bz);
    if (sMaxX >= minX && sMinX <= maxX && sMaxZ >= minZ && sMinZ <= maxZ) return true;
  }
  return false;
};

const isCellCoarseEligible = (
  grid: WaterGrid,
  cascadeHandled: Uint8Array,
  x: number,
  z: number,
  constLevel: number,
): boolean => {
  if (cascadeHandled[z * grid.n + x] !== 0) return false;
  const s = cellSampleAt(grid, x, z);
  return (
    s.wet &&
    (grid.blockSize > 4 || (!s.isRiver && s.fx === 0 && s.fz === 0)) &&
    Math.abs(s.waterLevel - constLevel) <= 1e-5
  );
};

const checkBlockCells = (
  grid: WaterGrid,
  cascadeHandled: Uint8Array,
  x0: number,
  z0: number,
): number | null => {
  const constLevel = cellSampleAt(grid, x0, z0).waterLevel;
  for (let dz = 0; dz < grid.blockSize; dz += 1) {
    for (let dx = 0; dx < grid.blockSize; dx += 1) {
      if (!isCellCoarseEligible(grid, cascadeHandled, x0 + dx, z0 + dz, constLevel)) return null;
    }
  }
  return constLevel;
};

const isCornerCoarseEligible = (c: SolvedCorner, constLevel: number, block: number): boolean =>
  Math.abs(c.y - constLevel) <= 1e-5 &&
  c.depth > 0 &&
  (block > 4 ||
    (c.depth >= COARSE_MIN_DEPTH_M &&
      (c.marine >= 0.99 || c.marine <= 0.01) &&
      c.fx === 0 &&
      c.fz === 0)) &&
  c.tuckX === 0 &&
  c.tuckZ === 0 &&
  c.crestMask === 0 &&
  Math.abs(c.nx) <= 1e-5 &&
  c.ny >= 1 - 1e-5 &&
  Math.abs(c.nz) <= 1e-5;

const checkBlockCorners = (
  grid: WaterGrid,
  table: CornerTable,
  x0: number,
  z0: number,
  constLevel: number,
): boolean => {
  for (let dz = 0; dz <= grid.blockSize; dz += 1) {
    const vz = z0 + dz;
    for (let dx = 0; dx <= grid.blockSize; dx += 1) {
      const seed = (dx < grid.blockSize ? 1 : 0) | (dz < grid.blockSize ? 2 : 0);
      if (
        !isCornerCoarseEligible(
          resolveSharedCorner(grid, table, x0 + dx, vz, seed),
          constLevel,
          grid.blockSize,
        )
      ) {
        return false;
      }
    }
  }
  return true;
};

const hasShelteredCell = (
  grid: WaterGrid,
  x0: number,
  z0: number,
  constLevel: number,
  skyExposureSampler?: PointExposureSampler,
): boolean => {
  if (!skyExposureSampler) return false;
  for (let dz = 0; dz < grid.blockSize; dz += 1) {
    for (let dx = 0; dx < grid.blockSize; dx += 1) {
      const wx = grid.originX + (x0 + dx + 0.5) * grid.stepM;
      const wz = grid.originZ + (z0 + dz + 0.5) * grid.stepM;
      if (skyExposureSampler(wx, constLevel + 0.15, wz) < 0.999) return true;
    }
  }
  return false;
};

const isBlockCoarseEligible = (
  grid: WaterGrid,
  table: CornerTable,
  cascadeHandled: Uint8Array,
  impacts: readonly CascadeImpactSegment[],
  bx: number,
  bz: number,
  skyExposureSampler?: PointExposureSampler,
): boolean => {
  const x0 = bx * grid.blockSize;
  const z0 = bz * grid.blockSize;
  const constLevel = checkBlockCells(grid, cascadeHandled, x0, z0);
  if (constLevel === null) return false;
  if (hasNearbyImpact(grid, impacts, x0, z0)) return false;
  if (hasShelteredCell(grid, x0, z0, constLevel, skyExposureSampler)) return false;
  return checkBlockCorners(grid, table, x0, z0, constLevel);
};

const pushCoarseCornerVertex = (
  grid: WaterGrid,
  table: CornerTable,
  buf: GreedyMeshBuffers,
  vx: number,
  vz: number,
  seed: number,
): number => {
  const c = resolveSharedCorner(grid, table, vx, vz, seed);
  const idx = buf.positions.length / 3;
  buf.positions.push(c.px, c.y, c.pz);
  buf.normals.push(0, 1, 0);
  buf.uvs.push(c.px / WATER_UV_METRES, c.pz / WATER_UV_METRES);
  if (!buf.skipColors) buf.colors.push(1, 1, 1, 1);
  buf.uv1?.push(c.fx, c.fz);
  buf.depth?.push(c.packedDepth);
  buf.cascade?.push(c.crestMask, 0, 0);
  return idx;
};

const isCoarseNeighbor = (plan: CoarseWaterPlan, bx: number, bz: number): boolean =>
  bx >= 0 &&
  bz >= 0 &&
  bx < plan.bxCount &&
  bz < plan.bzCount &&
  plan.mask[bz * plan.bxCount + bx] === 1;

const pushFanEdge = (
  grid: WaterGrid,
  table: CornerTable,
  buf: GreedyMeshBuffers,
  ring: number[],
  vx: number,
  vz: number,
  dxStep: number,
  dzStep: number,
  cornerSeed: number,
  midSeed: number,
  coarseNeighbor: boolean,
): void => {
  ring.push(pushCoarseCornerVertex(grid, table, buf, vx, vz, cornerSeed));
  if (coarseNeighbor) return;
  for (let i = 1; i < grid.blockSize; i += 1) {
    ring.push(pushCoarseCornerVertex(grid, table, buf, vx + dxStep * i, vz + dzStep * i, midSeed));
  }
};

const emitStitchedFan = (
  grid: WaterGrid,
  table: CornerTable,
  buf: GreedyMeshBuffers,
  plan: CoarseWaterPlan,
  bx: number,
  bz: number,
): void => {
  const x0 = bx * grid.blockSize;
  const z0 = bz * grid.blockSize;
  const west = isCoarseNeighbor(plan, bx - 1, bz);
  const south = isCoarseNeighbor(plan, bx, bz + 1);
  const east = isCoarseNeighbor(plan, bx + 1, bz);
  const north = isCoarseNeighbor(plan, bx, bz - 1);
  if (west && south && east && north) {
    const v0 = pushCoarseCornerVertex(grid, table, buf, x0, z0, 3);
    const v1 = pushCoarseCornerVertex(grid, table, buf, x0, z0 + grid.blockSize, 1);
    const v2 = pushCoarseCornerVertex(
      grid,
      table,
      buf,
      x0 + grid.blockSize,
      z0 + grid.blockSize,
      0,
    );
    const v3 = pushCoarseCornerVertex(grid, table, buf, x0 + grid.blockSize, z0, 2);
    buf.indices.push(v0, v1, v2, v0, v2, v3);
    return;
  }
  const cIdx = pushCoarseCornerVertex(
    grid,
    table,
    buf,
    x0 + grid.blockSize / 2,
    z0 + grid.blockSize / 2,
    3,
  );
  const ring: number[] = [];
  pushFanEdge(grid, table, buf, ring, x0, z0, 0, 1, 3, 3, west);
  pushFanEdge(grid, table, buf, ring, x0, z0 + grid.blockSize, 1, 0, 1, 1, south);
  pushFanEdge(grid, table, buf, ring, x0 + grid.blockSize, z0 + grid.blockSize, 0, -1, 0, 2, east);
  pushFanEdge(grid, table, buf, ring, x0 + grid.blockSize, z0, -1, 0, 2, 2, north);
  for (let i = 0; i < ring.length; i += 1) {
    buf.indices.push(cIdx, ring[i]!, ring[(i + 1) % ring.length]!);
  }
};

/** Builds and emits T-junction-free adaptive interior deep-water blocks (quads or midpoint-stitched fans). */
export const emitCoarseDeepWaterBlocks = (
  grid: WaterGrid,
  table: CornerTable,
  buf: GreedyMeshBuffers,
  cascadeHandled: Uint8Array,
  impacts: readonly CascadeImpactSegment[],
  skyExposureSampler?: PointExposureSampler,
): CoarseWaterPlan => {
  const bxCount = Math.floor(grid.n / grid.blockSize);
  const bzCount = bxCount;
  const mask = new Uint8Array(bxCount * bzCount);
  for (let bz = 0; bz < bzCount; bz += 1) {
    for (let bx = 0; bx < bxCount; bx += 1) {
      if (isBlockCoarseEligible(grid, table, cascadeHandled, impacts, bx, bz, skyExposureSampler)) {
        mask[bz * bxCount + bx] = 1;
      }
    }
  }
  const plan: CoarseWaterPlan = { blockSize: grid.blockSize, bxCount, bzCount, mask };
  for (let bz = 0; bz < bzCount; bz += 1) {
    for (let bx = 0; bx < bxCount; bx += 1) {
      if (mask[bz * bxCount + bx] === 1) emitStitchedFan(grid, table, buf, plan, bx, bz);
    }
  }
  return plan;
};

export const isCellInCoarseBlock = (plan: CoarseWaterPlan, x: number, z: number): boolean => {
  const bx = Math.floor(x / plan.blockSize);
  const bz = Math.floor(z / plan.blockSize);
  return bx < plan.bxCount && bz < plan.bzCount && plan.mask[bz * plan.bxCount + bx] === 1;
};
