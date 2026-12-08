import worldPomRaw from './shaders/worldPom.glsl';
import { parseGlslSections } from './glslSections';
import { buildPomTuningHeader } from './shaderHeaders';
import { SDK_DEFAULT_WATER_TUNING, type AshfoxWaterTuningSpec } from './tuning';

export interface PlanarReflPose {
  readonly position: readonly [number, number, number];
  readonly target: readonly [number, number, number];
  readonly up: readonly [number, number, number];
}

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
  readonly pomDepthM?: number;
  readonly macroScaleM?: readonly [number, number];
  readonly emissiveLayers?: readonly AshfoxTerrainEmissiveLayer[];
}

export const MAX_ASHFOX_EMISSIVE_LAYERS = 8;

export interface PackedTerrainEmissiveUniforms {
  readonly count: number;
  readonly layers: Float32Array;
  readonly colors: Float32Array;
}

/** Packs exported terrain-array emissive layer metadata into fixed-size shader uniform arrays. */
export function packTerrainEmissiveUniforms(
  emissiveLayers?: readonly AshfoxTerrainEmissiveLayer[],
): PackedTerrainEmissiveUniforms {
  const layers = new Float32Array(MAX_ASHFOX_EMISSIVE_LAYERS).fill(-1);
  const colors = new Float32Array(MAX_ASHFOX_EMISSIVE_LAYERS * 3);
  const count = Math.min(MAX_ASHFOX_EMISSIVE_LAYERS, emissiveLayers?.length ?? 0);
  for (let i = 0; i < count; i += 1) {
    const entry = emissiveLayers![i]!;
    layers[i] = entry.layer;
    colors[i * 3] = entry.rgb[0] * entry.intensity;
    colors[i * 3 + 1] = entry.rgb[1] * entry.intensity;
    colors[i * 3 + 2] = entry.rgb[2] * entry.intensity;
  }
  return { count, layers, colors };
}

export interface AshfoxWaterHeightBins {
  readonly heights?: Float32Array;
  readonly waterTops?: Float32Array;
  readonly gridSize?: number;
  readonly size?: number;
  readonly minX?: number;
  readonly minZ?: number;
}

export type AshfoxWaterHeightBinsInput =
  | AshfoxWaterHeightBins
  | ReadonlyMap<string, unknown>
  | Readonly<Record<string, unknown>>;

export interface AshfoxWaterElevationGrid {
  readonly minX: number;
  readonly minZ: number;
  readonly cellSize: number;
  readonly cols: number;
  readonly rows: number;
  readonly maxWaterY: Float32Array;
  readonly wetMask: Uint8Array;
  readonly skirtY: number;
}

interface AshfoxWaterCameraSample {
  readonly waterY: number;
  readonly submerged: boolean;
  readonly uwY: number;
  readonly hasBelow: boolean;
}

const POM_SECTIONS = parseGlslSections(worldPomRaw);

export const ASHFOX_POM_ENABLE_UNIFORM = { value: 1 };

const WORLD_TERRAIN_ARRAY_VERT_PARS = POM_SECTIONS.arr_vert_pars!;
const WORLD_TERRAIN_ARRAY_VERT_BODY = POM_SECTIONS.arr_vert_body!;
const WORLD_TERRAIN_ARRAY_FRAG_PARS_BASE = POM_SECTIONS.arr_frag_pars!;
const WORLD_TERRAIN_ARRAY_FRAG_SETUP = POM_SECTIONS.arr_frag_setup!;
const THREE_TERRAIN_ARRAY_MAP_FRAG = POM_SECTIONS.arr_map_frag!;
const THREE_TERRAIN_ARRAY_ROUGH_FRAG = POM_SECTIONS.arr_rough_frag!;
const THREE_TERRAIN_ARRAY_METAL_FRAG = POM_SECTIONS.arr_metal_frag!;
const THREE_TERRAIN_ARRAY_NORM_BEGIN_FRAG = POM_SECTIONS.arr_norm_begin_frag!;
const THREE_TERRAIN_ARRAY_NORM_FRAG = POM_SECTIONS.arr_norm_frag!;
const THREE_TERRAIN_ARRAY_AO_FRAG = POM_SECTIONS.arr_ao_frag!;
const THREE_TERRAIN_ARRAY_EMISSIVE_FRAG = POM_SECTIONS.arr_emissive_frag!;

