import type { WorldProduct } from '../../../../compiler/world/contract';
import { atlasTileIndex } from './worldAtlas';
import { worldBlockHash } from './worldBlockHash';
import { pushTerrainQuad, type TerrainMeshBuffers } from './worldBuffer';
import { columnGridIndex, isWetColumn, type ChunkColumnScratch } from './worldColumns';
import { isBuriedUnderBuildingPlinth } from './worldSkyLight';
import { aoQuadUv1 } from './worldTerrainAo';

const CLIFF_TILE_IDX = atlasTileIndex('alpine_cliff');
const STONE_TILE_IDX = atlasTileIndex('alpine_rock');
const MOSS_TILE_IDX = atlasTileIndex('moss');
const DIRT_TILE_IDX = atlasTileIndex('dirt');

const UNDERSIDE_AO = 0.28;
const LEDGE_SIDE_AO = 0.72;
const LEDGE_TOP_AO = 0.9;

export interface OverhangColliderBox {
  readonly min: readonly [number, number, number];
  readonly max: readonly [number, number, number];
  readonly kind: 'overhang' | 'boulder';
}

const pushBox = (
  buf: TerrainMeshBuffers,
  x0: number,
  y0: number,
  z0: number,
  x1: number,
  y1: number,
  z1: number,
  topTile: number,
  sideTile: number,
): void => {
  const [dx, dz] = [x1 - x0, z1 - z0];
  const dy = y1 - y0;
  pushTerrainQuad(
    buf,
    [x0, y1, z0, x0, y1, z1, x1, y1, z1, x1, y1, z0],
    [0, 1, 0],
    [0, 0, 0, dz, dx, dz, dx, 0],
    aoQuadUv1(LEDGE_TOP_AO, LEDGE_TOP_AO, LEDGE_TOP_AO, LEDGE_TOP_AO, topTile),
  );
  pushTerrainQuad(
    buf,
    [x0, y0, z0, x1, y0, z0, x1, y0, z1, x0, y0, z1],
    [0, -1, 0],
    [0, 0, dx, 0, dx, dz, 0, dz],
    aoQuadUv1(UNDERSIDE_AO, UNDERSIDE_AO, UNDERSIDE_AO, UNDERSIDE_AO, sideTile),
  );
  pushTerrainQuad(
    buf,
    [x0, y0, z0, x0, y0, z1, x0, y1, z1, x0, y1, z0],
    [-1, 0, 0],
    [0, 0, dz, 0, dz, dy, 0, dy],
    aoQuadUv1(UNDERSIDE_AO, UNDERSIDE_AO, LEDGE_SIDE_AO, LEDGE_SIDE_AO, sideTile),
  );
  pushTerrainQuad(
    buf,
    [x1, y0, z1, x1, y0, z0, x1, y1, z0, x1, y1, z1],
    [1, 0, 0],
    [0, 0, dz, 0, dz, dy, 0, dy],
    aoQuadUv1(UNDERSIDE_AO, UNDERSIDE_AO, LEDGE_SIDE_AO, LEDGE_SIDE_AO, sideTile),
  );
  pushTerrainQuad(
    buf,
    [x1, y0, z0, x0, y0, z0, x0, y1, z0, x1, y1, z0],
    [0, 0, -1],
    [0, 0, dx, 0, dx, dy, 0, dy],
    aoQuadUv1(UNDERSIDE_AO, UNDERSIDE_AO, LEDGE_SIDE_AO, LEDGE_SIDE_AO, sideTile),
  );
  pushTerrainQuad(
    buf,
    [x0, y0, z1, x1, y0, z1, x1, y1, z1, x0, y1, z1],
    [0, 0, 1],
    [0, 0, dx, 0, dx, dy, 0, dy],
    aoQuadUv1(UNDERSIDE_AO, UNDERSIDE_AO, LEDGE_SIDE_AO, LEDGE_SIDE_AO, sideTile),
  );
};

const DIRS_4: readonly (readonly [number, number])[] = [
  [1, 0],
  [-1, 0],
  [0, 1],
  [0, -1],
];

const hasAdjacentWaterAtOrAbove = (
  scratch: ChunkColumnScratch,
  n: number,
  cx0: number,
  cx1: number,
  cz0: number,
  cz1: number,
  minWaterY: number,
): boolean => {
  const bx0 = Math.max(0, cx0 - 1);
  const bx1 = Math.min(n - 1, cx1 + 1);
  const bz0 = Math.max(0, cz0 - 1);
  const bz1 = Math.min(n - 1, cz1 + 1);
  for (let cz = bz0; cz <= bz1; cz += 1) {
    for (let cx = bx0; cx <= bx1; cx += 1) {
      const i = cz * n + cx;
      const cw = scratch.waterTops[i]!;
      if (isWetColumn(scratch.heights[i]!, cw) && cw >= minWaterY) return true;
    }
  }
  return false;
};

