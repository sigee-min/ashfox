import { CUBE_FACE_DIRECTIONS, CUBE_FACE_FRAMES } from '../../model/scene';
import type { BlockRotation, CardinalFacing, IntVec3 } from '../../project/structure/contract';
import type { StructureRoomMeta } from './contract';
import { classifyRoomCell } from './ops/octagon';

/** Six axis-aligned cube face directions in canonical mesh order. */
export const DIRS6 = CUBE_FACE_DIRECTIONS;

/** Four horizontal cardinal directions. */
export const CARDINALS: readonly CardinalFacing[] = Object.freeze(
  DIRS6.filter((dir): dir is CardinalFacing => CUBE_FACE_FRAMES[dir].axes[0] !== 1),
);

/** Six axis-aligned 3D neighbor offsets, in +X,-X,+Y,-Y,+Z,-Z traversal order. */
export const DIR_OFFSETS6: readonly IntVec3[] = Object.freeze(
  DIRS6.map((dir) => CUBE_FACE_FRAMES[dir])
    .sort((a, b) => a.axes[0] - b.axes[0] || b.normalSign - a.normalSign)
    .map((frame) => frame.normal),
);

/** Four horizontal XZ neighbor offsets, in grid traversal order. */
export const DIRS4: readonly (readonly [number, number])[] = Object.freeze(
  DIR_OFFSETS6.filter(([, y]) => y === 0).map(([x, , z]) => Object.freeze([x, z] as const)),
);

export const mapCardinals = <T>(
  project: (direction: CardinalFacing) => T,
): Readonly<Record<CardinalFacing, T>> =>
  Object.freeze(
    Object.fromEntries(CARDINALS.map((dir) => [dir, project(dir)])) as Record<CardinalFacing, T>,
  );

/** Maps each cardinal facing to its opposite horizontal direction. */
export const OPPOSITE = mapCardinals((dir) =>
  CARDINALS.find((c) => c === CUBE_FACE_FRAMES[dir].opposite)!,
);

export const TURN_LEFT: Readonly<Record<CardinalFacing, CardinalFacing>> = Object.freeze({
  north: 'west',
  west: 'south',
  south: 'east',
  east: 'north',
});

export const TURN_RIGHT = mapCardinals((dir) => OPPOSITE[TURN_LEFT[dir]]);

export const readFacing = (props: Readonly<Record<string, string>>): CardinalFacing => {
  const facing = props.facing;
  return facing === 'south' || facing === 'east' || facing === 'west' ? facing : 'north';
};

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
