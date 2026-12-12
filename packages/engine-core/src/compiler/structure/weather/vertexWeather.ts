import { clamp01 } from '@ashfox/internal-contracts';
import { VOXEL_AO_CURVE, voxelAoLevel } from '../../../math/voxelAo';
import type { CubeFaceDirection } from '../../../model/scene';
import type { IntVec3 } from '../../../project/structure/contract';
import type { BlockDescriptor } from '../tiles/blocks';
import type { StructureGrid, StructureLightingField } from '../contract';
import { ROOM_INSIDE, ROOM_NEAR, roomFlagsAt } from '../interior/roomMask';

export interface VertexWeatherSample {
  r: number;
  g: number;
  b: number;
  bucket: number;
}

interface ChimneyStackInfo {
  readonly upperRoofY: number;
  readonly tops: readonly IntVec3[];
}

const CHIMNEY_CACHE = new WeakMap<StructureGrid, ChimneyStackInfo>();

const isChimneyMasonry = (desc: BlockDescriptor): boolean =>
  desc.shape === 'full' &&
  (desc.top === 'bricks' ||
    desc.top === 'deepslate_bricks' ||
    desc.top === 'deepslate_tiles' ||
    desc.top === 'stone_bricks' ||
    desc.top === 'cobblestone');

const isTopCapOrAir = (
  grid: StructureGrid,
  descs: readonly BlockDescriptor[],
  x: number,
  y: number,
  z: number,
): boolean => {
  const [w, h, d] = grid.size;
  if (y >= h) return true;
  const v = grid.voxels[(y * d + z) * w + x]!;
  if (v <= 0) return true;
  const shape = descs[v]!.shape;
  return shape === 'slab' || shape === 'campfire';
};

const findUpperRoofY = (grid: StructureGrid, descs: readonly BlockDescriptor[]): number => {
  const [w, h, d] = grid.size;
  let upperRoofY = 0;
  for (let i = 0; i < w * h * d; i += 1) {
    const v = grid.voxels[i]!;
    if (v <= 0 || descs[v]!.shape !== 'stair') continue;
    const y = Math.floor(i / (w * d));
    if (y > upperRoofY) upperRoofY = y;
  }
  return upperRoofY;
};

const findColumnChimneyTop = (
  grid: StructureGrid,
  descs: readonly BlockDescriptor[],
  x: number,
  z: number,
  upperRoofY: number,
): IntVec3 | null => {
  const [w, h, d] = grid.size;
  for (let y = h - 1; y >= upperRoofY; y -= 1) {
    const v = grid.voxels[(y * d + z) * w + x]!;
    if (v <= 0) continue;
    if (isChimneyMasonry(descs[v]!) && isTopCapOrAir(grid, descs, x, y + 1, z)) {
      return [x, y, z];
    }
    return null;
  }
  return null;
};

const scanRoofAndChimneys = (
  grid: StructureGrid,
  descs: readonly BlockDescriptor[],
): ChimneyStackInfo => {
  const upperRoofY = findUpperRoofY(grid, descs);
  if (upperRoofY < 3) return { upperRoofY, tops: [] };
  const [w, _h, d] = grid.size;
  const tops: IntVec3[] = [];
  for (let z = 0; z < d; z += 1) {
    for (let x = 0; x < w; x += 1) {
      const top = findColumnChimneyTop(grid, descs, x, z, upperRoofY);
      if (top) tops.push(top);
    }
  }
  return { upperRoofY, tops };
};

const chimneyInfoFor = (
  grid: StructureGrid,
  descs: readonly BlockDescriptor[],
): ChimneyStackInfo => {
  let cached = CHIMNEY_CACHE.get(grid);
  if (!cached) {
    cached = scanRoofAndChimneys(grid, descs);
    CHIMNEY_CACHE.set(grid, cached);
  }
  return cached;
};

export const isInsideEnclosedRoom = (
  grid: StructureGrid,
  x: number,
  y: number,
  z: number,
): boolean => (roomFlagsAt(grid, x, y, z) & ROOM_INSIDE) !== 0;

export const isNearEnclosedRoom = (grid: StructureGrid, x: number, y: number, z: number): boolean =>
  (roomFlagsAt(grid, x, y, z) & ROOM_NEAR) !== 0;

const isExteriorSample = (
  grid: StructureGrid,
  lighting: StructureLightingField,
  sx: number,
  sy: number,
  sz: number,
): boolean => {
  if (sy < 0) return false;
  const size = grid.size;
  const w = size[0];
  const h = size[1];
  const d = size[2];
  if (sx < 0 || sx >= w || sy >= h || sz < 0 || sz >= d) return true;
  const idx = (sy * d + sz) * w + sx;
  if (lighting.sky[idx]! < 120) return false;
  return !isInsideEnclosedRoom(grid, sx, sy, sz);
};

const chimneySootLevel = (
  grid: StructureGrid,
  descs: readonly BlockDescriptor[],
  x: number,
  y: number,
  z: number,
): 0 | 1 | 2 => {
  const info = chimneyInfoFor(grid, descs);
  if (info.tops.length === 0 || y < info.upperRoofY - 1) return 0;
  let best: 0 | 1 | 2 = 0;
  for (const [tx, ty, tz] of info.tops) {
    if (y < ty - 2 || y > ty + 1) continue;
    const dist = Math.max(Math.abs(x - tx), Math.abs(z - tz));
    if (dist <= 1 && y >= ty - 1) return 2;
    if (dist <= 2) best = 1;
  }
  return best;
};

