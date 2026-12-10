/**
 * Crisp 16x16-per-tile pixel-art cutout leaf block sheet (64x64, 4x4 grid, 16 species slots).
 * Binary alpha in {0, 255} with ~25-30% open pixel pores, species tonal palettes,
 * and per-tile 4-pass RGB dilation under transparent texels for clean edge/mip behavior.
 * `rasterizeLeafSpeciesTile` is the single pixel source shared by world chunks and
 * standalone structure GLB cutout atlases.
 */

import {
  LEAF_SPECIES_IDS,
  LEAF_TILE_SPECS,
  type LeafBlockSpecies,
  type LeafTileSpec,
} from './leafTileSpecs';

export { LEAF_SPECIES_IDS, type LeafBlockSpecies };

export const LEAF_TILE_PX = 16;
export const LEAF_ATLAS_COLS = 4;
export const LEAF_ATLAS_ROWS = 4;
export const LEAF_ATLAS_W = LEAF_TILE_PX * LEAF_ATLAS_COLS;
export const LEAF_ATLAS_H = LEAF_TILE_PX * LEAF_ATLAS_ROWS;

interface LeafBlockAtlas {
  readonly width: number;
  readonly height: number;
  readonly tilePx: number;
  readonly cols: number;
  readonly rows: number;
  readonly rgba: Uint8Array;
}

const NEIGHBORS_8: readonly (readonly [number, number])[] = [
  [-1, 0],
  [1, 0],
  [0, -1],
  [0, 1],
  [-1, -1],
  [1, -1],
  [-1, 1],
  [1, 1],
];

const averageTileNeighborRgb = (
  snap: Uint8Array,
  x: number,
  y: number,
): readonly [number, number, number] | null => {
  let [sr, sg, sb, count] = [0, 0, 0, 0];
  for (const [dx, dy] of NEIGHBORS_8) {
    const nx = (x + dx + LEAF_TILE_PX) & (LEAF_TILE_PX - 1);
    const ny = (y + dy + LEAF_TILE_PX) & (LEAF_TILE_PX - 1);
    const off = (ny * LEAF_TILE_PX + nx) * 4;
    if (snap[off + 3]! === 0 && snap[off]! === 0 && snap[off + 1]! === 0 && snap[off + 2]! === 0) {
      continue;
    }
    sr += snap[off]!;
    sg += snap[off + 1]!;
    sb += snap[off + 2]!;
    count += 1;
  }
  return count > 0
    ? [Math.round(sr / count), Math.round(sg / count), Math.round(sb / count)]
    : null;
};

const dilateTileTransparentRgb = (tileRgba: Uint8Array): void => {
  const snap = new Uint8Array(tileRgba.length);
  for (let pass = 0; pass < 4; pass += 1) {
    snap.set(tileRgba);
    for (let y = 0; y < LEAF_TILE_PX; y += 1) {
      for (let x = 0; x < LEAF_TILE_PX; x += 1) {
        const off = (y * LEAF_TILE_PX + x) * 4;
        if (snap[off + 3]! > 0) continue;
        const avg = averageTileNeighborRgb(snap, x, y);
        if (!avg) continue;
        tileRgba[off] = avg[0];
        tileRgba[off + 1] = avg[1];
        tileRgba[off + 2] = avg[2];
      }
    }
  }
};

const patternCell = (spec: LeafTileSpec, x: number, y: number): string => {
  const last = LEAF_TILE_PX - 1;
  if (spec.transform === 'mirror') return spec.pattern[y]![last - x]!;
  if (spec.transform === 'flip') return spec.pattern[last - y]![x]!;
  if (spec.transform === 'transpose') return spec.pattern[x]![y]!;
  return spec.pattern[y]![x]!;
};

/** Relief levels follow the authored leaf layers independently of species colour. */
const LEAF_LAYER_HEIGHT: Readonly<Record<string, number>> = {
  d: 0,
  m: 0.38,
  l: 0.72,
  h: 1,
  g: 0.5,
  b: 0.9,
};
export const leafLayerHeight = (species: LeafBlockSpecies, x: number, y: number): number =>
  LEAF_LAYER_HEIGHT[patternCell(LEAF_TILE_SPECS[species], x, y)] ?? 0;

const rasterizeLeafTile = (spec: LeafTileSpec): Uint8Array => {
  const tile = new Uint8Array(LEAF_TILE_PX * LEAF_TILE_PX * 4);
  for (let y = 0; y < LEAF_TILE_PX; y += 1) {
    for (let x = 0; x < LEAF_TILE_PX; x += 1) {
      const rgb = spec.palette[patternCell(spec, x, y)];
      if (!rgb) continue;
      const off = (y * LEAF_TILE_PX + x) * 4;
      tile[off] = rgb[0];
      tile[off + 1] = rgb[1];
      tile[off + 2] = rgb[2];
      tile[off + 3] = 255;
    }
  }
  dilateTileTransparentRgb(tile);
  return tile;
};

/** Canonical 16x16 RGBA (row-major, binary alpha, dilated RGB) pixels for one leaf species. */
export const rasterizeLeafSpeciesTile = (species: LeafBlockSpecies): Uint8Array =>
  rasterizeLeafTile(LEAF_TILE_SPECS[species]);

/** Builds the deterministic 64x64 (4x4 of 16x16) pixel-art cutout leaf block atlas. */
export const buildLeafBlockAtlas = (): LeafBlockAtlas => {
  const rgba = new Uint8Array(LEAF_ATLAS_W * LEAF_ATLAS_H * 4);
  for (let i = 0; i < LEAF_SPECIES_IDS.length; i += 1) {
    const tile = rasterizeLeafSpeciesTile(LEAF_SPECIES_IDS[i]!);
    const ox = (i % LEAF_ATLAS_COLS) * LEAF_TILE_PX;
    const oy = Math.floor(i / LEAF_ATLAS_COLS) * LEAF_TILE_PX;
    for (let y = 0; y < LEAF_TILE_PX; y += 1) {
      const srcOff = y * LEAF_TILE_PX * 4;
      const dstOff = ((oy + y) * LEAF_ATLAS_W + ox) * 4;
      rgba.set(tile.subarray(srcOff, srcOff + LEAF_TILE_PX * 4), dstOff);
    }
  }
  return {
    width: LEAF_ATLAS_W,
    height: LEAF_ATLAS_H,
    tilePx: LEAF_TILE_PX,
    cols: LEAF_ATLAS_COLS,
    rows: LEAF_ATLAS_ROWS,
    rgba,
  };
};
