/**
 * Shared per-corner voxel ambient-occlusion kernel. Callers supply occupancy of the two
 * edge neighbours and the diagonal neighbour of a face corner; the kernel returns an
 * occlusion level (0 = open, 3 = fully occluded) and its linear brightness factor.
 */
export type VoxelAoLevel = 0 | 1 | 2 | 3;

/** Linear brightness per occlusion level. */
export const VOXEL_AO_CURVE: readonly [number, number, number, number] = [1.0, 0.78, 0.58, 0.4];

export const voxelAoLevel = (side1: 0 | 1, side2: 0 | 1, corner: 0 | 1): VoxelAoLevel =>
  side1 === 1 && side2 === 1 ? 3 : ((side1 + side2 + corner) as VoxelAoLevel);

/** True when a quad should be split along its 1-3 diagonal to keep AO interpolation symmetric. */
export const aoQuadFlip = (ao0: number, ao1: number, ao2: number, ao3: number): boolean =>
  ao0 + ao2 > ao1 + ao3;
