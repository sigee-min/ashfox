/**
 * The terrain atlas stores one tile per slot. World shaders upload those slots as
 * independent texture-array layers, so mipmaps cannot mix neighboring materials.
 * Props that sample the packed sheet use inset UVs and a single-level sampler.
 */

import type { TerrainTilePx } from '../../../../settings';
import {
  MAX_SURFACE_ATLAS_PX,
  TERRAIN_ATLAS_CHANNEL_LAYOUT,
  TERRAIN_ATLAS_VERSION,
  isSurfaceTilePx,
} from '../../../../../../../packages/library/sdk/spec/surface';

export { MAX_SURFACE_ATLAS_PX, TERRAIN_ATLAS_CHANNEL_LAYOUT, TERRAIN_ATLAS_VERSION };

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
 * Enforces the single validated resolution contract and `MAX_SURFACE_ATLAS_PX` ceiling.
 */
export const terrainAtlasSpec = (
  tilePx: TerrainTilePx,
  slotCount: number,
  gutterPx = 0,
): TerrainAtlasSpec => {
  if (!isSurfaceTilePx(tilePx)) {
    throw new RangeError(
      `Invalid terrainTilePx ${String(tilePx)}; expected 16 | 32 | 64 | 128 | 256 | 512.`,
    );
  }
  if (!Number.isInteger(gutterPx) || gutterPx < 0 || gutterPx > tilePx / 4) {
    throw new RangeError(`Invalid atlas gutterPx ${String(gutterPx)} for tilePx=${tilePx}.`);
  }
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
  const slotPx = tilePx + gutterPx * 2;
  const width = best!.cols * slotPx;
  const height = best!.rows * slotPx;
  if (width > MAX_SURFACE_ATLAS_PX || height > MAX_SURFACE_ATLAS_PX) {
    throw new RangeError(
      `Terrain atlas ${width}x${height} exceeds ${MAX_SURFACE_ATLAS_PX}px limit (${slotCount} slots at ${tilePx}px, gutter ${gutterPx}px).`,
    );
  }
  return {
    tilePx,
    gutterPx,
    slotPx,
    cols: best!.cols,
    rows: best!.rows,
    width,
    height,
  };
};
