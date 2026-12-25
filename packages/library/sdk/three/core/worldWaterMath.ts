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
  /** The body of the highest water of each cell, and of the water past the grid. */
  readonly bodies: Uint8Array;
  readonly skirtY: number;
  readonly skirtBody: number;
}

interface AshfoxWaterCameraSample {
  readonly waterY: number;
  readonly submerged: boolean;
  readonly uwY: number;
  /** The body the camera is in; 0 outside water. */
  readonly body: number;
}

export const WATER_GRID_CELL_M = 4;
export const WATER_GRID_MAX_DIM = 256;
export const WATER_SKIRT_SPAN_M = 1024;

export function computeUnderwaterBlend(
  camY: number,
  waterY: number,
  inWaterColumn: boolean,
): number {
  if (!inWaterColumn) return 0;
  const edge0 = waterY + 0.08;
  const edge1 = waterY - 0.12;
  const t = Math.max(0, Math.min(1, (camY - edge0) / (edge1 - edge0)));
  return t * t * (3 - 2 * t);
}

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
  skirtY = -Infinity,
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
    bodies: new Uint8Array(cols * rows),
    skirtY,
    skirtBody: 0,
  };
}

function markWaterGridCell(
  grid: AshfoxWaterElevationGrid,
  cx: number,
  cz: number,
  y: number,
  body: number,
  touched?: number[],
): void {
  if (cx < 0 || cx >= grid.cols || cz < 0 || cz >= grid.rows) return;
  const idx = cz * grid.cols + cx;
  if (touched && grid.wetMask[idx] === 0) touched.push(idx);
  grid.wetMask[idx] = 1;
  if (y > grid.maxWaterY[idx]!) {
    grid.maxWaterY[idx] = y;
    grid.bodies[idx] = body;
  }
}

function pointInTriXZ(
  px: number,
  pz: number,
  x0: number,
  z0: number,
  x1: number,
  z1: number,
  x2: number,
  z2: number,
): boolean {
  const d0 = (px - x1) * (z0 - z1) - (x0 - x1) * (pz - z1);
  const d1 = (px - x2) * (z1 - z2) - (x1 - x2) * (pz - z2);
  const d2 = (px - x0) * (z2 - z0) - (x2 - x0) * (pz - z0);
  return !((d0 < 0 || d1 < 0 || d2 < 0) && (d0 > 0 || d1 > 0 || d2 > 0));
}

export function stampWaterTriCells(
  grid: AshfoxWaterElevationGrid,
  x0: number,
  z0: number,
  x1: number,
  z1: number,
  x2: number,
  z2: number,
  y: number,
  body: number,
  touched?: number[],
): void {
  const cell = (v: number, min: number) => Math.floor((v - min) / grid.cellSize);
  markWaterGridCell(grid, cell(x0, grid.minX), cell(z0, grid.minZ), y, body, touched);
  markWaterGridCell(grid, cell(x1, grid.minX), cell(z1, grid.minZ), y, body, touched);
  markWaterGridCell(grid, cell(x2, grid.minX), cell(z2, grid.minZ), y, body, touched);
  const gx0 = Math.max(0, cell(Math.min(x0, x1, x2), grid.minX));
  const gx1 = Math.min(grid.cols - 1, cell(Math.max(x0, x1, x2), grid.minX));
  const gz0 = Math.max(0, cell(Math.min(z0, z1, z2), grid.minZ));
  const gz1 = Math.min(grid.rows - 1, cell(Math.max(z0, z1, z2), grid.minZ));
  if (gx1 <= gx0 && gz1 <= gz0) return;
  for (let cz = gz0; cz <= gz1; cz += 1) {
    const zMid = grid.minZ + (cz + 0.5) * grid.cellSize;
    for (let cx = gx0; cx <= gx1; cx += 1) {
      if (pointInTriXZ(grid.minX + (cx + 0.5) * grid.cellSize, zMid, x0, z0, x1, z1, x2, z2)) {
        markWaterGridCell(grid, cx, cz, y, body, touched);
      }
    }
  }
}

function sampleGridWater(grid: AshfoxWaterElevationGrid, wx: number, wz: number) {
  const gx = Math.floor((wx - grid.minX) / grid.cellSize);
  const gz = Math.floor((wz - grid.minZ) / grid.cellSize);
  if (gx >= 0 && gx < grid.cols && gz >= 0 && gz < grid.rows) {
    const idx = gz * grid.cols + gx;
    const wet = grid.wetMask[idx] === 1;
    return { y: wet ? grid.maxWaterY[idx]! : -Infinity, body: grid.bodies[idx]! };
  }
  return { y: grid.skirtY, body: grid.skirtBody };
}

export interface Vec3Like {
  readonly x: number;
  readonly y: number;
  readonly z: number;
}

export function resolveCameraWaterSample(
  grid: AshfoxWaterElevationGrid,
  camPos: Vec3Like,
  fallbackY: number,
  target: {
    -readonly [K in keyof AshfoxWaterCameraSample]: AshfoxWaterCameraSample[K];
  } = {
    waterY: 0,
    submerged: false,
    uwY: 0,
    body: 0,
  },
): AshfoxWaterCameraSample {
  const { y: cellY, body } = sampleGridWater(grid, camPos.x, camPos.z);
  const submerged = cellY > -Infinity && camPos.y < cellY + 0.08;
  const uwY = submerged ? cellY : fallbackY;
  target.waterY = cellY > -Infinity ? cellY : fallbackY;
  target.submerged = submerged;
  target.uwY = uwY;
  target.body = submerged ? body : 0;
  return target;
}
