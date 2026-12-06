import type { WorldProduct } from '../../../../compiler/world/contract';
import { packWaterDepth } from './worldBuffer';
import { isWetColumn, sampleVoxelColumnWater } from './worldColumns';
import { sampleMarineBlend } from './worldWaterHalo';
import { sampleDownsampledWaterColumn, type RegionDownsample } from './worldPyramid';
import {
  WATER_DROP_THRESHOLD,
  applyBridgeWaterCaps,
  axisSlope,
  bridgeWaterCap,
  cornerReachMask,
  createWaterFlowSampler,
  populateWaterFlowGrid,
  solveCornerMask,
  type WaterCellSample,
  type WaterFlowSampler,
} from './worldWaterFlow';

const RIVER_BANK_TUCK_M = 0.25;
const CORNER_OFFSETS = [
  [-1, -1],
  [0, -1],
  [-1, 0],
  [0, 0],
] as const;

const WATER_HALO_PAD = 2;

export interface WaterGrid {
  readonly product: WorldProduct;
  readonly heights: Float32Array;
  readonly waterTops: Float32Array;
  readonly n: number;
  readonly haloN: number;
  readonly originX: number;
  readonly originZ: number;
  readonly stepM: number;
  readonly flowX: Float32Array;
  readonly flowZ: Float32Array;
  readonly isRiver: Uint8Array;
  readonly sampler: WaterFlowSampler;
  readonly smoothRivers: boolean;
  readonly downsample?: RegionDownsample;
}

export interface SolvedCorner {
  readonly mask: number;
  readonly y: number;
  readonly px: number;
  readonly pz: number;
  readonly fx: number;
  readonly fz: number;
  readonly depth: number;
  readonly marine: number;
  readonly packedDepth: number;
  readonly tuckX: number;
  readonly tuckZ: number;
  readonly crestMask: number;
  readonly nx: number;
  readonly ny: number;
  readonly nz: number;
}

type FourCells = readonly [WaterCellSample, WaterCellSample, WaterCellSample, WaterCellSample];

interface CornerSlot {
  readonly cells: FourCells;
  readonly bySeed: [
    SolvedCorner | null,
    SolvedCorner | null,
    SolvedCorner | null,
    SolvedCorner | null,
  ];
}

export interface CornerTable {
  readonly stride: number;
  readonly slots: (CornerSlot | undefined)[];
}

const sampleOutsideColumn = (
  product: WorldProduct,
  wx: number,
  wz: number,
  cellOx: number,
  cellOz: number,
  stepM: number,
  downsample?: RegionDownsample,
) =>
  downsample
    ? sampleDownsampledWaterColumn(product, cellOx, cellOz, stepM, downsample)
    : sampleVoxelColumnWater(product, wx, wz);

const buildHaloWaterArrays = (
  product: WorldProduct,
  heights: Float32Array,
  waterTops: Float32Array,
  n: number,
  originX: number,
  originZ: number,
  stepM: number,
  downsample?: RegionDownsample,
): {
  readonly haloN: number;
  readonly haloHeights: Float32Array;
  readonly haloWaterTops: Float32Array;
} => {
  const haloN = n + WATER_HALO_PAD * 2;
  const haloHeights = new Float32Array(haloN * haloN);
  const haloWaterTops = new Float32Array(haloN * haloN);
  for (let hz = 0; hz < haloN; hz += 1) {
    const z = hz - WATER_HALO_PAD;
    const wz = originZ + (z + 0.5) * stepM;
    const inZ = z >= 0 && z < n;
    for (let hx = 0; hx < haloN; hx += 1) {
      const x = hx - WATER_HALO_PAD;
      const dst = hz * haloN + hx;
      if (inZ && x >= 0 && x < n) {
        const src = z * n + x;
        haloHeights[dst] = heights[src]!;
        haloWaterTops[dst] = waterTops[src]!;
        continue;
      }
      const col = sampleOutsideColumn(
        product,
        originX + (x + 0.5) * stepM,
        wz,
        originX + x * stepM,
        originZ + z * stepM,
        stepM,
        downsample,
      );
      haloHeights[dst] = col.height;
      haloWaterTops[dst] = col.waterLevel;
    }
  }
  return { haloN, haloHeights, haloWaterTops };
};

