import { fillUnused } from './procedural/cutout';
import type { TextureUsedArea } from '../model/texture';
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

const scharrAt = (
  heights: Float32Array,
  stride: number,
  x: number,
  y: number,
  b: NormalRegionBounds,
): readonly [number, number] => {
  const xl = Math.max(b.x, x - 1);
  const xr = Math.min(b.x + b.width - 1, x + 1);
  const yt = Math.max(b.y, y - 1) * stride;
  const ym = y * stride;
  const yb = Math.min(b.y + b.height - 1, y + 1) * stride;
  const du =
    (3 * (heights[yt + xr]! - heights[yt + xl]!) +
      10 * (heights[ym + xr]! - heights[ym + xl]!) +
      3 * (heights[yb + xr]! - heights[yb + xl]!)) /
    32;
  const dv =
    (3 * (heights[yb + xl]! - heights[yt + xl]!) +
      10 * (heights[yb + x]! - heights[yt + x]!) +
      3 * (heights[yb + xr]! - heights[yt + xr]!)) /
    32;
  return [du, dv];
};

/**
 * The single authority for Ashfox's normal-map convention: glTF/OpenGL
 * tangent space, +X = image right, +Y = image up (green up), +Z = out.
 * `du`/`dv` are height gradients along image columns and rows (rows grow
 * downward), so the image-up gradient is `-dv` and the normal's Y is `+dv`.
 */
const tangentNormalFromHeightGradient = (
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
  const [nx, ny, nz] = tangentNormalFromHeightGradient(du, dv, scale);
  const r = clampByte(nx * 127 + 128);
  const g = clampByte(ny * 127 + 128);
  const b = clampByte(nz * 127 + 128);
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
  used: readonly TextureUsedArea[] = [],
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
  fillUnused(rgba, width, height, used, 4);
  return hasRelief ? { width, height, rgba: publishReadonly(rgba) } : undefined;
};