export const WATER_GRID_CELL_M = 4;
export const WATER_GRID_MAX_DIM = 256;
export const WATER_SKIRT_SPAN_M = 1024;

export function computeReflectedCameraPose(
  camPos: readonly [number, number, number],
  camForward: readonly [number, number, number],
  camUp: readonly [number, number, number],
  waterY: number,
): PlanarReflPose {
  const py = 2 * waterY - camPos[1];
  const tx = camPos[0] + camForward[0];
  const ty = 2 * waterY - (camPos[1] + camForward[1]);
  const tz = camPos[2] + camForward[2];
  return {
    position: [camPos[0], py, camPos[2]],
    target: [tx, ty, tz],
    up: [camUp[0], -camUp[1], camUp[2]],
  };
}

export function applyObliqueClipToProjArray(
  m: number[] | Float32Array,
  viewPlane: readonly [number, number, number, number],
  clipBias = 0,
): boolean {
  const [cx, cy, cz, cw] = viewPlane;
  const p0 = m[0]!;
  const p5 = m[5]!;
  const p14 = m[14]!;
  if (Math.abs(p0) < 1e-8 || Math.abs(p5) < 1e-8 || Math.abs(p14) < 1e-8) return false;
  const qx = (Math.sign(cx) + m[8]!) / p0;
  const qy = (Math.sign(cy) + m[9]!) / p5;
  const qz = -1;
  const qw = (1 + m[10]!) / p14;
  const dot = cx * qx + cy * qy + cz * qz + cw * qw;
  if (!Number.isFinite(dot) || Math.abs(dot) < 1e-5) return false;
  const scale = 2.0 / dot;
  m[2] = cx * scale;
  m[6] = cy * scale;
  m[10] = cz * scale + 1.0 - clipBias;
  m[14] = cw * scale;
  return true;
}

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

export function patchThreeTerrainArrayShaderSource(
  vertexShader: string,
  fragmentShader: string,
  waterTuning: AshfoxWaterTuningSpec = SDK_DEFAULT_WATER_TUNING,
): { readonly vertexShader: string; readonly fragmentShader: string } {
  const fragPars = `${buildPomTuningHeader(waterTuning)}${WORLD_TERRAIN_ARRAY_FRAG_PARS_BASE}`;
  return {
    vertexShader: vertexShader
      .replace('#include <common>', `#include <common>\n${WORLD_TERRAIN_ARRAY_VERT_PARS}`)
      .replace('#include <worldpos_vertex>', WORLD_TERRAIN_ARRAY_VERT_BODY),
    fragmentShader: fragmentShader
      .replace('#include <common>', `#include <common>\n${fragPars}`)
      .replace('#include <logdepthbuf_fragment>', WORLD_TERRAIN_ARRAY_FRAG_SETUP)
      .replace('#include <map_fragment>', THREE_TERRAIN_ARRAY_MAP_FRAG)
      .replace('#include <roughnessmap_fragment>', THREE_TERRAIN_ARRAY_ROUGH_FRAG)
      .replace('#include <metalnessmap_fragment>', THREE_TERRAIN_ARRAY_METAL_FRAG)
      .replace('#include <normal_fragment_begin>', THREE_TERRAIN_ARRAY_NORM_BEGIN_FRAG)
      .replace('#include <normal_fragment_maps>', THREE_TERRAIN_ARRAY_NORM_FRAG)
      .replace('#include <aomap_fragment>', THREE_TERRAIN_ARRAY_AO_FRAG)
      .replace('#include <emissivemap_fragment>', THREE_TERRAIN_ARRAY_EMISSIVE_FRAG),
  };
}