const blendMul = (
  out: VertexWeatherSample,
  tr: number,
  tg: number,
  tb: number,
  t: number,
): void => {
  out.r *= 1 + (tr - 1) * t;
  out.g *= 1 + (tg - 1) * t;
  out.b *= 1 + (tb - 1) * t;
};

/**
 * Weather albedo tints only: moss near the ground (never on undersides) and chimney soot.
 * No eave shadow or sky-light hue lives here; overhangs darken through sky visibility.
 */
export const sampleVertexWeather = (
  grid: StructureGrid,
  descs: readonly BlockDescriptor[],
  lighting: StructureLightingField,
  x: number,
  y: number,
  z: number,
  sx: number,
  sy: number,
  sz: number,
  dir: CubeFaceDirection,
  out: VertexWeatherSample,
): void => {
  out.r = 1;
  out.g = 1;
  out.b = 1;
  out.bucket = 0;
  if (!isExteriorSample(grid, lighting, sx, sy, sz)) return;
  const moss: 0 | 1 | 2 = dir === 'down' || y > 1 ? 0 : y === 0 ? 2 : 1;
  const soot = chimneySootLevel(grid, descs, x, y, z);
  if (moss > 0) blendMul(out, 0.89, 0.94, 0.86, moss === 2 ? 1 : 0.5);
  if (soot > 0) blendMul(out, 0.74, 0.73, 0.75, soot === 2 ? 1 : 0.55);
  out.bucket = (moss << 2) | soot;
};

const occluderAt = (
  grid: StructureGrid,
  descs: readonly BlockDescriptor[],
  x: number,
  y: number,
  z: number,
  maxY: number,
): 0 | 1 => {
  const size = grid.size;
  const w = size[0];
  const h = size[1];
  const d = size[2];
  const yLim = h < maxY ? h : maxY;
  if (x < 0 || x >= w || y < 0 || y >= yLim || z < 0 || z >= d) return 0;
  const idx = (y * d + z) * w + x;
  const v = grid.voxels[idx]!;
  return v > 0 && grid.customTags[idx] === null && descs[v]!.solidOpaque ? 1 : 0;
};

const aoCorner = (
  s1: 0 | 1,
  s2: 0 | 1,
  grid: StructureGrid,
  descs: readonly BlockDescriptor[],
  cx: number,
  cy: number,
  cz: number,
  maxY: number,
): number =>
  s1 === 1 && s2 === 1 ? 3 : voxelAoLevel(s1, s2, occluderAt(grid, descs, cx, cy, cz, maxY));

export const faceAo4 = (
  grid: StructureGrid,
  descs: readonly BlockDescriptor[],
  sx: number,
  sy: number,
  sz: number,
  uAxis: IntVec3,
  vAxis: IntVec3,
  maxY: number,
): number => {
  const ux = uAxis[0];
  const uy = uAxis[1];
  const uz = uAxis[2];
  const vx = vAxis[0];
  const vy = vAxis[1];
  const vz = vAxis[2];
  const nU = occluderAt(grid, descs, sx - ux, sy - uy, sz - uz, maxY);
  const pU = occluderAt(grid, descs, sx + ux, sy + uy, sz + uz, maxY);
  const nV = occluderAt(grid, descs, sx - vx, sy - vy, sz - vz, maxY);
  const pV = occluderAt(grid, descs, sx + vx, sy + vy, sz + vz, maxY);
  const ao0 = aoCorner(nU, nV, grid, descs, sx - ux - vx, sy - uy - vy, sz - uz - vz, maxY);
  const ao1 = aoCorner(pU, nV, grid, descs, sx + ux - vx, sy + uy - vy, sz + uz - vz, maxY);
  const ao2 = aoCorner(pU, pV, grid, descs, sx + ux + vx, sy + uy + vy, sz + uz + vz, maxY);
  const ao3 = aoCorner(nU, pV, grid, descs, sx - ux + vx, sy - uy + vy, sz - uz + vz, maxY);
  return (ao0 << 12) | (ao1 << 8) | (ao2 << 4) | ao3;
};

/** Writes one linear vertex color: the face occlusion/tint factor times the corner AO factor. */
export const writeVertexShade = (
  out: number[],
  offset: number,
  fr: number,
  fg: number,
  fb: number,
  ao: number,
): void => {
  const factor = VOXEL_AO_CURVE[ao]!;
  out[offset] = clamp01(fr * factor);
  out[offset + 1] = clamp01(fg * factor);
  out[offset + 2] = clamp01(fb * factor);
};

export const quantizeFaceTint = (fr: number, fg: number, fb: number, bucket: number): number => {
  const rgbTint =
    (Math.min(15, Math.round(fr * 15)) << 8) |
    (Math.min(15, Math.round(fg * 15)) << 4) |
    Math.min(15, Math.round(fb * 15));
  return (bucket << 16) | rgbTint;
};
