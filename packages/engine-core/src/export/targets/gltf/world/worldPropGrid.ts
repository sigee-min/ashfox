import { clamp01 } from '@ashfox/internal-contracts';
import { srgb, toLinear, type SrgbRgb } from '../../../../textures/colorSpace';
import type { PropSurfaceRole } from './worldAtlasPbr';
import type { FloraCellId } from './worldFloraTex';

export interface PropCell {
  readonly role: PropSurfaceRole;
  readonly tint: SrgbRgb;
}

/** Voxel edge length in metres and the authored cell (role + sRGB tint) of each packed 30-bit `x,y,z` cell. */
export interface VoxelGrid {
  readonly size: number;
  readonly cells: ReadonlyMap<number, PropCell | SrgbRgb>;
}

/** One outer rim sprig accent anchored on a crown perimeter corner in prop local metres. */
export interface BotanicalCard {
  readonly cell: FloraCellId;
  readonly origin: readonly [number, number, number];
  readonly tip: readonly [number, number, number];
  readonly halfWidth: number;
  readonly rollRad: number;
  readonly innerTint: ReturnType<typeof toLinear>;
  readonly outerTint: ReturnType<typeof toLinear>;
  readonly swayWeight: number;
}

const PROP_VOXEL_BIAS = 512;
const PROP_VOXEL_MASK = 0x3ff;

/** Packs integer prop voxel coords in [-512..511] into a sortable 30-bit integer key. */
export const voxelKey = (x: number, y: number, z: number): number => {
  if (x < -512 || x >= 512 || y < -512 || y >= 512 || z < -512 || z >= 512) {
    throw new RangeError(`Prop voxel coordinate (${x},${y},${z}) outside [-512..511].`);
  }
  return (
    (((x + PROP_VOXEL_BIAS) << 20) | ((y + PROP_VOXEL_BIAS) << 10) | (z + PROP_VOXEL_BIAS)) >>> 0
  );
};

export const decodeVoxelX = (k: number): number => ((k >>> 20) & PROP_VOXEL_MASK) - PROP_VOXEL_BIAS;
export const decodeVoxelY = (k: number): number => ((k >>> 10) & PROP_VOXEL_MASK) - PROP_VOXEL_BIAS;
export const decodeVoxelZ = (k: number): number => (k & PROP_VOXEL_MASK) - PROP_VOXEL_BIAS;

const DIRS_6 = [
  [1, 0, 0],
  [-1, 0, 0],
  [0, 1, 0],
  [0, -1, 0],
  [0, 0, 1],
  [0, 0, -1],
] as const;

export const DIRS_4 = [
  [1, 0],
  [-1, 0],
  [0, 1],
  [0, -1],
] as const;

export const shade = (rgb: SrgbRgb, k: number): SrgbRgb =>
  srgb(Math.min(1, rgb[0] * k), Math.min(1, rgb[1] * k), Math.min(1, rgb[2] * k));

export const setCell = (
  cells: Map<number, PropCell>,
  x: number,
  y: number,
  z: number,
  role: PropSurfaceRole,
  tint: SrgbRgb,
): void => {
  cells.set(voxelKey(x, y, z), { role, tint });
};

/** Removes floating fragments not grounded at `y === 0`. */
export const pruneDisconnected = (cells: Map<number, PropCell>): void => {
  const visited = new Set<number>();
  const queue: number[] = [];
  for (const key of cells.keys()) {
    if (decodeVoxelY(key) !== 0) continue;
    visited.add(key);
    queue.push(key);
  }
  for (let head = 0; head < queue.length; head += 1) {
    const key = queue[head]!;
    const [cx, cy, cz] = [decodeVoxelX(key), decodeVoxelY(key), decodeVoxelZ(key)];
    for (const [dx, dy, dz] of DIRS_6) {
      const nk = voxelKey(cx + dx, cy + dy, cz + dz);
      if (!cells.has(nk) || visited.has(nk)) continue;
      visited.add(nk);
      queue.push(nk);
    }
  }
  for (const key of cells.keys()) if (!visited.has(key)) cells.delete(key);
};

const LEAF_TEMP_BUCKETS = 4;