const isOverhangSpanClear = (
  scratch: ChunkColumnScratch,
  n: number,
  originX: number,
  originZ: number,
  stepM: number,
  x0: number,
  x1: number,
  z0: number,
  z1: number,
  y0: number,
): boolean => {
  const cx0 = Math.max(0, Math.round((x0 - originX) / stepM));
  const cx1 = Math.min(n - 1, Math.round((x1 - originX) / stepM) - 1);
  const cz0 = Math.max(0, Math.round((z0 - originZ) / stepM));
  const cz1 = Math.min(n - 1, Math.round((z1 - originZ) / stepM) - 1);
  for (let cz = cz0; cz <= cz1; cz += 1) {
    for (let cx = cx0; cx <= cx1; cx += 1) {
      if (scratch.heights[cz * n + cx]! >= y0) return false;
    }
  }
  return !hasAdjacentWaterAtOrAbove(scratch, n, cx0, cx1, cz0, cz1, y0 - 0.5);
};

const axisLedgeRange = (
  d: number,
  b: number,
  minBound: number,
  maxBound: number,
  stepM: number,
  reach: number,
  spanW: number,
): readonly [number, number] => {
  if (d > 0) return [b + stepM, Math.min(maxBound, b + stepM + reach * stepM)];
  if (d < 0) return [Math.max(minBound, b - reach * stepM), b];
  return [b, Math.min(maxBound, b + spanW)];
};

const tryEmitDirectionLedge = (
  scratch: ChunkColumnScratch,
  n: number,
  originX: number,
  originZ: number,
  stepM: number,
  lx: number,
  lz: number,
  di: number,
  bx: number,
  bz: number,
  h: number,
  buf: TerrainMeshBuffers,
  colliders: OverhangColliderBox[],
): boolean => {
  const [dx, dz] = DIRS_4[di]!;
  const [nx, nz] = [lx + dx, lz + dz];
  if (nx < 0 || nz < 0 || nx >= n || nz >= n) return false;
  const nIdx = nz * n + nx;
  const [nh, nWater] = [scratch.heights[nIdx]!, scratch.waterTops[nIdx]!];
  const dh = h - nh;
  const isSteep = dh >= 3;
  const isBank = isWetColumn(nh, nWater) && dh >= 2 && dh <= 5 && h - 1 > nWater + 0.5;
  if (!isSteep && !isBank) return false;
  const hash = worldBlockHash(bx, h, bz, scratch.seed ^ (di * 0x9e37));
  if (isSteep ? (hash & 7) >= 3 : (hash & 3) !== 0) return false;
  const reach = isBank ? 1 : 1 + ((hash >>> 3) % Math.min(3, Math.max(1, Math.floor(dh / 2))));
  const thick = isBank ? 1 : 1 + ((hash >>> 5) & 1);
  const spanW = isBank ? stepM : stepM * (1 + ((hash >>> 6) & 1));
  const [x0, x1] = axisLedgeRange(
    dx,
    bx,
    originX + stepM,
    originX + (n - 1) * stepM,
    stepM,
    reach,
    spanW,
  );
  const [z0, z1] = axisLedgeRange(
    dz,
    bz,
    originZ + stepM,
    originZ + (n - 1) * stepM,
    stepM,
    reach,
    spanW,
  );
  const y0 = h - thick;
  if (x1 - x0 < 0.5 || z1 - z0 < 0.5) return false;
  if (!isOverhangSpanClear(scratch, n, originX, originZ, stepM, x0, x1, z0, z1, y0)) return false;
  const topTile = isBank ? MOSS_TILE_IDX : scratch.slots[lz * n + lx]!;
  pushBox(buf, x0, y0, z0, x1, h, z1, topTile, isBank ? DIRT_TILE_IDX : CLIFF_TILE_IDX);
  colliders.push({ min: [x0, y0, z0], max: [x1, h, z1], kind: 'overhang' });
  return true;
};