export function sliceAtlasToArrayBuffer(
  rgba: Uint8ClampedArray | Uint8Array,
  srcW: number,
  srcH: number,
  cols: number,
  tilePx: number,
  layerCount: number,
): Uint8Array {
  const layerBytes = tilePx * tilePx * 4;
  const out = new Uint8Array(layerBytes * layerCount);
  const rowStride = srcW * 4;
  const tileRowBytes = tilePx * 4;
  for (let layer = 0; layer < layerCount; layer += 1) {
    const x0 = (layer % cols) * tilePx;
    const y0 = Math.floor(layer / cols) * tilePx;
    if (x0 + tilePx > srcW || y0 + tilePx > srcH) continue;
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
    skirtY,
  };
}

function isDirectWaterBins(v: unknown): v is AshfoxWaterHeightBins {
  if (!v || typeof v !== 'object' || v instanceof Map) return false;
  const b = v as AshfoxWaterHeightBins;
  const len = b.gridSize && b.gridSize > 0 ? b.gridSize * b.gridSize : 0;
  return Boolean(
    b.heights &&
      b.waterTops &&
      b.gridSize &&
      b.size &&
      b.gridSize > 0 &&
      b.size > 0 &&
      b.heights.length >= len &&
      b.waterTops.length >= len,
  );
}

function collectWaterBinEntries(bins: AshfoxWaterHeightBinsInput): AshfoxWaterHeightBins[] {
  if (isDirectWaterBins(bins)) return [bins];
  if (bins instanceof Map) {
    if (bins.has('heights') && bins.has('waterTops')) {
      const flat = Object.fromEntries(bins.entries());
      return isDirectWaterBins(flat) ? [flat] : [];
    }
    const out: AshfoxWaterHeightBins[] = [];
    for (const val of bins.values()) {
      if (isDirectWaterBins(val)) out.push(val);
    }
    return out;
  }
  const out: AshfoxWaterHeightBins[] = [];
  for (const val of Object.values(bins)) {
    if (isDirectWaterBins(val)) out.push(val);
  }
  return out;
}

function stampWaterBinEntry(grid: AshfoxWaterElevationGrid, entry: AshfoxWaterHeightBins): void {
  const { heights, waterTops, gridSize, size } = entry;
  if (!heights || !waterTops || !gridSize || !size) return;
  const ex = entry.minX ?? -size * 0.5;
  const ez = entry.minZ ?? -size * 0.5;
  const step = size / gridSize;
  for (let gz = 0; gz < gridSize; gz += 1) {
    const cz0 = Math.max(0, Math.floor((ez + gz * step - grid.minZ) / grid.cellSize));
    const cz1 = Math.min(grid.rows - 1, Math.floor((ez + (gz + 1) * step - 1e-4 - grid.minZ) / grid.cellSize));
    for (let gx = 0; gx < gridSize; gx += 1) {
      const idx = gz * gridSize + gx;
      const w = waterTops[idx]!;
      if (w <= heights[idx]! + 0.05) continue;
      const cx0 = Math.max(0, Math.floor((ex + gx * step - grid.minX) / grid.cellSize));
      const cx1 = Math.min(grid.cols - 1, Math.floor((ex + (gx + 1) * step - 1e-4 - grid.minX) / grid.cellSize));
      for (let cz = cz0; cz <= cz1; cz += 1) {
        const rowOff = cz * grid.cols;
        for (let cx = cx0; cx <= cx1; cx += 1) {
          const cIdx = rowOff + cx;
          grid.wetMask[cIdx] = 1;
          if (w > grid.maxWaterY[cIdx]!) grid.maxWaterY[cIdx] = w;
        }
      }
    }
  }
}