const tempBucketTint = (shadowRgb: SrgbRgb, topRgb: SrgbRgb, bucket: number): SrgbRgb => {
  const t = bucket / (LEAF_TEMP_BUCKETS - 1);
  // Cool forest-teal shadow (0.52x) -> warm sunlit chartreuse (1.08x) across discrete tiers.
  const cool: SrgbRgb = srgb(shadowRgb[0] * 0.44, shadowRgb[1] * 0.56, shadowRgb[2] * 0.58);
  const warm: SrgbRgb = srgb(
    Math.min(1, topRgb[0] * 1.06),
    Math.min(1, topRgb[1] * 1.08),
    Math.min(1, topRgb[2] * 0.86),
  );
  return srgb(
    cool[0] + (warm[0] - cool[0]) * t,
    cool[1] + (warm[1] - cool[1]) * t,
    cool[2] + (warm[2] - cool[2]) * t,
  );
};

const crownCellExposure = (
  raw: ReadonlyMap<number, PropSurfaceRole>,
  x: number,
  y: number,
  z: number,
): number => {
  let overhang = 0;
  for (let dy = 2; dy <= 5; dy += 1) {
    if (raw.has(voxelKey(x, y + dy, z))) {
      overhang = 1;
      break;
    }
  }
  const hasAbove = raw.has(voxelKey(x, y + 1, z));
  return !hasAbove && overhang === 1 ? 0.0 : overhang === 1 ? 0.55 : 1.0;
};

/** Applies 3D cavity AO + vertical color-temperature gradient quantized into mergeable buckets. */
export const shadeLeafVolume = (
  raw: ReadonlyMap<number, PropSurfaceRole>,
  voxelSize: number,
  shadowRgb: SrgbRgb,
  topRgb: SrgbRgb,
  overrideTints?: ReadonlyMap<number, SrgbRgb>,
): VoxelGrid => {
  let minY = Infinity;
  let maxY = -Infinity;
  for (const key of raw.keys()) {
    const y = decodeVoxelY(key);
    if (y < minY) minY = y;
    if (y > maxY) maxY = y;
  }
  const spanY = Math.max(1, maxY - minY);
  const palette = Array.from({ length: LEAF_TEMP_BUCKETS }, (_, b) =>
    tempBucketTint(shadowRgb, topRgb, b),
  );
  const cells = new Map<number, PropCell>();
  for (const [key, role] of raw) {
    const override = overrideTints?.get(key);
    if (override) {
      cells.set(key, { role, tint: override });
      continue;
    }
    const [x, y, z] = [decodeVoxelX(key), decodeVoxelY(key), decodeVoxelZ(key)];
    const exp = crownCellExposure(raw, x, y, z);
    const band = Math.floor(clamp01((y - minY) / spanY) * 3.99) / 3;
    const mixVal = clamp01(exp * 0.45 + band * 0.55);
    const bucket =
      voxelSize >= 0.99
        ? mixVal >= 0.5
          ? LEAF_TEMP_BUCKETS - 1
          : 0
        : Math.min(
            LEAF_TEMP_BUCKETS - 1,
            Math.max(0, Math.round(mixVal * (LEAF_TEMP_BUCKETS - 1))),
          );
    cells.set(key, { role, tint: palette[bucket]! });
  }
  return { size: voxelSize, cells };
};

/** Downsamples a fine LOD0 raw leaf volume to coarser `targetSize` while preserving world Y/XZ bounds. */
export const downsampleRawLeafVolume = (
  baseRaw: ReadonlyMap<number, PropSurfaceRole>,
  baseSize: number,
  targetSize: number,
  minWorldY = 0,
): Map<number, PropSurfaceRole> => {
  const minCellY = minWorldY > 0 ? Math.ceil(minWorldY / targetSize) : -Infinity;
  const out = new Map<number, PropSurfaceRole>();
  for (const [key, role] of baseRaw) {
    const wx = (decodeVoxelX(key) + 0.5) * baseSize;
    const wy = (decodeVoxelY(key) + 0.5) * baseSize;
    const wz = (decodeVoxelZ(key) + 0.5) * baseSize;
    const cy = Math.max(minCellY, Math.floor(wy / targetSize));
    const ck = voxelKey(Math.floor(wx / targetSize), cy, Math.floor(wz / targetSize));
    if (!out.has(ck)) out.set(ck, role);
  }
  return out;
};
