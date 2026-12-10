import type { WorldProduct } from '../../../../compiler/world/contract';
import { isArchitectureAtlasLayer } from './worldAtlas';
import { borderWallBottom } from './worldBorder';
import type { OverhangColliderBox } from './worldColliders';
import {
  isWetColumn,
  worldLod0ColumnGrid,
  writeColumnSample,
  type ChunkColumnScratch,
} from './worldColumns';
import {
  columnSolidIntervals,
  expandVolumeWorldYRange,
  FALLBACK_STRATA,
  STRATA_INDICES,
} from './worldRisers';
import { isBuriedInsideBuildingFootprint } from './worldSkyLight';
import type { SolidInterval } from './worldSubCuts';
import { STRATA_MID_DEPTH } from './worldSurfaceTable';
import { noteHaloSubVoxel } from './worldShelter';

export type WorldWindowTone = 'amber' | 'cool' | 'warm' | 'cyan' | 'unlit';

export type SubVoxelKind =
  | 'slab'
  | 'stair'
  | 'wall'
  | 'fence'
  | 'pane'
  | 'door'
  | 'trapdoor'
  | 'lantern'
  | 'carpet'
  | 'vine'
  | 'curb'
  | 'drain';

export interface SubVoxelEntry {
  readonly x: number;
  readonly y: number;
  readonly z: number;
  readonly kind: SubVoxelKind;
  readonly layer: number;
  readonly facing: 0 | 90 | 180 | 270;
  readonly half: 'bottom' | 'top';
  readonly connMask: number;
  readonly frameLayer?: number;
  readonly windowTone?: WorldWindowTone;
}

export interface ChunkVoxelVolume {
  readonly originX: number;
  readonly originZ: number;
  readonly n: number;
  readonly stride: number;
  readonly stepM: number;
  readonly stepY: number;
  readonly minY: number;
  readonly height: number;
  readonly wordsY: number;
  readonly layers: Uint8Array;
  readonly opaqueBits: Uint32Array;
  readonly skyLight: Uint8Array;
  readonly wetCol: Uint8Array;
  readonly colTops: Int32Array;
  readonly topRot90?: Uint8Array;
  readonly subVoxels: SubVoxelEntry[];
  readonly subMap: Map<number, number>;
  /** Final sub-voxel kind per padded halo cell; core occupancy lives in `subMap`. */
  readonly haloSubKinds: Map<number, SubVoxelKind>;
  readonly overhangColliders: OverhangColliderBox[];
  readonly sharedArchitectureVoxels: Set<number> | null;
}

interface VolumeYRange {
  readonly minY: number;
  readonly maxY: number;
}

const voxelIndex = (vol: ChunkVoxelVolume, px: number, ly: number, pz: number): number =>
  (pz * vol.stride + px) * vol.height + ly;

export const bitColOffset = (vol: ChunkVoxelVolume, px: number, pz: number): number =>
  (pz * vol.stride + px) * vol.wordsY;

export const setVoxelLocal = (
  vol: ChunkVoxelVolume,
  cx: number,
  ly: number,
  cz: number,
  layer: number,
  architecture = false,
): void => {
  const px = cx + 1;
  const pz = cz + 1;
  if (px < 0 || px >= vol.stride || pz < 0 || pz >= vol.stride || ly < 0 || ly >= vol.height) {
    return;
  }
  const idx = voxelIndex(vol, px, ly, pz);
  vol.layers[idx] = layer + 1;
  if (architecture && vol.sharedArchitectureVoxels !== null && !isArchitectureAtlasLayer(layer)) {
    vol.sharedArchitectureVoxels.add(idx);
  } else vol.sharedArchitectureVoxels?.delete(idx);
  const bIdx = bitColOffset(vol, px, pz) + (ly >>> 5);
  vol.opaqueBits[bIdx] = (vol.opaqueBits[bIdx]! | (1 << (ly & 31))) >>> 0;
};

export const clearVoxelLocal = (
  vol: ChunkVoxelVolume,
  cx: number,
  ly: number,
  cz: number,
): void => {
  const px = cx + 1;
  const pz = cz + 1;
  if (px < 0 || px >= vol.stride || pz < 0 || pz >= vol.stride || ly < 0 || ly >= vol.height) {
    return;
  }
  const idx = voxelIndex(vol, px, ly, pz);
  vol.layers[idx] = 0;
  vol.sharedArchitectureVoxels?.delete(idx);
  const bIdx = bitColOffset(vol, px, pz) + (ly >>> 5);
  vol.opaqueBits[bIdx] = (vol.opaqueBits[bIdx]! & ~(1 << (ly & 31))) >>> 0;
};

const worldCellX = (vol: ChunkVoxelVolume, wx: number): number =>
  Math.floor((wx - vol.originX) / vol.stepM);
const worldCellY = (vol: ChunkVoxelVolume, wy: number): number =>
  Math.floor((wy - vol.minY) / vol.stepY);
const worldCellZ = (vol: ChunkVoxelVolume, wz: number): number =>
  Math.floor((wz - vol.originZ) / vol.stepM);

