/**
 * Terrain atlas layout. The tile pixel size is the only input: slot size, wrapped gutter and the
 * power-of-two sheet all derive from it, so switching block materials to 16 or 32 px changes one
 * constant and no layout code.
 *
 * Each tile sits centred in a slot twice its size; the half-tile gutter on every side repeats the
 * periodic tile. Slots start on multiples of their own power-of-two size, so a box-filtered mip at
 * any level up to the slot size averages texels of one slot only: no colour crosses slots.
 */

import { DEFAULT_ASHFOX_SETTINGS, type BlockTilePx } from '../../../../settings';

export type TerrainTilePx = BlockTilePx;

/** Owner of the terrain block texture resolution (texels per block face edge). */
export const TERRAIN_TILE_PX: TerrainTilePx = DEFAULT_ASHFOX_SETTINGS.blocks.tilePx;

export interface TerrainAtlasSpec {
  readonly tilePx: TerrainTilePx;
  readonly gutterPx: number;
  readonly slotPx: number;
  readonly cols: number;
  readonly rows: number;
  readonly width: number;
  readonly height: number;
}

const nextPow2 = (v: number): number => {
  let p = 1;
  while (p < v) p *= 2;
  return p;
};

/**
 * Smallest power-of-two grid holding `slotCount` slots; among equal areas the squarer grid wins.
 */
export const terrainAtlasSpec = (tilePx: TerrainTilePx, slotCount: number): TerrainAtlasSpec => {
  let best: { cols: number; rows: number } | null = null;
  for (let cols = 1; cols <= nextPow2(Math.max(1, slotCount)); cols *= 2) {
    const rows = nextPow2(Math.ceil(slotCount / cols));
    const area = cols * rows;
    const squareness = Math.abs(Math.log2(cols / rows));
    if (
      !best ||
      area < best.cols * best.rows ||
      (area === best.cols * best.rows && squareness < Math.abs(Math.log2(best.cols / best.rows)))
    ) {
      best = { cols, rows };
    }
  }
  const slotPx = tilePx * 2;
  return {
    tilePx,
    gutterPx: tilePx / 2,
    slotPx,
    cols: best!.cols,
    rows: best!.rows,
    width: best!.cols * slotPx,
    height: best!.rows * slotPx,
  };
};

/** Pixel origin of a slot's tile (inside its gutter). */
export const slotTileOrigin = (spec: TerrainAtlasSpec, slot: number): readonly [number, number] => [
  (slot % spec.cols) * spec.slotPx + spec.gutterPx,
  Math.floor(slot / spec.cols) * spec.slotPx + spec.gutterPx,
];
