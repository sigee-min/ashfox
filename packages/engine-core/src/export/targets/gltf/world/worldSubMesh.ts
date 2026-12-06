import { clamp01 } from '@ashfox/internal-contracts';
import type { WorldProduct } from '../../../../compiler/world/contract';
import { aoQuadFlip, voxelAoLevel } from '../../../../math/voxelAo';
import { pushTerrainQuad, type TerrainMeshBuffers } from './worldBuffer';
import { computePointSkyAccess } from './worldSkyLight';
import { collectVaultCutsAtPoint, type VaultCutSample } from './worldSubCuts';
import { aoQuadUv1 } from './worldTerrainAo';

const TOP_AO_LEVELS: readonly [number, number, number, number] = [1.0, 0.83, 0.64, 0.42];

interface SubCapGrid {
  readonly n: number;
  readonly valid: Uint8Array;
  readonly floorY: Float32Array;
  readonly ceilY: Float32Array;
  readonly floorLayer: Uint16Array;
  readonly ceilLayer: Uint16Array;
  readonly fq: readonly [Uint8Array, Uint8Array, Uint8Array, Uint8Array];
  readonly cq: readonly [Uint8Array, Uint8Array, Uint8Array, Uint8Array];
  readonly flipFloor: Uint8Array;
  readonly flipCeil: Uint8Array;
}

const initSubCapGrid = (n: number): SubCapGrid => {
  const total = n * n;
  return {
    n,
    valid: new Uint8Array(total),
    floorY: new Float32Array(total),
    ceilY: new Float32Array(total),
    floorLayer: new Uint16Array(total),
    ceilLayer: new Uint16Array(total),
    fq: [
      new Uint8Array(total),
      new Uint8Array(total),
      new Uint8Array(total),
      new Uint8Array(total),
    ],
    cq: [
      new Uint8Array(total),
      new Uint8Array(total),
      new Uint8Array(total),
      new Uint8Array(total),
    ],
    flipFloor: new Uint8Array(total),
    flipCeil: new Uint8Array(total),
  };
};

const mergeColumnVaultCuts = (
  cuts: readonly VaultCutSample[],
  top: number,
): readonly VaultCutSample[] => {
  const valid = cuts
    .filter((c) => c.floorY < top - 0.5 && c.ceilingY > c.floorY + 0.5)
    .sort((a, b) => a.floorY - b.floorY);
  if (valid.length <= 1) return valid;
  const merged: VaultCutSample[] = [valid[0]!];
  for (let i = 1; i < valid.length; i += 1) {
    const cur = valid[i]!;
    const prev = merged[merged.length - 1]!;
    if (cur.floorY <= prev.ceilingY) {
      merged[merged.length - 1] = {
        ...prev,
        ceilingY: Math.max(prev.ceilingY, cur.ceilingY),
        ceilLayer: cur.ceilingY > prev.ceilingY ? cur.ceilLayer : prev.ceilLayer,
        isPortal: prev.isPortal || cur.isPortal,
      };
    } else {
      merged.push(cur);
    }
  }
  return merged;
};

const collectSubCapStacks = (
  product: WorldProduct,
  surfaceHeights: Float32Array,
  originX: number,
  originZ: number,
  stepM: number,
  n: number,
): { readonly stacks: (readonly VaultCutSample[])[]; readonly maxLayers: number } => {
  const stacks: (readonly VaultCutSample[])[] = new Array(n * n);
  let maxLayers = 0;
  for (let lz = 0; lz < n; lz += 1) {
    const wz = originZ + (lz + 0.5) * stepM;
    for (let lx = 0; lx < n; lx += 1) {
      const idx = lz * n + lx;
      const wx = originX + (lx + 0.5) * stepM;
      const merged = mergeColumnVaultCuts(
        collectVaultCutsAtPoint(product.caves, wx, wz, stepM),
        surfaceHeights[idx]!,
      );
      stacks[idx] = merged;
      if (merged.length > maxLayers) maxLayers = merged.length;
    }
  }
  return { stacks, maxLayers };
};

const fillSubCapLayer = (
  stacks: readonly (readonly VaultCutSample[])[],
  layerIdx: number,
  grid: SubCapGrid,
): void => {
  grid.valid.fill(0);
  for (let idx = 0; idx < stacks.length; idx += 1) {
    const sample = stacks[idx]![layerIdx];
    if (!sample) continue;
    grid.valid[idx] = 1;
    grid.floorY[idx] = sample.floorY;
    grid.ceilY[idx] = sample.ceilingY;
    grid.floorLayer[idx] = sample.floorLayer;
    grid.ceilLayer[idx] = sample.ceilLayer;
  }
};