export const buildWaterGrid = (
  product: WorldProduct,
  heights: Float32Array,
  waterTops: Float32Array,
  n: number,
  originX: number,
  originZ: number,
  stepM: number,
  smoothRivers: boolean,
  downsample?: RegionDownsample,
): WaterGrid => {
  const sampler = createWaterFlowSampler(product);
  const { haloN, haloHeights, haloWaterTops } = buildHaloWaterArrays(
    product,
    heights,
    waterTops,
    n,
    originX,
    originZ,
    stepM,
    downsample,
  );
  const haloOx = originX - WATER_HALO_PAD * stepM;
  const haloOz = originZ - WATER_HALO_PAD * stepM;
  const { flowX, flowZ, isRiver } = populateWaterFlowGrid(
    haloHeights,
    haloWaterTops,
    haloN,
    haloOx,
    haloOz,
    stepM,
    sampler,
    product.waterfalls,
  );
  return {
    product,
    heights: haloHeights,
    waterTops: applyBridgeWaterCaps(
      product.bridges,
      haloHeights,
      haloWaterTops,
      isRiver,
      haloN,
      haloOx,
      haloOz,
      stepM,
    ),
    n,
    haloN,
    originX,
    originZ,
    stepM,
    flowX,
    flowZ,
    isRiver,
    sampler,
    smoothRivers,
    downsample,
  };
};

const haloCellIndex = (grid: WaterGrid, x: number, z: number): number =>
  (z + WATER_HALO_PAD) * grid.haloN + (x + WATER_HALO_PAD);

export const isWetCell = (grid: WaterGrid, x: number, z: number): boolean => {
  const idx = haloCellIndex(grid, x, z);
  return isWetColumn(grid.heights[idx]!, grid.waterTops[idx]!);
};

