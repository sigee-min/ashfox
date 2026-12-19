/**
 * The terrain atlas stores one tile per slot. World shaders upload those slots as
 * independent texture-array layers, so mipmaps cannot mix neighboring materials.
 * Props that sample the packed sheet use inset UVs and a single-level sampler.
 */

import type { BlockTilePx } from '../../../../settings';
import {
  TERRAIN_ATLAS_CHANNEL_LAYOUT,
  TERRAIN_ATLAS_VERSION,
} from '../../../../../../../packages/library/sdk/spec/surface';

export { TERRAIN_ATLAS_CHANNEL_LAYOUT, TERRAIN_ATLAS_VERSION };

export type TerrainTilePx = BlockTilePx | 256;

/** Owner of the terrain block texture resolution (texels per block face edge). */
export const TERRAIN_TILE_PX: TerrainTilePx = 256;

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
  const slotPx = tilePx;
  return {
    tilePx,
    gutterPx: 0,
    slotPx,
    cols: best!.cols,
    rows: best!.rows,
    width: best!.cols * slotPx,
    height: best!.rows * slotPx,
  };
};