const neighborSolid = (
  grid: SubCapGrid,
  surfaceHeights: Float32Array,
  lx: number,
  lz: number,
  y: number,
  isCeil: boolean,
): 0 | 1 => {
  if (lx < 0 || lz < 0 || lx >= grid.n || lz >= grid.n) return 1;
  const idx = lz * grid.n + lx;
  if (!grid.valid[idx]) return 1;
  return isCeil
    ? grid.ceilY[idx]! < y - 0.2
      ? 1
      : 0
    : grid.floorY[idx]! > y + 0.2 || grid.ceilY[idx]! >= surfaceHeights[idx]!
      ? 1
      : 0;
};

const quant15 = (v: number): number => Math.round(clamp01(v) * 15);
const dequant15 = (q: number): number => q / 15;

const computeSubCornerAOs = (grid: SubCapGrid, surfaceHeights: Float32Array): void => {
  const { n } = grid;
  for (let lz = 0; lz < n; lz += 1) {
    for (let lx = 0; lx < n; lx += 1) {
      const idx = lz * n + lx;
      if (!grid.valid[idx]) continue;
      const fy = grid.floorY[idx]!;
      const cy = grid.ceilY[idx]!;
      const corners: readonly (readonly [number, number])[] = [
        [-1, -1],
        [-1, 1],
        [1, 1],
        [1, -1],
      ];
      const fA = [0, 0, 0, 0];
      const cA = [0, 0, 0, 0];
      for (let k = 0; k < 4; k += 1) {
        const [dx, dz] = corners[k]!;
        const fs1 = neighborSolid(grid, surfaceHeights, lx + dx, lz, fy, false);
        const fs2 = neighborSolid(grid, surfaceHeights, lx, lz + dz, fy, false);
        const fc = neighborSolid(grid, surfaceHeights, lx + dx, lz + dz, fy, false);
        fA[k] = TOP_AO_LEVELS[voxelAoLevel(fs1, fs2, fc)]!;
        grid.fq[k]![idx] = quant15(fA[k]!);
        const cs1 = neighborSolid(grid, surfaceHeights, lx + dx, lz, cy, true);
        const cs2 = neighborSolid(grid, surfaceHeights, lx, lz + dz, cy, true);
        const cc = neighborSolid(grid, surfaceHeights, lx + dx, lz + dz, cy, true);
        cA[k] = TOP_AO_LEVELS[voxelAoLevel(cs1, cs2, cc)]! * 0.9;
        grid.cq[k]![idx] = quant15(cA[k]!);
      }
      grid.flipFloor[idx] = aoQuadFlip(fA[0]!, fA[1]!, fA[2]!, fA[3]!) ? 1 : 0;
      grid.flipCeil[idx] = aoQuadFlip(cA[0]!, cA[1]!, cA[2]!, cA[3]!) ? 1 : 0;
    }
  }
};

const canMergeSubCell = (
  grid: SubCapGrid,
  vis: Uint8Array,
  start: number,
  cand: number,
  isCeil: boolean,
  maxY: Float32Array,
): boolean => {
  if (!grid.valid[cand] || vis[cand]) return false;
  const ys = isCeil ? grid.ceilY : grid.floorY;
  const ls = isCeil ? grid.ceilLayer : grid.floorLayer;
  const qs = isCeil ? grid.cq : grid.fq;
  if (isCeil && ys[cand]! >= maxY[cand]!) return false;
  if (ys[cand] !== ys[start] || ls[cand] !== ls[start]) return false;
  return (
    qs[0]![cand] === qs[0]![start] &&
    qs[1]![cand] === qs[1]![start] &&
    qs[2]![cand] === qs[2]![start] &&
    qs[3]![cand] === qs[3]![start]
  );
};

const canExtendSubRow = (
  grid: SubCapGrid,
  vis: Uint8Array,
  start: number,
  rowZ: number,
  lx: number,
  w: number,
  isCeil: boolean,
  maxY: Float32Array,
): boolean => {
  for (let dx = 0; dx < w; dx += 1) {
    if (!canMergeSubCell(grid, vis, start, rowZ * grid.n + lx + dx, isCeil, maxY)) return false;
  }
  return true;
};