export function buildGridFromHeightBins(
  bins: AshfoxWaterHeightBinsInput,
): AshfoxWaterElevationGrid | null {
  const entries = collectWaterBinEntries(bins);
  if (entries.length === 0) return null;
  let minX = Infinity;
  let minZ = Infinity;
  let maxX = -Infinity;
  let maxZ = -Infinity;
  for (const e of entries) {
    const size = e.size!;
    const ex0 = e.minX ?? -size * 0.5;
    const ez0 = e.minZ ?? -size * 0.5;
    if (ex0 < minX) minX = ex0;
    if (ez0 < minZ) minZ = ez0;
    if (ex0 + size > maxX) maxX = ex0 + size;
    if (ez0 + size > maxZ) maxZ = ez0 + size;
  }
  const grid = createEmptyElevationGrid(minX, minZ, maxX, maxZ);
  for (const entry of entries) stampWaterBinEntry(grid, entry);
  return grid;
}

function markWaterGridCell(grid: AshfoxWaterElevationGrid, cx: number, cz: number, y: number): void {
  if (cx < 0 || cx >= grid.cols || cz < 0 || cz >= grid.rows) return;
  const idx = cz * grid.cols + cx;
  grid.wetMask[idx] = 1;
  if (y > grid.maxWaterY[idx]!) grid.maxWaterY[idx] = y;
}

function pointInTriXZ(
  px: number, pz: number, x0: number, z0: number, x1: number, z1: number, x2: number, z2: number,
): boolean {
  const d0 = (px - x1) * (z0 - z1) - (x0 - x1) * (pz - z1);
  const d1 = (px - x2) * (z1 - z2) - (x1 - x2) * (pz - z2);
  const d2 = (px - x0) * (z2 - z0) - (x2 - x0) * (pz - z0);
  return !((d0 < 0 || d1 < 0 || d2 < 0) && (d0 > 0 || d1 > 0 || d2 > 0));
}

export function stampWaterTriCells(
  grid: AshfoxWaterElevationGrid,
  x0: number, z0: number, x1: number, z1: number, x2: number, z2: number,
  y: number,
): void {
  markWaterGridCell(grid, Math.floor((x0 - grid.minX) / grid.cellSize), Math.floor((z0 - grid.minZ) / grid.cellSize), y);
  markWaterGridCell(grid, Math.floor((x1 - grid.minX) / grid.cellSize), Math.floor((z1 - grid.minZ) / grid.cellSize), y);
  markWaterGridCell(grid, Math.floor((x2 - grid.minX) / grid.cellSize), Math.floor((z2 - grid.minZ) / grid.cellSize), y);
  const gx0 = Math.max(0, Math.floor((Math.min(x0, x1, x2) - grid.minX) / grid.cellSize));
  const gx1 = Math.min(grid.cols - 1, Math.floor((Math.max(x0, x1, x2) - grid.minX) / grid.cellSize));
  const gz0 = Math.max(0, Math.floor((Math.min(z0, z1, z2) - grid.minZ) / grid.cellSize));
  const gz1 = Math.min(grid.rows - 1, Math.floor((Math.max(z0, z1, z2) - grid.minZ) / grid.cellSize));
  if (gx1 <= gx0 && gz1 <= gz0) return;
  for (let cz = gz0; cz <= gz1; cz += 1) {
    const zMid = grid.minZ + (cz + 0.5) * grid.cellSize;
    for (let cx = gx0; cx <= gx1; cx += 1) {
      const xMid = grid.minX + (cx + 0.5) * grid.cellSize;
      if (pointInTriXZ(xMid, zMid, x0, z0, x1, z1, x2, z2)) markWaterGridCell(grid, cx, cz, y);
    }
  }
}

