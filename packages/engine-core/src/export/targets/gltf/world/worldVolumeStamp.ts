/**
 * Chunk voxel volume construction (`buildChunkVoxelVolume`): the vertical range, the empty
 * volume and the per-column stamping of terrain spans, halo columns and border walls.
 */
import type { WorldProduct } from '../../../../compiler/world/contract';
import { WORLD_MAX_VOLUME_CELLS } from '../../../../project/world/limits';
import { borderWallBottom } from './worldBorder';
import {
  isWetColumn,
  worldLod0ColumnGrid,
  writeColumnSample,
  type ChunkColumnScratch,
} from './worldColumns';
import {
  columnLayerBounds,
  columnSolidIntervals,
  expandVolumeWorldYRange,
  columnStrata,
} from './worldRisers';
import { isBuriedInsideBuildingFootprint } from './worldSkyLight';
import type { SolidInterval } from './worldSubCuts';
import { STRATA_MID_DEPTH } from './worldSurfaceTable';
import {
  type ChunkVoxelVolume,
  setVoxelLocal,
  type SubVoxelKind,
  type VolumeYRange,
} from './worldChunkVolume';

const computeVolumeYRange = (
  product: WorldProduct,
  scratch: ChunkColumnScratch,
  originX: number,
  originZ: number,
  n: number,
  stepM: number,
  stepY: number,
  alignFactor: number,
): VolumeYRange => {
  const range: [number, number] = [Infinity, -Infinity];
  for (let i = 0; i < n * n; i += 1) {
    const h = Math.round(scratch.heights[i]!);
    if (h < range[0]) range[0] = h;
    if (h > range[1]) range[1] = h;
  }
  range[0] = Math.min(range[0] - 4, Math.floor(product.heightfield.heightMin) - 4);
  range[1] += 4;
  expandVolumeWorldYRange(product, originX, originZ, n * stepM, stepM, range);
  const unit = Math.max(1, alignFactor * stepY);
  const minY = Math.floor(range[0] / unit) * unit;
  const maxY = Math.ceil((range[1] + 1) / unit) * unit;
  return { minY, maxY: Math.max(minY + unit * 2, maxY), terrainFloorY: range[0] };
};

import { sourceTable } from './surfaceRegistry';
const createEmptyVolume = (
  product: WorldProduct,
  originX: number,
  originZ: number,
  n: number,
  stepM: number,
  stepY: number,
  { minY, maxY, terrainFloorY = minY }: VolumeYRange,
): ChunkVoxelVolume => {
  const stride = n + 2;
  const height = Math.max(2, Math.ceil((maxY - minY) / stepY));
  const wordsY = Math.ceil(height / 32);
  const cells = stride * height * stride;
  if (!Number.isSafeInteger(cells) || cells > WORLD_MAX_VOLUME_CELLS)
    throw new RangeError(
      `Chunk (${originX}, ${originZ}) exceeds the voxel volume budget of ${WORLD_MAX_VOLUME_CELLS} cells (${cells} requested).`,
    );
  return {
    originX,
    originZ,
    n,
    stride,
    stepM,
    stepY,
    minY,
    terrainFloorY,
    height,
    wordsY,
    surface: sourceTable(product),
    surfaceFlags: sourceTable(product).flags,
    layers: new Uint16Array(cells),
    opaqueBits: new Uint32Array(stride * stride * wordsY),
    skyLight: new Uint8Array(cells),
    wetCol: new Uint8Array(stride * stride),
    waterTopLy: new Int16Array(stride * stride).fill(-1),
    colTops: new Int32Array(stride * stride),
    topRot90: new Uint8Array(stride * stride),
    subVoxels: [],
    subMap: new Map<number, number>(),
    haloSubKinds: new Map<number, SubVoxelKind>(),
    overhangColliders: [],
    sharedArchitectureVoxels: null,
    barkAxes: new Map(),
    lightEmitters: new Set<number>(),
  };
};