const measureSubRunRect = (
  grid: SubCapGrid,
  vis: Uint8Array,
  lx: number,
  lz: number,
  isCeil: boolean,
  maxY: Float32Array,
): readonly [number, number] => {
  const { n } = grid;
  const start = lz * n + lx;
  let w = 1;
  while (lx + w < n && canMergeSubCell(grid, vis, start, start + w, isCeil, maxY)) w += 1;
  let h = 1;
  while (lz + h < n && canExtendSubRow(grid, vis, start, lz + h, lx, w, isCeil, maxY)) h += 1;
  for (let dz = 0; dz < h; dz += 1) {
    for (let dx = 0; dx < w; dx += 1) vis[(lz + dz) * n + lx + dx] = 1;
  }
  return [w, h];
};

const emitMergedSubQuad = (
  product: WorldProduct,
  grid: SubCapGrid,
  start: number,
  x0: number,
  z0: number,
  sx: number,
  sz: number,
  isCeil: boolean,
  buf: TerrainMeshBuffers,
): void => {
  const ys = isCeil ? grid.ceilY : grid.floorY;
  const ls = isCeil ? grid.ceilLayer : grid.floorLayer;
  const qs = isCeil ? grid.cq : grid.fq;
  const flips = isCeil ? grid.flipCeil : grid.flipFloor;
  const [x1, z1, y] = [x0 + sx, z0 + sz, ys[start]!];
  const uv1 = aoQuadUv1(
    dequant15(qs[0]![start]!),
    dequant15(qs[1]![start]!),
    dequant15(qs[2]![start]!),
    dequant15(qs[3]![start]!),
    ls[start]!,
  );
  const corners = isCeil
    ? [x0, y, z0, x1, y, z0, x1, y, z1, x0, y, z1]
    : [x0, y, z0, x0, y, z1, x1, y, z1, x1, y, z0];
  const normal: readonly [number, number, number] = isCeil ? [0, -1, 0] : [0, 1, 0];
  const uvs = isCeil ? [0, 0, sx, 0, sx, sz, 0, sz] : [0, 0, 0, sz, sx, sz, sx, 0];
  const sky = [
    computePointSkyAccess(product, corners[0]!, y, corners[2]!, true),
    computePointSkyAccess(product, corners[3]!, y, corners[5]!, true),
    computePointSkyAccess(product, corners[6]!, y, corners[8]!, true),
    computePointSkyAccess(product, corners[9]!, y, corners[11]!, true),
  ];
  pushTerrainQuad(buf, corners, normal, uvs, uv1, flips[start] === 1, sky);
};

const greedyMergePlane = (
  product: WorldProduct,
  grid: SubCapGrid,
  surfaceHeights: Float32Array,
  originX: number,
  originZ: number,
  stepM: number,
  isCeil: boolean,
  buf: TerrainMeshBuffers,
): void => {
  const { n } = grid;
  const vis = new Uint8Array(n * n);
  const ys = isCeil ? grid.ceilY : grid.floorY;
  for (let lz = 0; lz < n; lz += 1) {
    for (let lx = 0; lx < n; lx += 1) {
      const start = lz * n + lx;
      if (!grid.valid[start] || vis[start]) continue;
      if (isCeil && ys[start]! >= surfaceHeights[start]!) continue;
      const [w, h] = measureSubRunRect(grid, vis, lx, lz, isCeil, surfaceHeights);
      emitMergedSubQuad(
        product,
        grid,
        start,
        originX + lx * stepM,
        originZ + lz * stepM,
        w * stepM,
        h * stepM,
        isCeil,
        buf,
      );
    }
  }
};

/** Emits 2D-greedy-merged vaulted cave floors (+Y) and ceilings (-Y) with 3D corner AO & `vSkyAccess`. */
export const emitGreedySubterraneanCaps = (
  product: WorldProduct,
  surfaceHeights: Float32Array,
  n: number,
  originX: number,
  originZ: number,
  stepM: number,
  buf: TerrainMeshBuffers,
): void => {
  if (product.caves.length === 0) return;
  const { stacks, maxLayers } = collectSubCapStacks(
    product,
    surfaceHeights,
    originX,
    originZ,
    stepM,
    n,
  );
  if (maxLayers === 0) return;
  const grid = initSubCapGrid(n);
  for (let layer = 0; layer < maxLayers; layer += 1) {
    fillSubCapLayer(stacks, layer, grid);
    computeSubCornerAOs(grid, surfaceHeights);
    greedyMergePlane(product, grid, surfaceHeights, originX, originZ, stepM, false, buf);
    greedyMergePlane(product, grid, surfaceHeights, originX, originZ, stepM, true, buf);
  }
};