export const setVoxelWorld = (
  vol: ChunkVoxelVolume,
  wx: number,
  wy: number,
  wz: number,
  layer: number,
  architecture = false,
): void =>
  setVoxelLocal(
    vol,
    worldCellX(vol, wx),
    worldCellY(vol, wy),
    worldCellZ(vol, wz),
    layer,
    architecture,
  );

export const clearVoxelWorld = (vol: ChunkVoxelVolume, wx: number, wy: number, wz: number): void =>
  clearVoxelLocal(vol, worldCellX(vol, wx), worldCellY(vol, wy), worldCellZ(vol, wz));

export const getLayerLocal = (
  vol: ChunkVoxelVolume,
  cx: number,
  ly: number,
  cz: number,
): number => {
  const [px, pz] = [cx + 1, cz + 1];
  if (px < 0 || px >= vol.stride || pz < 0 || pz >= vol.stride || ly < 0 || ly >= vol.height) {
    return -1;
  }
  const v = vol.layers[voxelIndex(vol, px, ly, pz)]!;
  return v === 0 ? -1 : v - 1;
};

export const getLayerWorld = (vol: ChunkVoxelVolume, wx: number, wy: number, wz: number): number =>
  getLayerLocal(vol, worldCellX(vol, wx), worldCellY(vol, wy), worldCellZ(vol, wz));

export const addSubVoxelLocal = (vol: ChunkVoxelVolume, entry: SubVoxelEntry): void => {
  const inCore = entry.x >= 0 && entry.x < vol.n && entry.z >= 0 && entry.z < vol.n;
  if (!inCore) {
    noteHaloSubVoxel(vol, entry);
    return;
  }
  if (entry.y < 0 || entry.y >= vol.height) return;
  clearVoxelLocal(vol, entry.x, entry.y, entry.z);
  const key = (entry.z * vol.n + entry.x) * vol.height + entry.y;
  const prev = vol.subMap.get(key);
  if (prev !== undefined) {
    vol.subVoxels[prev] = entry;
    return;
  }
  vol.subMap.set(key, vol.subVoxels.length);
  vol.subVoxels.push(entry);
};

export const addSubVoxelWorld = (
  vol: ChunkVoxelVolume,
  wx: number,
  wy: number,
  wz: number,
  kind: SubVoxelKind,
  layer: number,
  facing: 0 | 90 | 180 | 270,
  half: 'bottom' | 'top' = 'bottom',
  connMask = 0,
): void =>
  addSubVoxelLocal(vol, {
    x: worldCellX(vol, wx),
    y: worldCellY(vol, wy),
    z: worldCellZ(vol, wz),
    kind,
    layer,
    facing,
    half,
    connMask,
  });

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
  return { minY, maxY: Math.max(minY + unit * 2, maxY) };
};

const createEmptyVolume = (
  originX: number,
  originZ: number,
  n: number,
  stepM: number,
  stepY: number,
  minY: number,
  maxY: number,
): ChunkVoxelVolume => {
  const stride = n + 2;
  const height = Math.max(2, Math.ceil((maxY - minY) / stepY));
  const wordsY = Math.ceil(height / 32);
  const cells = stride * height * stride;
  return {
    originX,
    originZ,
    n,
    stride,
    stepM,
    stepY,
    minY,
    height,
    wordsY,
    layers: new Uint8Array(cells),
    opaqueBits: new Uint32Array(stride * stride * wordsY),
    skyLight: new Uint8Array(cells),
    wetCol: new Uint8Array(stride * stride),
    colTops: new Int32Array(stride * stride),
    topRot90: new Uint8Array(stride * stride),
    subVoxels: [],
    subMap: new Map<number, number>(),
    haloSubKinds: new Map<number, SubVoxelKind>(),
    overhangColliders: [],
    sharedArchitectureVoxels: null,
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
  const yLo = Math.max(0, Math.floor((iv[0] - vol.minY) / vol.stepY));
  const rawTopIdx = isHalo
    ? Math.floor((iv[1] - vol.minY) / vol.stepY)
    : Math.ceil((iv[1] - vol.minY) / vol.stepY);
  const yHi = Math.min(vol.height - 1, rawTopIdx - 1);
  if (yHi < yLo) return;
  const colMidBot = topY - 1 - STRATA_MID_DEPTH;
  for (let ly = yLo; ly <= yHi; ly += 1) {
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
  const strata = STRATA_INDICES[topTile] ?? FALLBACK_STRATA;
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
    fillColumnInterval(
      vol,
      cx,
      cz,
      iv,
      colTop,
      topTile,
      strata[1],
      strata[2],
      isHalo || floorTopAll,
    );
  }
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
  vol.colTops[pIdx] = colTop;
  vol.wetCol[pIdx] = isWetColumn(scratch.heights[cIdx]!, scratch.waterTops[cIdx]!) ? 1 : 0;
  if (vol.topRot90) vol.topRot90[pIdx] = isHalo ? 0 : (scratch.flags[cIdx]! & 16) !== 0 ? 1 : 0;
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
  const { minY, maxY } =
    forcedRange ??
    computeVolumeYRange(product, scratch, originX, originZ, n, stepM, stepY, alignFactor);
  const vol = createEmptyVolume(originX, originZ, n, stepM, stepY, minY, maxY);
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
