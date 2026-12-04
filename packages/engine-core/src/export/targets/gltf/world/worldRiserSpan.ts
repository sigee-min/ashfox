import type { WorldProduct } from '../../../../compiler/world/contract';
import {
  ATLAS_TILE_ORIENTABLE,
  ATLAS_TILE_UV_RECTS,
  atlasTileIndex,
  atlasVariantSlot,
} from './worldAtlas';
import { familyWindow, TERRAIN_TILE_FAMILIES } from './worldAtlasPbr';
import { blockOrientation, blockVariant, worldBlockHash } from './worldBlockHash';
import { pushTerrainQuad, type TerrainMeshBuffers } from './worldBuffer';
import { computeRiserCornerAo } from './worldTerrainAo';

const GRASS_TOP_IDX = atlasTileIndex('grass_top');
const GRASS_LIP_IDX = atlasTileIndex('grass_lip');
const MOSS_IDX = atlasTileIndex('moss');
const SNOW_TOP_IDX = atlasTileIndex('snow_top');
const SNOW_LIP_IDX = atlasTileIndex('snow_lip');
const DARK_BASALT = TERRAIN_TILE_FAMILIES.dark_basalt.map(atlasTileIndex);
const ALPINE_CLIFF = TERRAIN_TILE_FAMILIES.alpine_cliff.map(atlasTileIndex);
const DARK_BASALT_IDX = DARK_BASALT[0]!;
const ALPINE_CLIFF_IDX = ALPINE_CLIFF[0]!;
const VOLCANIC_ASH_IDX = atlasTileIndex('volcanic_ash');
const TERRACOTTA_IDX = atlasTileIndex('terracotta');
const DIRT_IDX = atlasTileIndex('dirt');
const DIRT_PATH_IDX = atlasTileIndex('dirt_path');

/** Deepest layer (blocks below the column's top layer) that soil and snow columns show as dirt. */
const SOIL_DEPTH = 3;

const SOIL_TOPS: ReadonlySet<number> = new Set([
  GRASS_TOP_IDX,
  MOSS_IDX,
  DIRT_IDX,
  DIRT_PATH_IDX,
  SNOW_TOP_IDX,
]);

/**
 * Side tile (or family base index for cliff/basalt families) of the block layer whose top lies
 * `depth` whole blocks below the column top: soil and snow show a lip on the top layer and dirt
 * for the next SOIL_DEPTH layers, then alpine cliff (or dark basalt for volcanic columns).
 */
const riserLayerTile = (topTileIdx: number, depth: number): number => {
  if (topTileIdx === TERRACOTTA_IDX) return topTileIdx;
  if (topTileIdx === DARK_BASALT_IDX || topTileIdx === VOLCANIC_ASH_IDX) return DARK_BASALT_IDX;
  if (!SOIL_TOPS.has(topTileIdx) || depth > SOIL_DEPTH) return ALPINE_CLIFF_IDX;
  if (depth > 0 || topTileIdx === DIRT_IDX || topTileIdx === DIRT_PATH_IDX) return DIRT_IDX;
  return topTileIdx === SNOW_TOP_IDX ? SNOW_LIP_IDX : GRASS_LIP_IDX;
};

/**
 * One wall plane: `fixed` on `axis`, facing `sign`, cut on the world grid into tiles `tileM` wide
 * and `layerM` tall.
 */
export interface RiserFace {
  readonly axis: 'x' | 'z';
  readonly sign: 1 | -1;
  readonly fixed: number;
  readonly tileM: number;
  readonly layerM: number;
  /** Show the lip as a 1 m band on top of the wall instead of as the whole top layer. */
  readonly stretchLip: boolean;
  readonly seed: number;
  readonly product?: WorldProduct;
}

const resolveRiserFamilyTile = (
  baseTile: number,
  dir: 1 | -1,
  col: number,
  rowUp: number,
): number => {
  if (baseTile === ALPINE_CLIFF_IDX) return ALPINE_CLIFF[familyWindow(dir, col, rowUp)]!;
  if (baseTile === DARK_BASALT_IDX) return DARK_BASALT[familyWindow(dir, col, rowUp)]!;
  return baseTile;
};

