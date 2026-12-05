import type { WorldProduct } from '../../../../compiler/world/contract';
import { pushQuadDepth, pushQuadFlat, pushQuadUv1, type GreedyMeshBuffers } from './worldBuffer';
import { isWetColumn, sampleVoxelColumnWater } from './worldColumns';
import type { RegionDownsample } from './worldPyramid';
import {
  applyBridgeWaterCaps,
  createWaterFlowSampler,
  populateWaterFlowGrid,
  type WaterFlowSampler,
} from './worldWaterFlow';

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

const FALL_FLOW_SPEED = 2.6;
const CHUTE_THICKNESS_M = 0.25;
const CHUTE_EDGE_INSET_M = 0.02;

const pushChuteFace = (
  buf: GreedyMeshBuffers,
  c0: readonly [number, number, number],
  c1: readonly [number, number, number],
  c2: readonly [number, number, number],
  c3: readonly [number, number, number],
  n: readonly [number, number, number],
  flowX: number,
  flowZ: number,
): void => {
  pushQuadFlat(
    buf,
    c0[0],
    c0[1],
    c0[2],
    c1[0],
    c1[1],
    c1[2],
    c2[0],
    c2[1],
    c2[2],
    c3[0],
    c3[1],
    c3[2],
    n[0],
    n[1],
    n[2],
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
    1,
  );
  pushQuadUv1(buf, flowX, flowZ);
  pushQuadDepth(buf, 0.55, 0.55, 0.55, 0.55);
};

const pushChuteCheeks = (
  buf: GreedyMeshBuffers,
  c: readonly [number, number, number, number, number, number, number, number],
  y: readonly [number, number, number, number],
  p: readonly [number, number],
): void => {
  pushChuteFace(
    buf,
    [c[0], y[0], c[1]],
    [c[4], y[0], c[5]],
    [c[4], y[2], c[5]],
    [c[0], y[2], c[1]],
    [-p[0], 0, -p[1]],
    0,
    FALL_FLOW_SPEED,
  );
  pushChuteFace(
    buf,
    [c[6], y[1], c[7]],
    [c[2], y[1], c[3]],
    [c[2], y[3], c[3]],
    [c[6], y[3], c[7]],
    [p[0], 0, p[1]],
    0,
    FALL_FLOW_SPEED,
  );
};

