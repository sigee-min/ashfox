import worldPomRaw from './shaders/worldPom.glsl';
import { parseGlslSections } from './glslSections';
import { buildPomTuningHeader } from './shaderHeaders';
import { SDK_DEFAULT_WATER_TUNING, type AshfoxWaterTuningSpec } from './tuning';

export interface PlanarReflPose {
  readonly position: readonly [number, number, number];
  readonly target: readonly [number, number, number];
  readonly up: readonly [number, number, number];
}

export interface AshfoxTerrainArrayMeta {
  readonly cols: number;
  readonly rows: number;
  readonly tilePx: number;
  readonly layerCount: number;
  readonly orientableLayers: readonly number[];
  readonly lipLayers: readonly number[];
  readonly pomDepthM?: number;
  readonly macroScaleM?: readonly [number, number];
}

export interface AshfoxWaterHeightBins {
  readonly heights?: Float32Array;
  readonly waterTops?: Float32Array;
  readonly gridSize?: number;
  readonly size?: number;
}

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

export interface AshfoxWaterCameraSample {
  readonly waterY: number;
  readonly submerged: boolean;
  readonly uwY: number;
  readonly hasBelow: boolean;
}

export interface Vec3Like {
  readonly x: number;
  readonly y: number;
  readonly z: number;
}

const POM_SECTIONS = parseGlslSections(worldPomRaw);

export const ASHFOX_POM_ENABLE_UNIFORM = { value: 1 };

export const WORLD_POM_FRAG_PARS = POM_SECTIONS.pom_frag_pars!;
export const WORLD_POM_FRAG_SETUP = POM_SECTIONS.pom_frag_setup!;
export const THREE_POM_MAP_FRAGMENT = POM_SECTIONS.pom_map_frag!;
export const THREE_POM_ROUGHNESS_FRAGMENT = POM_SECTIONS.pom_rough_frag!;
export const THREE_POM_METALNESS_FRAGMENT = POM_SECTIONS.pom_metal_frag!;
export const THREE_POM_NORMAL_FRAGMENT = POM_SECTIONS.pom_norm_frag!;
export const WORLD_TERRAIN_ARRAY_VERT_PARS = POM_SECTIONS.arr_vert_pars!;
export const WORLD_TERRAIN_ARRAY_VERT_BODY = POM_SECTIONS.arr_vert_body!;
export const WORLD_TERRAIN_ARRAY_FRAG_PARS_BASE = POM_SECTIONS.arr_frag_pars!;
export const WORLD_TERRAIN_ARRAY_FRAG_SETUP = POM_SECTIONS.arr_frag_setup!;
export const THREE_TERRAIN_ARRAY_MAP_FRAG = POM_SECTIONS.arr_map_frag!;
export const THREE_TERRAIN_ARRAY_ROUGH_FRAG = POM_SECTIONS.arr_rough_frag!;
export const THREE_TERRAIN_ARRAY_METAL_FRAG = POM_SECTIONS.arr_metal_frag!;
export const THREE_TERRAIN_ARRAY_NORM_BEGIN_FRAG = POM_SECTIONS.arr_norm_begin_frag!;
export const THREE_TERRAIN_ARRAY_NORM_FRAG = POM_SECTIONS.arr_norm_frag!;
export const THREE_TERRAIN_ARRAY_AO_FRAG = POM_SECTIONS.arr_ao_frag!;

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

