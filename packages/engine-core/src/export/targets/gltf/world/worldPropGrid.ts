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

/** Derives the unified cantilever wind sway specification from explicit world-space bounds. */
export const buildPropSwaySpec = (
  maxY: number,
  maxR: number,
  pivotY: number,
  seed: number,
): CrownSwaySpec => {
  const spanH = Math.max(0.5, maxY - pivotY);
  const hQ = Math.max(1, Math.round(spanH * 64));
  const phase01 = 0.001 + 0.998 * ((seed & 0xffff) / 65535);
  return { pivotY, maxY, maxR: Math.max(0.5, maxR), packedUv1X: hQ + phase01 };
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