/** Emits a volumetric 0.25m-thick 3D voxel-hugging chute (top sill + front cascade + 2 sealed side cheeks). */
export const pushVolumetricCascadeChute = (
  buf: GreedyMeshBuffers,
  ax: number,
  az: number,
  bx: number,
  bz: number,
  loA: number,
  loB: number,
  hiA: number,
  hiB: number,
  dirX: number,
  dirZ: number,
): void => {
  const [rawSx, rawSz] = [bx - ax, bz - az];
  const rawLen = Math.hypot(rawSx, rawSz) || 1;
  const [px, pz] = [rawSx / rawLen, rawSz / rawLen];
  const inset = rawLen > CHUTE_EDGE_INSET_M * 4 ? CHUTE_EDGE_INSET_M : 0;
  const [iax, iaz, ibx, ibz] = [ax + px * inset, az + pz * inset, bx - px * inset, bz - pz * inset];
  const [fx0, fz0, fx1, fz1] = [
    iax + dirX * CHUTE_THICKNESS_M,
    iaz + dirZ * CHUTE_THICKNESS_M,
    ibx + dirX * CHUTE_THICKNESS_M,
    ibz + dirZ * CHUTE_THICKNESS_M,
  ];
  pushChuteFace(
    buf,
    [fx0, loA, fz0],
    [fx1, loB, fz1],
    [fx1, hiB, fz1],
    [fx0, hiA, fz0],
    [dirX, 0, dirZ],
    0,
    FALL_FLOW_SPEED,
  );
  pushChuteFace(
    buf,
    [iax, hiA, iaz],
    [fx0, hiA, fz0],
    [fx1, hiB, fz1],
    [ibx, hiB, ibz],
    [0, 1, 0],
    dirX * FALL_FLOW_SPEED,
    dirZ * FALL_FLOW_SPEED,
  );
  pushChuteCheeks(buf, [iax, iaz, ibx, ibz, fx0, fz0, fx1, fz1], [loA, loB, hiA, hiB], [px, pz]);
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

/** Emits an upward-facing flat water quad `[x0..x1, z0..z1]` at height `level`. */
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

const waterfallHitsBridge = (
  wf: WorldProduct['waterfalls'][number],
  bridges: WorldProduct['bridges'],
): boolean => {
  const mx = (wf.top[0] + wf.bottom[0]) * 0.5;
  const mz = (wf.top[2] + wf.bottom[2]) * 0.5;
  return bridges.some((b) => {
    const r = b.span * 0.65 + 2;
    return (
      Math.hypot(mx - b.position[0], mz - b.position[2]) <= r ||
      Math.hypot(wf.top[0] - b.position[0], wf.top[2] - b.position[2]) <= r ||
      Math.hypot(wf.bottom[0] - b.position[0], wf.bottom[2] - b.position[2]) <= r
    );
  });
};

const chuteSpanFitsTerrain = (
  product: WorldProduct,
  tx: number,
  tz: number,
  px: number,
  pz: number,
  ux: number,
  uz: number,
  topY: number,
): boolean => {
  const ox = ux * CHUTE_THICKNESS_M;
  const oz = uz * CHUTE_THICKNESS_M;
  const xs = [tx - px, tx + px, tx - px + ox, tx + px + ox];
  const zs = [tz - pz, tz + pz, tz - pz + oz, tz + pz + oz];
  const x0 = Math.floor(Math.min(...xs) + 0.36) + 0.5;
  const x1 = Math.max(...xs) - 0.36;
  const z0 = Math.floor(Math.min(...zs) + 0.36) + 0.5;
  const z1 = Math.max(...zs) - 0.36;
  for (let cz = z0; cz <= z1 + 1e-4; cz += 1) {
    for (let cx = x0; cx <= x1 + 1e-4; cx += 1) {
      const c = sampleVoxelColumnWater(product, cx, cz);
      const wet = isWetColumn(c.height, c.waterLevel);
      if (wet && topY < c.height + 0.88 - 1e-4) return false;
      if (!wet && Math.abs(topY - c.height) < 0.02) return false;
    }
  }
  return true;
};

const emitSingleWaterfallChute = (
  product: WorldProduct,
  wf: WorldProduct['waterfalls'][number],
  buf: GreedyMeshBuffers,
): void => {
  const [dx, dz] = wf.direction;
  const dLen = Math.hypot(dx, dz) || 1;
  const [ux, uz] = [dx / dLen, dz / dLen];
  const [tx, ty, tz] = wf.top;
  const topCol = sampleVoxelColumnWater(product, tx, tz);
  let topY = isWetColumn(topCol.height, topCol.waterLevel)
    ? topCol.waterLevel
    : Math.floor(ty) + 0.88;
  if (Math.abs(topY - Math.round(topY)) < 0.02) topY += 0.12;
  const botY = Math.min(topY - 0.25, wf.bottom[1]);
  if (topY - botY <= 0.15) return;
  const halfW = wf.width * 0.5;
  const scale = [1, 0.75, 0.5, 0.3].find((s) =>
    chuteSpanFitsTerrain(product, tx, tz, uz * halfW * s, -ux * halfW * s, ux, uz, topY),
  );
  if (!scale) return;
  const [perpX, perpZ] = [uz * halfW * scale, -ux * halfW * scale];
  pushVolumetricCascadeChute(
    buf,
    tx - perpX,
    tz - perpZ,
    tx + perpX,
    tz + perpZ,
    botY,
    botY,
    topY,
    topY,
    ux,
    uz,
  );
};

const RIVER_BANK_TUCK_M = 0.35;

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

/** Computes `[x-, x+, z-, z+]` bank-tuck offsets (`0.35m` max) into adjacent dry risers. */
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

/** Emits volumetric 3D voxel-hugging waterfall chutes for compiled cliff waterfalls inside chunk bounds. */
export const emitWaterfallChutes = (
  product: WorldProduct,
  originX: number,
  originZ: number,
  spanM: number,
  buf: GreedyMeshBuffers,
): void => {
  for (const wf of product.waterfalls) {
    if (waterfallHitsBridge(wf, product.bridges)) continue;
    const inX = wf.top[0] >= originX && wf.top[0] < originX + spanM;
    const inZ = wf.top[2] >= originZ && wf.top[2] < originZ + spanM;
    if (inX && inZ) emitSingleWaterfallChute(product, wf, buf);
  }
};