export function patchThreePomShaderSource(fragmentShader: string): string {
  const withPars = fragmentShader.replace(
    '#include <common>',
    `#include <common>\n${WORLD_POM_FRAG_PARS}`,
  );
  const withSetup = withPars.replace('#include <logdepthbuf_fragment>', WORLD_POM_FRAG_SETUP);
  return withSetup
    .replace('#include <map_fragment>', THREE_POM_MAP_FRAGMENT)
    .replace('#include <roughnessmap_fragment>', THREE_POM_ROUGHNESS_FRAGMENT)
    .replace('#include <metalnessmap_fragment>', THREE_POM_METALNESS_FRAGMENT)
    .replace('#include <normal_fragment_maps>', THREE_POM_NORMAL_FRAGMENT);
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
      .replace('#include <aomap_fragment>', THREE_TERRAIN_ARRAY_AO_FRAG),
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

export function buildTerrainOrientMask(
  orientableLayers: readonly number[],
  lipLayers: readonly number[],
): readonly [number, number] {
  let lo = 0;
  let hi = 0;
  const lips = new Set(lipLayers);
  for (const idx of orientableLayers) {
    if (idx < 0 || idx >= 64 || lips.has(idx)) continue;
    if (idx < 32) lo |= 1 << idx;
    else hi |= 1 << (idx - 32);
  }
  return [lo | 0, hi | 0];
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

export function buildGridFromHeightBins(
  bins: AshfoxWaterHeightBins,
): AshfoxWaterElevationGrid | null {
  const { heights, waterTops, gridSize, size } = bins;
  if (!heights || !waterTops || !gridSize || !size || gridSize <= 0 || size <= 0) return null;
  if (heights.length < gridSize * gridSize || waterTops.length < gridSize * gridSize) return null;
  const half = size * 0.5;
  const grid = createEmptyElevationGrid(-half, -half, half, half);
  const step = size / gridSize;
  for (let gz = 0; gz < gridSize; gz += 1) {
    const cz0 = Math.max(0, Math.floor((gz * step) / grid.cellSize));
    const cz1 = Math.min(grid.rows - 1, Math.floor(((gz + 1) * step - 1e-4) / grid.cellSize));
    for (let gx = 0; gx < gridSize; gx += 1) {
      const idx = gz * gridSize + gx;
      const w = waterTops[idx]!;
      if (w <= heights[idx]! + 0.05) continue;
      const cx0 = Math.max(0, Math.floor((gx * step) / grid.cellSize));
      const cx1 = Math.min(grid.cols - 1, Math.floor(((gx + 1) * step - 1e-4) / grid.cellSize));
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
  return grid;
}

function pointInTri2D(
  px: number,
  pz: number,
  ax: number,
  az: number,
  bx: number,
  bz: number,
  cx: number,
  cz: number,
): boolean {
  const d0 = (px - bx) * (az - bz) - (ax - bx) * (pz - bz);
  const d1 = (px - cx) * (bz - cz) - (bx - cx) * (pz - cz);
  const d2 = (px - ax) * (cz - az) - (cx - ax) * (pz - az);
  const hasNeg = d0 < -1e-5 || d1 < -1e-5 || d2 < -1e-5;
  const hasPos = d0 > 1e-5 || d1 > 1e-5 || d2 > 1e-5;
  return !(hasNeg && hasPos);
}

function markGridCell(grid: AshfoxWaterElevationGrid, cx: number, cz: number, y: number): void {
  if (cx < 0 || cx >= grid.cols || cz < 0 || cz >= grid.rows) return;
  const idx = cz * grid.cols + cx;
  grid.wetMask[idx] = 1;
  if (y > grid.maxWaterY[idx]!) grid.maxWaterY[idx] = y;
}

export function rasterizeWaterTri(
  grid: AshfoxWaterElevationGrid,
  v0: Vec3Like,
  v1: Vec3Like,
  v2: Vec3Like,
  y: number,
): void {
  const gx0 = Math.max(0, Math.floor((Math.min(v0.x, v1.x, v2.x) - grid.minX) / grid.cellSize));
  const gx1 = Math.min(
    grid.cols - 1,
    Math.floor((Math.max(v0.x, v1.x, v2.x) - grid.minX) / grid.cellSize),
  );
  const gz0 = Math.max(0, Math.floor((Math.min(v0.z, v1.z, v2.z) - grid.minZ) / grid.cellSize));
  const gz1 = Math.min(
    grid.rows - 1,
    Math.floor((Math.max(v0.z, v1.z, v2.z) - grid.minZ) / grid.cellSize),
  );
  if (gx1 < gx0 || gz1 < gz0) return;
  if (gx1 - gx0 <= 2 && gz1 - gz0 <= 2) {
    for (let cz = gz0; cz <= gz1; cz += 1) {
      for (let cx = gx0; cx <= gx1; cx += 1) markGridCell(grid, cx, cz, y);
    }
    return;
  }
  for (const pt of [v0, v1, v2]) {
    markGridCell(
      grid,
      Math.floor((pt.x - grid.minX) / grid.cellSize),
      Math.floor((pt.z - grid.minZ) / grid.cellSize),
      y,
    );
  }
  for (let cz = gz0; cz <= gz1; cz += 1) {
    const zMid = grid.minZ + (cz + 0.5) * grid.cellSize;
    for (let cx = gx0; cx <= gx1; cx += 1) {
      const xMid = grid.minX + (cx + 0.5) * grid.cellSize;
      if (pointInTri2D(xMid, zMid, v0.x, v0.z, v1.x, v1.z, v2.x, v2.z)) {
        markGridCell(grid, cx, cz, y);
      }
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
