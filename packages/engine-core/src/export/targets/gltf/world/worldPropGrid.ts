import { srgb, type SrgbRgb } from '../../../../textures/colorSpace';
import type { VertexColorWriter } from '../../../../textures/vertexColor';
import type { PropSurfaceRole } from './worldAtlasPbr';

export interface PropMeshDraft {
  readonly positions: number[];
  readonly normals: number[];
  readonly uvs: number[];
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
