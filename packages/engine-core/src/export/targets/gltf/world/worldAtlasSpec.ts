/**
 * The terrain atlas stores one tile per slot. World shaders upload those slots as
 * independent texture-array layers, so mipmaps cannot mix neighboring materials.
 * Props that sample the packed sheet use inset UVs and a single-level sampler.
 */

import type { TerrainTilePx } from '../../../../settings';
import {
  MAX_SURFACE_ATLAS_BYTES,
  MAX_SURFACE_ATLAS_LONG_PX,
  MAX_SURFACE_ATLAS_PX,
  MAX_SURFACE_TILE_PX,
  isSurfaceTilePx,
} from '../../../../../../../packages/library/sdk/spec/surface';

export interface TerrainAtlasSpec {
  readonly tilePx: TerrainTilePx;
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
export const terrainAtlasSpec = (tilePx: TerrainTilePx, slotCount: number): TerrainAtlasSpec => {
  if (!isSurfaceTilePx(tilePx)) {
    throw new RangeError(
      `Invalid terrain tile size ${String(tilePx)}; expected 16 | 32 | 64 | 128 | 256 | 512.`,
    );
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
  let cols = best!.cols;
  let rows = best!.rows;
  let width = cols * tilePx;
  let height = rows * tilePx;
  // Pack 512px terrain atlases tightly beyond 4096^2 instead of doubling to 128 slots.
  if (
    (width > MAX_SURFACE_ATLAS_PX || height > MAX_SURFACE_ATLAS_PX) &&
    tilePx === MAX_SURFACE_TILE_PX
  ) {
    cols = Math.floor(MAX_SURFACE_ATLAS_PX / tilePx);
    rows = Math.ceil(slotCount / cols);
    width = cols * tilePx;
    height = rows * tilePx;
  }
  if (
    Math.min(width, height) > MAX_SURFACE_ATLAS_PX ||
    Math.max(width, height) > MAX_SURFACE_ATLAS_LONG_PX ||
    width * height * 4 > MAX_SURFACE_ATLAS_BYTES
  ) {
    throw new RangeError(
      `Terrain atlas ${width}x${height} exceeds ${MAX_SURFACE_ATLAS_PX}x${MAX_SURFACE_ATLAS_LONG_PX}px (${MAX_SURFACE_ATLAS_BYTES}B) limit (${slotCount} slots at ${tilePx}px).`,
    );
  }
  return {
    tilePx,
    cols,
    rows,
    width,
    height,
  };
};

/** Repeat whole native patterns in a power-of-two array page. */
export const repeatPattern = (
  source: Uint8Array,
  width: number,
  height: number,
  size: number,
): Uint8Array => {
  if (width === size && height === size) return source;
  const out = new Uint8Array(size * size * 4);
  for (let y = 0; y < size; y++) {
    const from = (y % height) * width * 4;
    const row = source.subarray(from, from + width * 4);
    for (let x = 0; x < size; x += width) out.set(row, (y * size + x) * 4);
  }
  return out;
};