function sampleGridSubmergedY(grid: AshfoxWaterElevationGrid, wx: number, wz: number): number {
  const gx = Math.floor((wx - grid.minX) / grid.cellSize);
  const gz = Math.floor((wz - grid.minZ) / grid.cellSize);
  if (gx >= 0 && gx < grid.cols && gz >= 0 && gz < grid.rows) {
    const idx = gz * grid.cols + gx;
    if (grid.wetMask[idx] === 1) return grid.maxWaterY[idx]!;
  }
  return grid.skirtY;
}

function probeGridNeighborhood(
  grid: AshfoxWaterElevationGrid,
  camY: number,
  probeX: number,
  probeZ: number,
): { readonly found: boolean; readonly y: number } {
  const px = Math.floor((probeX - grid.minX) / grid.cellSize);
  const pz = Math.floor((probeZ - grid.minZ) / grid.cellSize);
  const minGx = Math.max(0, px - 4);
  const maxGx = Math.min(grid.cols - 1, px + 4);
  const minGz = Math.max(0, pz - 4);
  const maxGz = Math.min(grid.rows - 1, pz + 4);
  let bestScore = Infinity;
  let bestY = -Infinity;
  let found = false;
  for (let cz = minGz; cz <= maxGz; cz += 1) {
    const dz = grid.minZ + (cz + 0.5) * grid.cellSize - probeZ;
    const rowOff = cz * grid.cols;
    for (let cx = minGx; cx <= maxGx; cx += 1) {
      const idx = rowOff + cx;
      if (grid.wetMask[idx] === 0) continue;
      const wy = grid.maxWaterY[idx]!;
      if (wy >= camY - 0.05) continue;
      const dx = grid.minX + (cx + 0.5) * grid.cellSize - probeX;
      const score = dx * dx + dz * dz;
      if (score < bestScore) {
        bestScore = score;
        bestY = wy;
        found = true;
      }
    }
  }
  return { found, y: bestY };
}

export interface Vec3Like {
  readonly x: number;
  readonly y: number;
  readonly z: number;
}

export interface QuatLike {
  readonly x: number;
  readonly y: number;
  readonly z: number;
  readonly w: number;
}

export function quatMaxDelta(a: QuatLike, b: QuatLike): number {
  const dPos = Math.max(Math.abs(a.x - b.x), Math.abs(a.y - b.y), Math.abs(a.z - b.z), Math.abs(a.w - b.w));
  const dNeg = Math.max(Math.abs(a.x + b.x), Math.abs(a.y + b.y), Math.abs(a.z + b.z), Math.abs(a.w + b.w));
  return Math.min(dPos, dNeg);
}

export function resolveCameraWaterSample(
  grid: AshfoxWaterElevationGrid,
  camPos: Vec3Like,
  lookDir: Vec3Like,
  fallbackY: number,
  prevReflY?: number,
): AshfoxWaterCameraSample {
  const cellY = sampleGridSubmergedY(grid, camPos.x, camPos.z);
  const submerged = cellY > -Infinity && camPos.y < cellY + 0.08;
  const uwY = submerged ? cellY : fallbackY;
  let probe = probeGridNeighborhood(
    grid,
    camPos.y,
    camPos.x + lookDir.x * 16,
    camPos.z + lookDir.z * 16,
  );
  if (!probe.found) {
    probe = probeGridNeighborhood(
      grid,
      camPos.y,
      camPos.x + lookDir.x * 48,
      camPos.z + lookDir.z * 48,
    );
  }
  let hasBelow = probe.found;
  let bestY = hasBelow ? probe.y : fallbackY;
  if (!hasBelow && grid.skirtY > -Infinity && grid.skirtY < camPos.y - 0.05) {
    hasBelow = true;
    bestY = grid.skirtY;
  }
  if (hasBelow && prevReflY !== undefined && Math.abs(bestY - prevReflY) <= 0.15) {
    bestY = prevReflY;
  }
  return { waterY: submerged ? uwY : bestY, submerged, uwY, hasBelow };
}
