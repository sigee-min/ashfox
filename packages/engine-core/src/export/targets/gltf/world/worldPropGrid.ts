import { clamp01 } from '@ashfox/internal-contracts';
import { srgb, type SrgbRgb } from '../../../../textures/colorSpace';
import type { LinearVertexColors, VertexColorWriter } from '../../../../textures/vertexColor';
import type { PropSurfaceRole } from './worldAtlasPbr';

export interface PropMeshDraft {
  readonly positions: number[];
  readonly normals: number[];
  readonly uvs: number[];
  readonly uv1: number[] | null;
  readonly indices: number[];
  readonly colors: VertexColorWriter;
}

export interface FaceSpec {
  readonly d: readonly [number, number, number];
  readonly sliceAxis: 0 | 1 | 2;
  readonly uAxis: 0 | 1 | 2;
  readonly vAxis: 0 | 1 | 2;
  readonly c: readonly (readonly [number, number, number])[];
}

export type Vec3 = readonly [number, number, number];

export const PROP_TEXELS_PER_METER = 64;

const faceSpec = (
  d: readonly [number, number, number],
  sliceAxis: 0 | 1 | 2,
  uAxis: 0 | 1 | 2,
  vAxis: 0 | 1 | 2,
  c: readonly (readonly [number, number, number])[],
): FaceSpec => ({ d, sliceAxis, uAxis, vAxis, c });

export const VOXEL_FACES: readonly FaceSpec[] = [
  faceSpec([0, 1, 0], 1, 0, 2, [
    [0, 1, 0],
    [0, 1, 1],
    [1, 1, 1],
    [1, 1, 0],
  ]),
  faceSpec([0, -1, 0], 1, 0, 2, [
    [0, 0, 1],
    [0, 0, 0],
    [1, 0, 0],
    [1, 0, 1],
  ]),
  faceSpec([0, 0, 1], 2, 0, 1, [
    [0, 0, 1],
    [1, 0, 1],
    [1, 1, 1],
    [0, 1, 1],
  ]),
  faceSpec([0, 0, -1], 2, 0, 1, [
    [1, 0, 0],
    [0, 0, 0],
    [0, 1, 0],
    [1, 1, 0],
  ]),
  faceSpec([1, 0, 0], 0, 2, 1, [
    [1, 0, 1],
    [1, 0, 0],
    [1, 1, 0],
    [1, 1, 1],
  ]),
  faceSpec([-1, 0, 0], 0, 2, 1, [
    [0, 0, 0],
    [0, 0, 1],
    [0, 1, 1],
    [0, 1, 0],
  ]),
];

export const modPos = (v: number, m: number): number => ((v % m) + m) % m;
export const packSliceKey = (cu: number, cv: number): number => ((cv + 512) << 11) | (cu + 512);
export const packSrgbKey = (rgb: SrgbRgb): number =>
  (Math.round(rgb[0] * 255) << 16) | (Math.round(rgb[1] * 255) << 8) | Math.round(rgb[2] * 255);

export const normVec = (x: number, y: number, z: number, fallback: Vec3): Vec3 => {
  const len = Math.hypot(x, y, z);
  return len > 1e-4 ? [x / len, y / len, z / len] : fallback;
};

export interface PropCell {
  readonly role: PropSurfaceRole;
  readonly tint: SrgbRgb;
}

/** Voxel edge length in metres and the authored cell (role + sRGB tint) of each packed 30-bit `x,y,z` cell. */
export interface VoxelGrid {
  readonly size: number;
  readonly cells: ReadonlyMap<number, PropCell | SrgbRgb>;
}

export interface PropFoliageGeometry {
  readonly positions: readonly number[];
  readonly normals: readonly number[];
  readonly uvs: readonly number[];
  readonly uv1: readonly number[];
  readonly colors: LinearVertexColors;
  readonly indices: readonly number[];
}

export interface CrownSwaySpec {
  readonly pivotY: number;
  readonly maxY: number;
  readonly maxR: number;
  readonly packedUv1X: number;
}