const tryEmitCliffBrowOrRiverbank = (
  product: WorldProduct,
  scratch: ChunkColumnScratch,
  n: number,
  originX: number,
  originZ: number,
  stepM: number,
  lx: number,
  lz: number,
  buf: TerrainMeshBuffers,
  colliders: OverhangColliderBox[],
): void => {
  const hf = product.heightfield;
  const h = scratch.heights[lz * n + lx]!;
  if (isWetColumn(h, scratch.waterTops[lz * n + lx]!)) return;
  const [bx, bz] = [originX + lx * stepM, originZ + lz * stepM];
  const gIdx = columnGridIndex(hf, bx + stepM * 0.5, bz + stepM * 0.5);
  if (hf.roadMask[gIdx]! >= 0.15 || isBuriedUnderBuildingPlinth(product, bx, bz, h)) return;
  for (let di = 0; di < DIRS_4.length; di += 1) {
    if (
      tryEmitDirectionLedge(
        scratch,
        n,
        originX,
        originZ,
        stepM,
        lx,
        lz,
        di,
        bx,
        bz,
        h,
        buf,
        colliders,
      )
    ) {
      return;
    }
  }
};

const canExpandCell = (scratch: ChunkColumnScratch, idx: number, maxH: number): boolean =>
  scratch.heights[idx]! <= maxH && !isWetColumn(scratch.heights[idx]!, scratch.waterTops[idx]!);

const maxNeighborDrop = (
  scratch: ChunkColumnScratch,
  n: number,
  lx: number,
  lz: number,
  h: number,
): number => {
  let maxDh = 0;
  for (const [dx, dz] of DIRS_4) {
    const [nx, nz] = [lx + dx, lz + dz];
    if (nx >= 0 && nz >= 0 && nx < n && nz < n) {
      maxDh = Math.max(maxDh, scratch.heights[nz * n + nx]! - h);
    }
  }
  return maxDh;
};

const tryEmitTalusBoulder = (
  product: WorldProduct,
  scratch: ChunkColumnScratch,
  n: number,
  originX: number,
  originZ: number,
  stepM: number,
  lx: number,
  lz: number,
  buf: TerrainMeshBuffers,
  colliders: OverhangColliderBox[],
): void => {
  const hf = product.heightfield;
  const h = scratch.heights[lz * n + lx]!;
  if (isWetColumn(h, scratch.waterTops[lz * n + lx]!)) return;
  const [bx, bz] = [originX + lx * stepM, originZ + lz * stepM];
  const gIdx = columnGridIndex(hf, bx + stepM * 0.5, bz + stepM * 0.5);
  if (hf.roadMask[gIdx]! >= 0.12 || hf.riverMask[gIdx]! > 0.1) return;
  if (isBuriedUnderBuildingPlinth(product, bx, bz, h)) return;
  const hash = worldBlockHash(bx, h, bz, scratch.seed ^ 0x51a3);
  if ((hash & 15) > 2 || maxNeighborDrop(scratch, n, lx, lz, h) < 4) return;
  const ex = lx + 1 < n - 1 && canExpandCell(scratch, lz * n + lx + 1, h);
  const ez = lz + 1 < n - 1 && canExpandCell(scratch, (lz + 1) * n + lx, h);
  const bw = ex ? stepM * (1 + ((hash >>> 4) & 1)) : stepM;
  const bd = ez ? stepM * (1 + ((hash >>> 5) & 1)) : stepM;
  const bh = 1 + ((hash >>> 6) & 1);
  if (bw < 0.75 || bd < 0.75) return;
  const [xc, zc] = [bw > stepM ? 1 : 0, bd > stepM ? 1 : 0];
  if (hasAdjacentWaterAtOrAbove(scratch, n, lx, lx + xc, lz, lz + zc, h - 0.5)) return;
  pushBox(buf, bx, h, bz, bx + bw, h + bh, bz + bd, STONE_TILE_IDX, CLIFF_TILE_IDX);
  colliders.push({ min: [bx, h, bz], max: [bx + bw, h + bh, bz + bd], kind: 'boulder' });
};

/** Emits 3D cliff ledges (`1-3m` overhang), undercut riverbanks, and talus boulders into `buf`. */
export const emitChunkOverhangs = (
  product: WorldProduct,
  scratch: ChunkColumnScratch,
  n: number,
  originX: number,
  originZ: number,
  stepM: number,
  buf: TerrainMeshBuffers,
): OverhangColliderBox[] => {
  const colliders: OverhangColliderBox[] = [];
  if (stepM > 2 || n < 4) return colliders;
  for (let lz = 1; lz < n - 1; lz += 1) {
    for (let lx = 1; lx < n - 1; lx += 1) {
      tryEmitCliffBrowOrRiverbank(
        product,
        scratch,
        n,
        originX,
        originZ,
        stepM,
        lx,
        lz,
        buf,
        colliders,
      );
      tryEmitTalusBoulder(product, scratch, n, originX, originZ, stepM, lx, lz, buf, colliders);
    }
  }
  return colliders;
};