const pushRiserTile = (
  buf: TerrainMeshBuffers,
  face: RiserFace,
  s0: number,
  s1: number,
  cy: number,
  cy1: number,
  baseTile: number,
  bBot: number,
  bTop: number,
  columnTop: number,
): void => {
  const isX = face.axis === 'x';
  const across = face.sign > 0 ? face.fixed - face.tileM : face.fixed;
  const dir: 1 | -1 = isX === face.sign > 0 ? -1 : 1;
  const tile = resolveRiserFamilyTile(
    baseTile,
    dir,
    Math.floor(s0 / face.tileM + 1e-6),
    Math.floor(cy / face.layerM + 1e-6),
  );
  const hash = worldBlockHash(isX ? across : s0, Math.floor(cy), isX ? s0 : across, face.seed);
  const slot = atlasVariantSlot(tile, blockVariant(hash));
  const mirror = ATLAS_TILE_ORIENTABLE[tile] === 1 && (blockOrientation(hash) & 4) !== 0;
  const off = slot * 4;
  const [u0, v0] = [ATLAS_TILE_UV_RECTS[off]!, ATLAS_TILE_UV_RECTS[off + 1]!];
  const [du, dv] = [ATLAS_TILE_UV_RECTS[off + 2]! - u0, ATLAS_TILE_UV_RECTS[off + 3]! - v0];
  const len = (s1 - s0) / face.tileM;
  const [ua, ub] = mirror ? [u0 + du * len, u0] : [u0, u0 + du * len];
  const [vb, vt] = [v0 + dv * bBot, v0 + dv * bTop];
  const a = isX === face.sign > 0 ? s1 : s0;
  const b = a === s1 ? s0 : s1;
  const [ax, az, bx, bz] = isX ? [face.fixed, a, face.fixed, b] : [a, face.fixed, b, face.fixed];
  const ao = face.product
    ? computeRiserCornerAo(
        face.product,
        face.axis,
        face.sign,
        face.fixed,
        a,
        b,
        cy,
        cy1,
        face.tileM,
        columnTop,
        baseTile === ALPINE_CLIFF_IDX || baseTile === DARK_BASALT_IDX,
      )
    : undefined;
  pushTerrainQuad(
    buf,
    [ax, cy, az, bx, cy, bz, bx, cy1, bz, ax, cy1, az],
    [isX ? face.sign : 0, 0, isX ? 0 : face.sign],
    [ua, vb, ub, vb, ub, vt, ua, vt],
    ao?.uv1,
    ao?.flip,
  );
};

/**
 * One horizontal band of a wall, cut along into world-grid tiles. The band lies inside one tile
 * layer, so its texture rows continue the layer's tile; `stretch` maps the whole tile onto the band
 * instead (the 1 m lip of a coarse LOD).
 */
const emitRiserBand = (
  buf: TerrainMeshBuffers,
  face: RiserFace,
  startCoord: number,
  spanLen: number,
  cy: number,
  cy1: number,
  tile: number,
  stretch: boolean,
  columnTop: number,
): void => {
  const layer = Math.floor(cy / face.layerM + 1e-6) * face.layerM;
  const bBot = stretch ? 1 : 1 - (cy - layer) / face.layerM;
  const bTop = stretch ? 0 : 1 - (cy1 - layer) / face.layerM;
  for (let off = 0; off < spanLen - 1e-5; off += face.tileM) {
    const s0 = startCoord + off;
    const s1 = s0 + Math.min(face.tileM, spanLen - off);
    pushRiserTile(buf, face, s0, s1, cy, cy1, tile, bBot, bTop, columnTop);
  }
};

/**
 * Emits the wall from `yBot` to `yTop` of a column whose top is `columnTop`, cut vertically on
 * world-grid layers of `layerM` (never from the span's own bottom), so walls that share a plane or
 * an edge always meet at shared vertices. Each layer takes its tile from its depth below the top.
 */
export const emitRiserSpanByTile = (
  buf: TerrainMeshBuffers,
  face: RiserFace,
  startCoord: number,
  spanLen: number,
  yBot: number,
  yTop: number,
  columnTop: number,
  topTileIdx: number,
): void => {
  let top = yTop;
  const lip = riserLayerTile(topTileIdx, 0);
  const isLip = lip === GRASS_LIP_IDX || lip === SNOW_LIP_IDX;
  if (face.stretchLip && isLip && yTop === columnTop && yTop - yBot >= 1) {
    emitRiserBand(buf, face, startCoord, spanLen, yTop - 1, yTop, lip, true, columnTop);
    top = yTop - 1;
  }
  for (let cy = yBot; cy < top - 1e-5;) {
    const cy1 = Math.min(top, (Math.floor(cy / face.layerM + 1e-6) + 1) * face.layerM);
    const tile = riserLayerTile(topTileIdx, Math.max(0, Math.round(columnTop - cy1)));
    emitRiserBand(buf, face, startCoord, spanLen, cy, cy1, tile, false, columnTop);
    cy = cy1;
  }
};
