import { clamp01, clampByte } from '@ashfox/internal-contracts';
import { publishReadonly } from '../readonlyBuffer';
import type { TexturePbrMapRaster } from '../model/texture';

export interface NormalRegionBounds {
  readonly x: number;
  readonly y: number;
  readonly width: number;
  readonly height: number;
  readonly strength: number;
}

const sampleClamped = (
  heights: Float32Array,
  atlasWidth: number,
  x: number,
  y: number,
  xMin: number,
  xMax: number,
  yMin: number,
  yMax: number,
): number => {
  const cx = Math.max(xMin, Math.min(xMax, x));
  const cy = Math.max(yMin, Math.min(yMax, y));
  return heights[cy * atlasWidth + cx] ?? 0.5;
};

const scharrAt = (
  heights: Float32Array,
  atlasWidth: number,
  x: number,
  y: number,
  bounds: NormalRegionBounds,
): readonly [number, number] => {
  const xMin = bounds.x;
  const xMax = bounds.x + bounds.width - 1;
  const yMin = bounds.y;
  const yMax = bounds.y + bounds.height - 1;
  const h00 = sampleClamped(heights, atlasWidth, x - 1, y - 1, xMin, xMax, yMin, yMax);
  const h01 = sampleClamped(heights, atlasWidth, x, y - 1, xMin, xMax, yMin, yMax);
  const h02 = sampleClamped(heights, atlasWidth, x + 1, y - 1, xMin, xMax, yMin, yMax);
  const h10 = sampleClamped(heights, atlasWidth, x - 1, y, xMin, xMax, yMin, yMax);
  const h12 = sampleClamped(heights, atlasWidth, x + 1, y, xMin, xMax, yMin, yMax);
  const h20 = sampleClamped(heights, atlasWidth, x - 1, y + 1, xMin, xMax, yMin, yMax);
  const h21 = sampleClamped(heights, atlasWidth, x, y + 1, xMin, xMax, yMin, yMax);
  const h22 = sampleClamped(heights, atlasWidth, x + 1, y + 1, xMin, xMax, yMin, yMax);
  const du = (3 * (h02 - h00) + 10 * (h12 - h10) + 3 * (h22 - h20)) / 32;
  const dv = (3 * (h20 - h00) + 10 * (h21 - h01) + 3 * (h22 - h02)) / 32;
  return [du, dv];
};

const quantizeNormalComponent = (value: number): number => {
  const clamped = Math.max(-1, Math.min(1, value));
  const bin = Math.round(Math.sign(clamped) * Math.sqrt(Math.abs(clamped)) * 7);
  const unit = bin / 7;
  return Math.sign(unit) * unit * unit;
};

/**
 * The single authority for Ashfox's normal-map convention: glTF/OpenGL
 * tangent space, +X = image right, +Y = image up (green up), +Z = out.
 * `du`/`dv` are height gradients along image columns and rows (rows grow
 * downward), so the image-up gradient is `-dv` and the normal's Y is `+dv`.
 */
export const tangentNormalFromHeightGradient = (
  du: number,
  dv: number,
  scale: number,
): readonly [number, number, number] => {
  const tx = -scale * du;
  const ty = scale * dv;
  const invLen = 1 / Math.hypot(tx, ty, 1);
  return [tx * invLen, ty * invLen, invLen];
};

const encodeNormalPixel = (
  rgba: Uint8Array,
  offset: number,
  du: number,
  dv: number,
  scale: number,
): boolean => {
  const [nx, ny] = tangentNormalFromHeightGradient(du, dv, scale);
  // Quantize to <= 15x15 = 225 unit pairs so encodeCanonicalPng emits indexed PLTE PNGs.
  const qx = quantizeNormalComponent(nx);
  const qy = quantizeNormalComponent(ny);
  const qz = Math.sqrt(Math.max(0.04, 1 - qx * qx - qy * qy));
  const invLen = 1 / Math.hypot(qx, qy, qz);
  const r = clampByte(qx * invLen * 127 + 128);
  const g = clampByte(qy * invLen * 127 + 128);
  const b = clampByte(qz * invLen * 127 + 128);
  rgba[offset] = r;
  rgba[offset + 1] = g;
  rgba[offset + 2] = b;
  rgba[offset + 3] = 255;
  return r !== 128 || g !== 128 || b !== 255;
};

const applyRegionNormals = (
  heights: Float32Array,
  atlasWidth: number,
  atlasHeight: number,
  region: NormalRegionBounds,
  rgba: Uint8Array,
): boolean => {
  if (region.strength <= 0 || region.width <= 0 || region.height <= 0) return false;
  const scale = clamp01(region.strength);
  const xEnd = Math.min(atlasWidth, region.x + region.width);
  const yEnd = Math.min(atlasHeight, region.y + region.height);
  let hasDetail = false;
  for (let y = Math.max(0, region.y); y < yEnd; y += 1) {
    for (let x = Math.max(0, region.x); x < xEnd; x += 1) {
      const [du, dv] = scharrAt(heights, atlasWidth, x, y, region);
      if (encodeNormalPixel(rgba, (y * atlasWidth + x) * 4, du, dv, scale)) {
        hasDetail = true;
      }
    }
  }
  return hasDetail;
};

/**
 * Apply 3x3 Scharr gradient filter on a scalar height field [0, 1] and synthesize an
 * OpenGL/glTF tangent-space normal map raster around RGB (128, 128, 255).
 * Returns undefined when all regions have zero effective strength or flat normals.
 */
export const synthesizeNormalMapRgba = (
  width: number,
  height: number,
  heights: Float32Array,
  regions: readonly NormalRegionBounds[],
): TexturePbrMapRaster | undefined => {
  if (width <= 0 || height <= 0 || regions.every((r) => r.strength <= 0)) return undefined;
  const rgba = new Uint8Array(width * height * 4);
  for (let i = 0; i < rgba.length; i += 4) {
    rgba[i] = 128;
    rgba[i + 1] = 128;
    rgba[i + 2] = 255;
    rgba[i + 3] = 255;
  }
  let hasRelief = false;
  for (const region of regions) {
    if (applyRegionNormals(heights, width, height, region, rgba)) hasRelief = true;
  }
  return hasRelief ? { width, height, rgba: publishReadonly(rgba) } : undefined;
};
