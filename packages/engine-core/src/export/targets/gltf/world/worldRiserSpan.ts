import { ATLAS_TILE_UV_RECTS, atlasTileIndex } from './worldAtlas';
import { pushGreedyQuad, type GreedyMeshBuffers } from './worldBuffer';

const GRASS_TOP_IDX = atlasTileIndex('grass_top');
const GRASS_LIP_IDX = atlasTileIndex('grass_lip');
const MOSS_IDX = atlasTileIndex('moss');
const SNOW_TOP_IDX = atlasTileIndex('snow_top');
const SNOW_LIP_IDX = atlasTileIndex('snow_lip');
const DARK_BASALT_IDX = atlasTileIndex('dark_basalt');
const TERRACOTTA_IDX = atlasTileIndex('terracotta');
const ALPINE_ROCK_IDX = atlasTileIndex('alpine_rock');
const DIRT_IDX = atlasTileIndex('dirt');
const DIRT_PATH_IDX = atlasTileIndex('dirt_path');

const emitRiserSubQuad = (
  buf: GreedyMeshBuffers,
  isX: boolean,
  sign: 1 | -1,
  fixedCoord: number,
  a: number,
  b: number,
  cy: number,
  cy1: number,
  u0: number,
  uEnd: number,
  vTop: number,
  v1: number,
  shade: number,
): void => {
  const [ax, az] = [isX ? fixedCoord : a, isX ? a : fixedCoord];
  const [bx, bz] = [isX ? fixedCoord : b, isX ? b : fixedCoord];
  pushGreedyQuad(
    buf,
    [
      [ax, cy, az],
      [bx, cy, bz],
      [bx, cy1, bz],
      [ax, cy1, az],
    ],
    [isX ? sign : 0, 0, isX ? 0 : sign],
    [
      [u0, v1],
      [uEnd, v1],
      [uEnd, vTop],
      [u0, vTop],
    ],
    [0.72, 0.72, 0.96, 0.96],
    [shade, shade, shade],
  );
};

const emitRiserRow = (
  buf: GreedyMeshBuffers,
  isX: boolean,
  sign: 1 | -1,
  fixedCoord: number,
  startCoord: number,
  spanLen: number,
  cy: number,
  cy1: number,
  u0: number,
  du: number,
  vTop: number,
  v1: number,
  shade: number,
  tileM: number,
): void => {
  for (let off = 0; off < spanLen - 1e-5; off += tileM) {
    const subLen = Math.min(tileM, spanLen - off);
    const s0 = startCoord + off;
    const s1 = s0 + subLen;
    const a = isX === sign > 0 ? s1 : s0;
    const b = a === s1 ? s0 : s1;
    const uEnd = u0 + du * (subLen / tileM);
    emitRiserSubQuad(buf, isX, sign, fixedCoord, a, b, cy, cy1, u0, uEnd, vTop, v1, shade);
  }
};

const emitRiserBandByTileIdx = (
  buf: GreedyMeshBuffers,
  axis: 'x' | 'z',
  sign: 1 | -1,
  fixedCoord: number,
  startCoord: number,
  spanLen: number,
  yBot: number,
  yTop: number,
  tileIdx: number,
  shade: number,
  tileM: number,
  isLip: boolean,
): void => {
  const uvOff = tileIdx * 4;
  const u0 = ATLAS_TILE_UV_RECTS[uvOff]!;
  const v0 = ATLAS_TILE_UV_RECTS[uvOff + 1]!;
  const du = ATLAS_TILE_UV_RECTS[uvOff + 2]! - u0;
  const v1 = ATLAS_TILE_UV_RECTS[uvOff + 3]!;
  const dv = v1 - v0;
  const isX = axis === 'x';
  const vStep = isLip ? yTop - yBot : tileM;
  for (let cy = yBot; cy < yTop - 1e-5; cy += vStep) {
    const cy1 = Math.min(yTop, cy + vStep);
    const vTop = isLip ? v0 : v1 - dv * ((cy1 - cy) / tileM);
    emitRiserRow(
      buf,
      isX,
      sign,
      fixedCoord,
      startCoord,
      spanLen,
      cy,
      cy1,
      u0,
      du,
      vTop,
      v1,
      shade,
      tileM,
    );
  }
};

const resolveRiserCliffTileIdx = (topTileIdx: number, depth: number): number => {
  if (depth >= 3) return DARK_BASALT_IDX;
  if (topTileIdx === TERRACOTTA_IDX) return TERRACOTTA_IDX;
  const isSoil =
    topTileIdx === GRASS_TOP_IDX ||
    topTileIdx === MOSS_IDX ||
    topTileIdx === DIRT_IDX ||
    topTileIdx === DIRT_PATH_IDX;
  return isSoil && depth < 2 ? DIRT_IDX : ALPINE_ROCK_IDX;
};

/** Emits texel-invariant terrain riser spans partitioned into lip and cliff strata bands. */
export const emitRiserSpanByTile = (
  buf: GreedyMeshBuffers,
  axis: 'x' | 'z',
  sign: 1 | -1,
  fixedCoord: number,
  startCoord: number,
  spanLen: number,
  yBot: number,
  yTop: number,
  topTileIdx: number,
  tileM: number,
): void => {
  const hasLip =
    yTop - yBot >= 1 &&
    (topTileIdx === GRASS_TOP_IDX || topTileIdx === MOSS_IDX || topTileIdx === SNOW_TOP_IDX);
  const lowerTop = hasLip ? yTop - 1 : yTop;
  if (hasLip) {
    const lipIdx = topTileIdx === SNOW_TOP_IDX ? SNOW_LIP_IDX : GRASS_LIP_IDX;
    emitRiserBandByTileIdx(
      buf,
      axis,
      sign,
      fixedCoord,
      startCoord,
      spanLen,
      lowerTop,
      yTop,
      lipIdx,
      1,
      tileM,
      true,
    );
  }
  if (lowerTop > yBot) {
    const depth = lowerTop - yBot;
    const strataBand = (Math.floor(lowerTop / 4) & 1) === 0 ? 0.98 : 0.88;
    const cliffIdx = resolveRiserCliffTileIdx(topTileIdx, depth);
    emitRiserBandByTileIdx(
      buf,
      axis,
      sign,
      fixedCoord,
      startCoord,
      spanLen,
      yBot,
      lowerTop,
      cliffIdx,
      strataBand,
      tileM,
      false,
    );
  }
};
