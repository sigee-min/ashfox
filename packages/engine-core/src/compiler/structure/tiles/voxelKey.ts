import type { IntVec3 } from '../../../project/structure/contract';

export const voxelBoundsError = ([w, h, d]: IntVec3, [x, y, z]: IntVec3) =>
  x < 0 || x >= w || y < 0 || y >= h || z < 0 || z >= d
    ? `(${x}, ${y}, ${z}) outside (${w}, ${h}, ${d})`
    : undefined;

const VOXEL_XZ_BIAS = 131_072; // 2^17 -> [-131072, 131071] (18 bits)
const VOXEL_Y_BIAS = 65_536; // 2^16 -> [-65536, 65535] (17 bits)
const VOXEL_Y_SPAN = 131_072; // 2^17
const VOXEL_XZ_SPAN = 262_144; // 2^18

const CELL_XZ_BIAS = 33_554_432; // 2^25 -> [-33554432, 33554431] (26 bits)
const CELL_XZ_SPAN = 67_108_864; // 2^26

const assertCoord = (value: number, bias: number, axis: string): void => {
  if (!Number.isInteger(value) || value < -bias || value >= bias) {
    throw new RangeError(
      `Voxel coordinate ${axis}=${value} outside packed integer range [${-bias}, ${bias - 1}].`,
    );
  }
};

/**
 * Bijectively packs 3D integer coordinates into a 53-bit safe integer key.
 * Supports x,z in [-131072, 131071] and y in [-65536, 65535] with zero collisions.
 */
export const packVoxelKey = (x: number, y: number, z: number): number => {
  assertCoord(x, VOXEL_XZ_BIAS, 'x');
  assertCoord(y, VOXEL_Y_BIAS, 'y');
  assertCoord(z, VOXEL_XZ_BIAS, 'z');
  return (
    ((x + VOXEL_XZ_BIAS) * VOXEL_Y_SPAN + (y + VOXEL_Y_BIAS)) * VOXEL_XZ_SPAN + (z + VOXEL_XZ_BIAS)
  );
};

/**
 * Bijectively packs 2D integer (x, z) coordinates into a 52-bit safe integer key.
 * Supports x,z in [-33554432, 33554431] with zero collisions.
 */
export const packCellKey = (x: number, z: number): number => {
  assertCoord(x, CELL_XZ_BIAS, 'x');
  assertCoord(z, CELL_XZ_BIAS, 'z');
  return (x + CELL_XZ_BIAS) * CELL_XZ_SPAN + (z + CELL_XZ_BIAS);
};
