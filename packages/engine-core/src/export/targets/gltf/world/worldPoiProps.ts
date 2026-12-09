import type { VoxelGrid } from './worldPropGrid';
import { MAT, box, pair, row, voxels } from './worldPropKit';

/** Voxel edge of the authored stand-ins: two model units, so parts keep their modelled sizes. */
const MODEL_VOXEL_M = 0.125;

/**
 * `wall_lantern`'s bracket and 3x4x2 caged lamp (centred 1.875 m up), carried on a post so it
 * also stands in the open. The cage is open below so its light is not shadowed by the fixture.
 */
export const buildWallLantern = (): VoxelGrid =>
  voxels(MODEL_VOXEL_M, [
    box(MAT.darkWood, [0, 0, -1], [0, 18, -1]),
    box(MAT.iron, [0, 18, 0], [0, 18, 1]),
    box(MAT.iron, [-1, 17, 0], [1, 17, 1]),
    box(MAT.glow, [-1, 13, 0], [1, 16, 1]),
  ]);

/** `town_signpost`: stone plinth, oak mast, two opposed finger boards with crimson tips. */
export const buildTownSignpost = (): VoxelGrid =>
  voxels(MODEL_VOXEL_M, [
    box(MAT.stone, [-1, 0, -1], [1, 1, 1]),
    box(MAT.darkWood, [0, 2, 0], [0, 17, 0]),
    box(MAT.bronze, [0, 18, 0]),
    box(MAT.paleWood, [-1, 14, 1], [4, 15, 1]),
    box(MAT.crimson, [5, 14, 1], [5, 15, 1]),
    box(MAT.paleWood, [-4, 10, 1], [1, 11, 1]),
    box(MAT.crimson, [-5, 10, 1], [-5, 11, 1]),
  ]);

/** `war_banner`: staked pole and crossbar with a swallow-tailed, gold-edged crimson cloth. */
export const buildWarBanner = (): VoxelGrid =>
  voxels(MODEL_VOXEL_M, [
    box(MAT.darkWood, [-1, 0, -1], [1, 0, 1]),
    box(MAT.wood, [0, 1, 0], [0, 18, 0]),
    box(MAT.bronze, [0, 19, 0], [0, 20, 0]),
    box(MAT.darkWood, [1, 16, 0], [5, 16, 0]),
    box(MAT.crimson, [1, 7, 0], [5, 15, 0]),
    box(MAT.gold, [1, 15, 0], [5, 15, 0]),
    box(MAT.gold, [2, 10, 0], [4, 12, 0]),
    box(MAT.crimson, [3, 11, 0]),
    box(MAT.crimson, [1, 5, 0], [2, 6, 0]),
    box(MAT.crimson, [4, 5, 0], [5, 6, 0]),
  ]);

/** `alarm_bell`: a shingled four-post frame with the bronze bell on its yoke and a pull rope. */
export const buildAlarmBell = (): VoxelGrid =>
  voxels(MODEL_VOXEL_M, [
    box(MAT.wood, [-7, 0, -5], [7, 0, 5]),
    ...[-4, 4].map((z) => pair(MAT.darkWood, [5, 1, z], [5, 20, z])),
    ...[-4, 4].map((z) => box(MAT.darkWood, [-6, 21, z], [6, 21, z])),
    pair(MAT.darkWood, [5, 21, -3], [5, 21, 3]),
    box(MAT.darkWood, [-5, 18, 0], [5, 18, 0]),
    box(MAT.thatch, [-7, 22, -5], [7, 22, 5]),
    box(MAT.thatch, [-7, 23, -3], [7, 23, 3]),
    box(MAT.darkWood, [-7, 24, -1], [7, 24, 1]),
    box(MAT.bronze, [-1, 15, -1], [1, 17, 1]),
    box(MAT.bronze, [-2, 13, -2], [2, 14, 2]),
    box(MAT.iron, [0, 12, 0]),
    box(MAT.linen, [6, 9, 0], [6, 18, 0]),
    box(MAT.crimson, [6, 8, 0]),
  ]);

const totemMask = (y: number) => [
  box(MAT.goblin, [-2, y, 2], [2, y + 3, 2]),
  ...pair(MAT.goblin, [3, y + 2, 2], [4, y + 2, 2]),
  ...pair(MAT.fel, [1, y + 2, 3]),
  box(MAT.darkWood, [-2, y + 3, 3], [2, y + 3, 3]),
  box(MAT.goblin, [0, y + 1, 3]),
  ...pair(MAT.bone, [1, y, 3]),
];

/** `goblin_war_totem`: carved masks on a cairn, witch-fire on the crossbar, a horned skull on top. */
export const buildWarTotem = (): VoxelGrid =>
  voxels(MODEL_VOXEL_M, [
    box(MAT.darkStone, [-3, 0, -3], [3, 0, 3]),
    box(MAT.stone, [-2, 1, -2], [2, 1, 2]),
    pair(MAT.bone, [3, 1, 3], [3, 2, 3]),
    box(MAT.log, [-1, 2, -1], [1, 19, 1]),
    row(2, (i) => totemMask(5 + i * 6)),
    box(MAT.darkWood, [-6, 16, 0], [6, 16, 0]),
    pair(MAT.fel, [6, 17, 0], [6, 19, 0]),
    pair(MAT.crimson, [3, 12, 0], [3, 15, 0]),
    box(MAT.bone, [-2, 20, -2], [2, 22, 2]),
    box(MAT.bone, [-1, 20, 3], [1, 21, 3]),
    pair(MAT.fel, [1, 22, 2]),
    pair(MAT.bone, [3, 22, 0], [4, 22, 0]),
    pair(MAT.bone, [5, 23, 0], [5, 24, 0]),
  ]);