const colEdgeBorderBottom = (
  product: WorldProduct,
  scratch: ChunkColumnScratch,
  n: number,
  stepM: number,
  originX: number,
  originZ: number,
  cx: number,
  cz: number,
  topY: number,
): number => {
  const hf = product.heightfield;
  const lod0Step = worldLod0ColumnGrid(hf).step;
  const wx = originX + cx * stepM;
  const wz = originZ + cz * stepM;
  let bot = Math.round(scratch.heights[cz * n + cx]!) - 1;
  if (cx === 0)
    bot = Math.min(bot, borderWallBottom(hf, lod0Step, 'x', -1, wx, wz, wz + stepM, topY));
  if (cx === n - 1) {
    bot = Math.min(bot, borderWallBottom(hf, lod0Step, 'x', 1, wx + stepM, wz, wz + stepM, topY));
  }
  if (cz === 0)
    bot = Math.min(bot, borderWallBottom(hf, lod0Step, 'z', -1, wz, wx, wx + stepM, topY));
  if (cz === n - 1) {
    bot = Math.min(bot, borderWallBottom(hf, lod0Step, 'z', 1, wz + stepM, wx, wx + stepM, topY));
  }
  return Math.floor(bot);
};

const fillColumnInterval = (
  vol: ChunkVoxelVolume,
  cx: number,
  cz: number,
  iv: SolidInterval,
  topY: number,
  topTile: number,
  midLayer: number,
  deepLayer: number,
  isHalo = false,
): void => {
  const [from, to] = columnLayerBounds(iv, vol.minY, vol.stepY, isHalo);
  const colMidBot = topY - 1 - STRATA_MID_DEPTH;
  for (let ly = Math.max(0, from); ly < Math.min(vol.height, to); ly += 1) {
    const wy = vol.minY + ly * vol.stepY;
    const layer = wy >= topY - vol.stepY ? topTile : wy >= colMidBot ? midLayer : deepLayer;
    setVoxelLocal(vol, cx, ly, cz, layer);
  }
};

const stampOutsideWorldHalo = (
  vol: ChunkVoxelVolume,
  product: WorldProduct,
  scratch: ChunkColumnScratch,
  cx: number,
  cz: number,
  wx: number,
  wz: number,
): void => {
  const hf = product.heightfield;
  const half = hf.size * 0.5;
  const nbX = Math.max(0, Math.min(vol.n - 1, cx));
  const nbZ = Math.max(0, Math.min(vol.n - 1, cz));
  const nbTop = Math.round(scratch.heights[nbZ * vol.n + nbX]!);
  const axis = cx !== nbX ? 'x' : 'z';
  const sign = cx < 0 || cz < 0 ? -1 : 1;
  const fixed = sign < 0 ? -half : half;
  const along = axis === 'x' ? wz : wx;
  const lod0Step = worldLod0ColumnGrid(hf).step;
  const rimBot = Math.floor(
    borderWallBottom(hf, lod0Step, axis, sign, fixed, along, along + vol.stepM, nbTop),
  );
  const yHi = Math.min(vol.height - 1, Math.floor((rimBot - vol.minY) / vol.stepY) - 1);
  for (let ly = 0; ly <= yHi; ly += 1) setVoxelLocal(vol, cx, ly, cz, 1);
};

const haloColumnTop = (
  vol: ChunkVoxelVolume,
  product: WorldProduct,
  scratch: ChunkColumnScratch,
  cx: number,
  cz: number,
  wx: number,
  wz: number,
  cIdx: number,
): number => {
  writeColumnSample(product, scratch, cIdx, wx + 0.5 * vol.stepM, wz + 0.5 * vol.stepM);
  const sampleTop = Math.round(scratch.heights[cIdx]!);
  const bx = Math.max(0, Math.min(vol.n - 1, cx));
  const bz = Math.max(0, Math.min(vol.n - 1, cz));
  const bTop = Math.round(scratch.heights[bz * vol.n + bx]!);
  const axis = cx !== bx ? 'x' : 'z';
  const sign = cx < 0 || cz < 0 ? -1 : 1;
  const fixed =
    axis === 'x'
      ? vol.originX + (cx < 0 ? 0 : vol.n * vol.stepM)
      : vol.originZ + (cz < 0 ? 0 : vol.n * vol.stepM);
  const along = axis === 'x' ? vol.originZ + bz * vol.stepM : vol.originX + bx * vol.stepM;
  const lod0Step = worldLod0ColumnGrid(product.heightfield).step;
  const edgeBot = Math.floor(
    borderWallBottom(
      product.heightfield,
      lod0Step,
      axis,
      sign,
      fixed,
      along,
      along + vol.stepM,
      bTop,
    ),
  );
  return Math.min(sampleTop, edgeBot);
};