export const cellSampleAt = (grid: WaterGrid, x: number, z: number): WaterCellSample => {
  const { haloN, originX, originZ, stepM } = grid;
  const [hx, hz] = [x + WATER_HALO_PAD, z + WATER_HALO_PAD];
  if (hx >= 0 && hz >= 0 && hx < haloN && hz < haloN) {
    const idx = hz * haloN + hx;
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
  const col = sampleOutsideColumn(
    grid.product,
    wx,
    wz,
    originX + x * stepM,
    originZ + z * stepM,
    stepM,
    grid.downsample,
  );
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

export const createCornerTable = (n: number): CornerTable => ({
  stride: n + 1,
  slots: new Array<CornerSlot | undefined>((n + 1) * (n + 1)),
});

const sampleCornerCells = (grid: WaterGrid, vx: number, vz: number): FourCells => [
  cellSampleAt(grid, vx + CORNER_OFFSETS[0][0], vz + CORNER_OFFSETS[0][1]),
  cellSampleAt(grid, vx + CORNER_OFFSETS[1][0], vz + CORNER_OFFSETS[1][1]),
  cellSampleAt(grid, vx + CORNER_OFFSETS[2][0], vz + CORNER_OFFSETS[2][1]),
  cellSampleAt(grid, vx + CORNER_OFFSETS[3][0], vz + CORNER_OFFSETS[3][1]),
];

const getCornerSlot = (
  grid: WaterGrid,
  table: CornerTable,
  vx: number,
  vz: number,
): CornerSlot | null => {
  if (vx < 0 || vz < 0 || vx >= table.stride || vz >= table.stride) return null;
  const idx = vz * table.stride + vx;
  let slot = table.slots[idx];
  if (!slot) {
    slot = { cells: sampleCornerCells(grid, vx, vz), bySeed: [null, null, null, null] };
    table.slots[idx] = slot;
  }
  return slot;
};

const cornerCellsAt = (grid: WaterGrid, table: CornerTable, vx: number, vz: number): FourCells =>
  getCornerSlot(grid, table, vx, vz)?.cells ?? sampleCornerCells(grid, vx, vz);

const cornerWaterDepth = (cells: FourCells, mask: number, surfaceY: number): number => {
  let [wetCount, hasRiver, maxBed] = [0, false, -Infinity];
  for (let k = 0; k < 4; k += 1) {
    const col = cells[k]!;
    if (!col.wet) continue;
    wetCount += 1;
    if (((mask >> k) & 1) !== 0 && col.isRiver) hasRiver = true;
    if (
      col.waterLevel < surfaceY + WATER_DROP_THRESHOLD &&
      col.height < surfaceY &&
      col.height > maxBed
    ) {
      maxBed = col.height;
    }
  }
  if ((!hasRiver && wetCount < 4) || wetCount === 0) return 0;
  const depth = maxBed > -Infinity ? Math.max(0.35, surfaceY - maxBed) : 0.35;
  return Math.max(0.35, wetCount < 4 ? depth * 0.75 : depth);
};

const cornerDropFlags = (cells: FourCells, mask: number, y: number, hasRiver: boolean) => {
  const inM = (k: number): boolean => ((mask >> k) & 1) !== 0;
  const isDrop = (a: number, b: number): boolean =>
    inM(a) && !inM(b) && cells[b]!.wet && cells[b]!.waterLevel < y;
  const isSplit = (a: number, b: number): boolean => inM(a) && !inM(b) && cells[b]!.wet;
  const hasSplitX = isSplit(0, 1) || isSplit(2, 3) || isSplit(1, 0) || isSplit(3, 2);
  const hasSplitZ = isSplit(0, 2) || isSplit(1, 3) || isSplit(2, 0) || isSplit(3, 1);
  let isCrest =
    isDrop(0, 1) ||
    isDrop(2, 3) ||
    isDrop(1, 0) ||
    isDrop(3, 2) ||
    isDrop(0, 2) ||
    isDrop(1, 3) ||
    isDrop(2, 0) ||
    isDrop(3, 1);
  for (let k = 0; k < 4 && !isCrest; k += 1) {
    if (inM(k)) continue;
    const nb = cells[k]!;
    if ((nb.wet && nb.waterLevel < y) || (!nb.wet && hasRiver && nb.height < y - 0.05)) {
      isCrest = true;
    }
  }
  return { hasSplitX, hasSplitZ, crestMask: isCrest ? 1 : 0 };
};

const resolveAxisBankTuck = (
  blocked: boolean,
  negPair: boolean,
  posPair: boolean,
  t: number,
): number => {
  if (blocked || negPair === posPair) return 0;
  return posPair ? t : -t;
};

const cornerBankTuck = (
  cells: FourCells,
  mask: number,
  y: number,
  stepM: number,
  hasRiver: boolean,
  smoothRivers: boolean,
  hasSplitX: boolean,
  hasSplitZ: boolean,
): readonly [number, number] => {
  if (!smoothRivers || !hasRiver || hasSplitX || hasSplitZ) return [0, 0];
  const inM = (k: number): boolean => ((mask >> k) & 1) !== 0;
  const isDry = (k: number): boolean => !cells[k]!.wet && cells[k]!.height >= y - 0.05;
  const t = Math.min(RIVER_BANK_TUCK_M, stepM * 0.45);
  const tuckX = resolveAxisBankTuck(
    false,
    (inM(1) && isDry(0)) || (inM(3) && isDry(2)),
    (inM(0) && isDry(1)) || (inM(2) && isDry(3)),
    t,
  );
  const tuckZ = resolveAxisBankTuck(
    false,
    (inM(2) && isDry(0)) || (inM(3) && isDry(1)),
    (inM(0) && isDry(2)) || (inM(1) && isDry(3)),
    t,
  );
  return [tuckX, tuckZ];
};

const cornerHeightInReach = (
  grid: WaterGrid,
  table: CornerTable,
  vx: number,
  vz: number,
  refLevel: number,
): number | null => {
  const cells = cornerCellsAt(grid, table, vx, vz);
  let best = -1;
  let bestDiff = Infinity;
  for (let k = 0; k < 4; k += 1) {
    const c = cells[k]!;
    if (!c.wet) continue;
    const diff = Math.abs(c.waterLevel - refLevel);
    if (diff < WATER_DROP_THRESHOLD && diff < bestDiff) {
      bestDiff = diff;
      best = k;
    }
  }
  if (best < 0) return null;
  const mask = cornerReachMask(cells, best, grid.smoothRivers);
  return solveCornerMask(cells, mask, grid.smoothRivers).y;
};

const cornerSmoothNormal = (
  grid: WaterGrid,
  table: CornerTable,
  vx: number,
  vz: number,
  yC: number,
): readonly [number, number, number] => {
  const dx = axisSlope(
    cornerHeightInReach(grid, table, vx - 1, vz, yC),
    yC,
    cornerHeightInReach(grid, table, vx + 1, vz, yC),
    grid.stepM,
  );
  const dz = axisSlope(
    cornerHeightInReach(grid, table, vx, vz - 1, yC),
    yC,
    cornerHeightInReach(grid, table, vx, vz + 1, yC),
    grid.stepM,
  );
  const len = Math.hypot(-dx, 1, -dz) || 1;
  return [-dx / len, 1 / len, -dz / len];
};

const buildSolvedCorner = (
  grid: WaterGrid,
  table: CornerTable,
  vx: number,
  vz: number,
  cells: FourCells,
  mask: number,
): SolvedCorner => {
  const { y, fx: rawFx, fz: rawFz } = solveCornerMask(cells, mask, grid.smoothRivers);
  let hasRiver = false;
  for (let k = 0; k < 4; k += 1) {
    if (((mask >> k) & 1) !== 0 && cells[k]!.isRiver) hasRiver = true;
  }
  const depth = cornerWaterDepth(cells, mask, y);
  const { hasSplitX, hasSplitZ, crestMask } = cornerDropFlags(cells, mask, y, hasRiver);
  const [tuckX, tuckZ] = cornerBankTuck(
    cells,
    mask,
    y,
    grid.stepM,
    hasRiver,
    grid.smoothRivers,
    hasSplitX,
    hasSplitZ,
  );
  const [px, pz] = [grid.originX + vx * grid.stepM + tuckX, grid.originZ + vz * grid.stepM + tuckZ];
  const marine = sampleMarineBlend(grid.product, px, pz, y, hasRiver);
  const rawMag = Math.hypot(rawFx, rawFz);
  const cascBoost = crestMask >= 0.5 && rawMag > 1e-4 && rawMag < 1.9 ? 1.9 / rawMag : 1;
  const flowScale = (1 - 0.72 * marine) * cascBoost;
  const [rawNx, rawNy, rawNz] = cornerSmoothNormal(grid, table, vx, vz, y);
  const clampedNy = Math.max(0.35, rawNy);
  const nLen = Math.hypot(rawNx, clampedNy, rawNz) || 1;
  return {
    mask,
    y,
    px,
    pz,
    fx: rawFx * flowScale,
    fz: rawFz * flowScale,
    depth,
    marine,
    packedDepth: packWaterDepth(depth, marine),
    tuckX,
    tuckZ,
    crestMask,
    nx: rawNx / nLen,
    ny: clampedNy / nLen,
    nz: rawNz / nLen,
  };
};

/** Resolves a corner `(vx, vz)` purely as a function of its coordinates and connected reach. */
export const resolveSharedCorner = (
  grid: WaterGrid,
  table: CornerTable,
  vx: number,
  vz: number,
  seedIdx: number,
): SolvedCorner => {
  const slot = getCornerSlot(grid, table, vx, vz);
  if (slot) {
    const cached = slot.bySeed[seedIdx];
    if (cached) return cached;
    const mask = cornerReachMask(slot.cells, seedIdx, grid.smoothRivers);
    const solved = buildSolvedCorner(grid, table, vx, vz, slot.cells, mask);
    for (let k = 0; k < 4; k += 1) {
      if (((mask >> k) & 1) !== 0) slot.bySeed[k] = solved;
    }
    return solved;
  }
  const cells = sampleCornerCells(grid, vx, vz);
  const mask = cornerReachMask(cells, seedIdx, grid.smoothRivers);
  return buildSolvedCorner(grid, table, vx, vz, cells, mask);
};
