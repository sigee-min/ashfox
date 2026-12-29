import {
  MAX_SURFACE_ATLAS_BYTES,
  MAX_SURFACE_ATLAS_LONG_PX,
  MAX_SURFACE_ATLAS_PX,
} from '../../spec/surface';
import type { AshfoxTerrainSurfaceLayerMeta } from './worldSurface';
export interface AshfoxTerrainEmissiveLayer {
  readonly layer: number;
  readonly role: string;
  readonly rgb: readonly [number, number, number];
  readonly intensity: number;
}

export interface AshfoxTerrainArrayMeta {
  readonly cols: number;
  readonly rows: number;
  readonly tilePx: number;
  readonly layerCount: number;
  readonly uvScale?: number;
  readonly pomDepthM: readonly number[];
  readonly macroScaleM?: readonly [number, number];
  readonly emissiveLayers?: readonly AshfoxTerrainEmissiveLayer[];
  readonly layers?: readonly AshfoxTerrainSurfaceLayerMeta[];
}

/** What each of `count` layers gives off, as `rgb * intensity`; zero where a layer does not glow. */
export function packTerrainLayerEmission(
  emissiveLayers: readonly Pick<AshfoxTerrainEmissiveLayer, 'layer' | 'rgb' | 'intensity'>[],
  count: number,
): Float32Array {
  const colors = new Float32Array(count * 3);
  for (const { layer, rgb, intensity } of emissiveLayers) {
    if (layer < count)
      colors.set([rgb[0] * intensity, rgb[1] * intensity, rgb[2] * intensity], layer * 3);
  }
  return colors;
}

export interface AshfoxWaterElevationGrid {
  readonly minX: number;
  readonly minZ: number;
  readonly cellSize: number;
  readonly cols: number;
  readonly rows: number;
  readonly maxWaterY: Float32Array;
  readonly wetMask: Uint8Array;
}

export const WATER_GRID_CELL_M = 4;
export const WATER_GRID_MAX_DIM = 256;
export const WATER_SKIRT_SPAN_M = 1024;

export function checkTerrainAtlasGrid(
  width: number,
  height: number,
  cols: number,
  rows: number,
  tilePx: number,
  layerCount: number,
): void {
  const dimensions = [width, height, cols, rows, tilePx, layerCount];
  if (
    !dimensions.every((n) => Number.isSafeInteger(n) && n > 0) ||
    Math.min(width, height) > MAX_SURFACE_ATLAS_PX ||
    Math.max(width, height) > MAX_SURFACE_ATLAS_LONG_PX ||
    width * height * 4 > MAX_SURFACE_ATLAS_BYTES ||
    cols * tilePx > width ||
    rows * tilePx > height ||
    layerCount > cols * rows ||
    layerCount * tilePx * tilePx * 4 > MAX_SURFACE_ATLAS_BYTES
  )
    throw new Error('Invalid terrain atlas dimensions');
}

export function sliceAtlasToArrayBuffer(
  rgba: Uint8ClampedArray | Uint8Array,
  srcW: number,
  srcH: number,
  cols: number,
  tilePx: number,
  layerCount: number,
): Uint8Array {
  checkTerrainAtlasGrid(srcW, srcH, cols, Math.ceil(layerCount / cols), tilePx, layerCount);
  if (rgba.length < srcW * srcH * 4) throw new Error('Truncated terrain atlas data');
  const layerBytes = tilePx * tilePx * 4;
  const out = new Uint8Array(layerBytes * layerCount);
  const rowStride = srcW * 4;
  const tileRowBytes = tilePx * 4;
  for (let layer = 0; layer < layerCount; layer += 1) {
    const x0 = (layer % cols) * tilePx;
    const y0 = Math.floor(layer / cols) * tilePx;
    const dstBase = layer * layerBytes;
    for (let py = 0; py < tilePx; py += 1) {
      const srcOff = (y0 + py) * rowStride + x0 * 4;
      out.set(rgba.subarray(srcOff, srcOff + tileRowBytes), dstBase + py * tileRowBytes);
    }
  }
  return out;
}

export function createEmptyElevationGrid(
  minX: number,
  minZ: number,
  maxX: number,
  maxZ: number,
): AshfoxWaterElevationGrid {
  const spanX = Math.max(WATER_GRID_CELL_M, maxX - minX);
  const spanZ = Math.max(WATER_GRID_CELL_M, maxZ - minZ);
  const cellSize = Math.max(
    WATER_GRID_CELL_M,
    Math.ceil(Math.max(spanX, spanZ) / WATER_GRID_MAX_DIM),
  );
  const cols = Math.max(1, Math.ceil(spanX / cellSize));
  const rows = Math.max(1, Math.ceil(spanZ / cellSize));
  const maxWaterY = new Float32Array(cols * rows);
  maxWaterY.fill(-Infinity);
  return {
    minX,
    minZ,
    cellSize,
    cols,
    rows,
    maxWaterY,
    wetMask: new Uint8Array(cols * rows),
  };
}