const fillColumnSpans = (
  vol: ChunkVoxelVolume,
  product: WorldProduct,
  scratch: ChunkColumnScratch,
  cx: number,
  cz: number,
  cIdx: number,
  colTop: number,
  isHalo: boolean,
  hasSub: boolean,
  floorTopAll: boolean,
): void => {
  const topTile = scratch.tiles[cIdx]!;
  const [mid, deep] = columnStrata(vol.surface, topTile, scratch.biomes[cIdx]);
  const rawBot = isHalo
    ? vol.minY
    : colEdgeBorderBottom(
        product,
        scratch,
        vol.n,
        vol.stepM,
        vol.originX,
        vol.originZ,
        cx,
        cz,
        colTop,
      );
  const bot = Math.min(vol.minY, rawBot);
  const cxW = vol.originX + (cx + 0.5) * vol.stepM;
  const czW = vol.originZ + (cz + 0.5) * vol.stepM;
  const intervals: readonly SolidInterval[] = hasSub
    ? columnSolidIntervals(product, cxW, czW, colTop, bot, vol.stepM)
    : [[bot, colTop]];
  for (const iv of intervals) {
    fillColumnInterval(vol, cx, cz, iv, colTop, topTile, mid, deep, isHalo || floorTopAll);
  }
};

const recordColumnMeta = (
  vol: ChunkVoxelVolume,
  scratch: ChunkColumnScratch,
  pIdx: number,
  cIdx: number,
  colTop: number,
  isHalo: boolean,
): void => {
  vol.colTops[pIdx] = colTop;
  const waterTop = scratch.waterTops[cIdx]!;
  const wet = isWetColumn(scratch.heights[cIdx]!, waterTop);
  vol.wetCol[pIdx] = wet ? 1 : 0;
  vol.waterTopLy[pIdx] = wet ? Math.ceil((waterTop - vol.minY) / vol.stepY) - 1 : -1;
  if (vol.topRot90) vol.topRot90[pIdx] = isHalo ? 0 : (scratch.flags[cIdx]! & 16) !== 0 ? 1 : 0;
};

const stampColumn = (
  vol: ChunkVoxelVolume,
  product: WorldProduct,
  scratch: ChunkColumnScratch,
  cx: number,
  cz: number,
  hasSub: boolean,
  hasBuildings: boolean,
  floorTopAll = false,
): void => {
  const half = product.heightfield.size * 0.5;
  const [wx, wz] = [vol.originX + cx * vol.stepM, vol.originZ + cz * vol.stepM];
  const isHalo = cx < 0 || cx >= vol.n || cz < 0 || cz >= vol.n;
  const cIdx = isHalo ? vol.n * vol.n : cz * vol.n + cx;
  if (isHalo && (wx < -half || wx >= half || wz < -half || wz >= half)) {
    stampOutsideWorldHalo(vol, product, scratch, cx, cz, wx, wz);
    return;
  }
  const colTop = isHalo
    ? haloColumnTop(vol, product, scratch, cx, cz, wx, wz, cIdx)
    : Math.round(scratch.heights[cIdx]!);
  const pIdx = (cz + 1) * vol.stride + (cx + 1);
  recordColumnMeta(vol, scratch, pIdx, cIdx, colTop, isHalo);
  const [cxW, czW] = [wx + 0.5 * vol.stepM, wz + 0.5 * vol.stepM];
  if (!isHalo && hasBuildings && isBuriedInsideBuildingFootprint(product, cxW, czW, colTop)) {
    return;
  }
  fillColumnSpans(vol, product, scratch, cx, cz, cIdx, colTop, isHalo, hasSub, floorTopAll);
};

export const buildChunkVoxelVolume = (
  product: WorldProduct,
  scratch: ChunkColumnScratch,
  originX: number,
  originZ: number,
  n: number,
  stepM: number,
  alignFactor = 1,
  forcedRange?: VolumeYRange,
  stepY = stepM,
  floorTopAll = false,
): ChunkVoxelVolume => {
  const range =
    forcedRange ??
    computeVolumeYRange(product, scratch, originX, originZ, n, stepM, stepY, alignFactor);
  const vol = createEmptyVolume(product, originX, originZ, n, stepM, stepY, range);
  const hasSub =
    product.caves.length > 0 ||
    product.settlements.some((s) =>
      s.placements.some((p) => (p.subterraneanVolumes?.length ?? 0) > 0),
    );
  const hasBuildings = product.settlements.some((s) => s.placements.length > 0);
  for (let cz = -1; cz <= n; cz += 1) {
    for (let cx = -1; cx <= n; cx += 1) {
      stampColumn(vol, product, scratch, cx, cz, hasSub, hasBuildings, floorTopAll);
    }
  }
  return vol;
};