/** Computes scale-invariant cantilever sway weight [0..1] shared across trunk, core, and outer leaf shells. */
export const crownSwayWeight = (
  px: number,
  py: number,
  pz: number,
  sway: CrownSwaySpec,
): number => {
  const hFrac = clamp01((py - sway.pivotY) / Math.max(0.5, sway.maxY - sway.pivotY));
  const rFrac = clamp01(Math.hypot(px, pz) / Math.max(0.5, sway.maxR));
  return clamp01(hFrac * 0.72 + rFrac * 0.28);
};

/** Computes grounded cantilever sway weight for trunk + root vertices so `y === 0` stays pinned. */
export const trunkSwayWeight = (
  px: number,
  py: number,
  pz: number,
  sway: CrownSwaySpec,
): number => {
  if (py <= 1e-4) return 0;
  if (sway.pivotY > 0 && py < sway.pivotY) {
    return crownSwayWeight(px, sway.pivotY, pz, sway) * clamp01(py / sway.pivotY);
  }
  return crownSwayWeight(px, py, pz, sway);
};

/** Derives the unified cantilever wind sway specification for a voxel foliage crown. */
export const buildCrownSwaySpec = (grid: VoxelGrid, seed: number): CrownSwaySpec => {
  let minY = Infinity;
  let maxY = -Infinity;
  let maxR = 0.5;
  for (const k of grid.cells.keys()) {
    const [x, y, z] = [decodeVoxelX(k), decodeVoxelY(k), decodeVoxelZ(k)];
    minY = Math.min(minY, y * grid.size);
    maxY = Math.max(maxY, (y + 1) * grid.size);
    maxR = Math.max(maxR, Math.hypot(x * grid.size, z * grid.size) + grid.size * 0.5);
  }
  const pivotY = minY <= grid.size ? 0 : Math.max(0, minY - grid.size * 0.5);
  const spanH = Math.max(0.5, maxY - pivotY);
  const hQ = Math.max(1, Math.round(spanH * 64));
  const phase01 = 0.001 + 0.998 * ((seed & 0xffff) / 65535);
  return { pivotY, maxY, maxR, packedUv1X: hQ + phase01 };
};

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

const LEAF_TEMP_BUCKETS = 3;

const tempBucketTint = (shadowRgb: SrgbRgb, topRgb: SrgbRgb, bucket: number): SrgbRgb => {
  const t = bucket / Math.max(1, LEAF_TEMP_BUCKETS - 1);
  // Subtle 6-face-symmetric interior overhang cool tint (preserving <1.25 linear top/bottom invariance).
  const cool: SrgbRgb = srgb(shadowRgb[0] * 0.9, shadowRgb[1] * 0.93, shadowRgb[2] * 0.94);
  const warm: SrgbRgb = srgb(
    Math.min(1, topRgb[0]),
    Math.min(1, topRgb[1]),
    Math.min(1, topRgb[2]),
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
  for (let dy = 1; dy <= 3; dy += 1) {
    if (raw.has(voxelKey(x, y + dy, z))) {
      overhang = 1;
      break;
    }
  }
  const hasAbove = raw.has(voxelKey(x, y + 1, z));
  return !hasAbove && overhang === 1 ? 0.15 : overhang === 1 ? 0.65 : 1.0;
};

/** Applies 3D cavity exposure tinting quantized into mergeable buckets (preserving 6-face isotropy). */
export const shadeLeafVolume = (
  raw: ReadonlyMap<number, PropSurfaceRole>,
  voxelSize: number,
  shadowRgb: SrgbRgb,
  topRgb: SrgbRgb,
  overrideTints?: ReadonlyMap<number, SrgbRgb>,
): VoxelGrid => {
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
    const bucket = Math.min(
      LEAF_TEMP_BUCKETS - 1,
      Math.max(0, Math.round(clamp01(exp) * (LEAF_TEMP_BUCKETS - 1))),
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
