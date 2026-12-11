import type { CubeFaceDirection } from '../../model/scene';
import type { BlockRotation, CardinalFacing, IntVec3 } from '../../project/structure/contract';
import type { StructureRoomMeta } from './contract';
import { classifyRoomCell } from './ops/octagon';

/** Six axis-aligned cube face directions in canonical mesh order. */
export const DIRS6: readonly CubeFaceDirection[] = Object.freeze([
  'north',
  'south',
  'east',
  'west',
  'up',
  'down',
]);

/** Four horizontal cardinal directions. */
export const CARDINALS: readonly CardinalFacing[] = Object.freeze([
  'north',
  'south',
  'east',
  'west',
]);

/** Four horizontal XZ neighbor offsets. */
export const DIRS4: readonly (readonly [number, number])[] = Object.freeze([
  [1, 0],
  [-1, 0],
  [0, 1],
  [0, -1],
]);

/** Six axis-aligned 3D neighbor offsets. */
export const DIR_OFFSETS6: readonly IntVec3[] = Object.freeze([
  [1, 0, 0],
  [-1, 0, 0],
  [0, 1, 0],
  [0, -1, 0],
  [0, 0, 1],
  [0, 0, -1],
]);

/** Maps each cardinal facing to its opposite horizontal direction. */
export const OPPOSITE: Readonly<Record<CardinalFacing, CardinalFacing>> = Object.freeze({
  north: 'south',
  south: 'north',
  east: 'west',
  west: 'east',
});

const NORTH_FORWARD_YAW: Readonly<Record<CardinalFacing, BlockRotation>> = Object.freeze({
  north: 0,
  east: 270,
  south: 180,
  west: 90,
});

/** North-forward instance +Y CCW rotation, including quantized interior CW residual yaw. */
export const northForwardInstanceYaw = (
  facing: CardinalFacing,
  residualYawDeg = 0,
): BlockRotation => {
  const baseYaw = NORTH_FORWARD_YAW[facing];
  if (residualYawDeg === 0) return baseYaw;
  const deg = baseYaw - residualYawDeg;
  return ((((Math.round(deg / 90) * 90) % 360) + 360) % 360) as BlockRotation;
};

/** Reads a voxel state index from a sized voxel grid, returning `-1` when out of bounds. */
export const voxelAt = (
  grid: { readonly size: IntVec3; readonly voxels: ArrayLike<number> },
  x: number,
  y: number,
  z: number,
): number => {
  const [w, h, d] = grid.size;
  if (x < 0 || x >= w || y < 0 || y >= h || z < 0 || z >= d) return -1;
  return grid.voxels[(y * d + z) * w + x]!;
};

/** Returns true when `(x, y, z)` lies strictly inside any declared room interior. */
export const isInsideAnyRoom = (
  rooms: readonly StructureRoomMeta[] | ReadonlyMap<string, StructureRoomMeta>,
  x: number,
  y: number,
  z: number,
): boolean => {
  for (const r of rooms.values()) {
    if (classifyRoomCell(r, x, y, z) === 'interior') return true;
  }
  return false;
};
