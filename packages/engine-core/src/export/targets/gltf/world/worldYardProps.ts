import type { VoxelGrid } from './worldPropGrid';
import { MAT, box, pair, row, voxels } from './worldPropKit';

export const buildCrates = (): VoxelGrid =>
  voxels(0.11, [
    box(MAT.wood, [-5, 0, -3], [-1, 4, 1]),
    box(MAT.darkWood, [-5, 2, 2], [-1, 2, 2]),
    box(MAT.paleWood, [1, 0, -3], [4, 3, 1]),
    box(MAT.darkWood, [-4, 5, -2], [-2, 7, 0]),
    box(MAT.linen, [1, 0, 2], [3, 2, 3]),
    box(MAT.linen, [2, 3, 2]),
  ]);

const barrel = (x: number, height: number) => [
  box(MAT.wood, [x - 1, 0, -2], [x + 1, height, 2]),
  box(MAT.wood, [x - 2, 0, -1], [x + 2, height, 1]),
  ...[1, height - 1].flatMap((y) => [
    box(MAT.iron, [x - 1, y, -2], [x + 1, y, 2]),
    box(MAT.iron, [x - 2, y, -1], [x + 2, y, 1]),
  ]),
  box(MAT.darkWood, [x - 1, height, -1], [x + 1, height, 1]),
];

export const buildBarrels = (): VoxelGrid => voxels(0.12, [barrel(-3, 7), barrel(3, 6)]);

const wheel = (z: number) => [
  box(MAT.darkWood, [-1, 0, z], [1, 4, z]),
  box(MAT.darkWood, [-2, 1, z], [2, 3, z]),
  box(MAT.iron, [0, 2, z]),
];

export const buildCart = (): VoxelGrid =>
  voxels(0.15, [
    box(MAT.wood, [-5, 3, -3], [4, 3, 3]),
    box(MAT.paleWood, [-5, 4, -3], [4, 5, -3]),
    box(MAT.paleWood, [-5, 4, 3], [4, 5, 3]),
    box(MAT.paleWood, [-5, 4, -2], [-5, 5, 2]),
    box(MAT.darkWood, [5, 3, -2], [7, 3, -2]),
    box(MAT.darkWood, [5, 3, 2], [7, 3, 2]),
    box(MAT.darkWood, [4, 0, 0], [4, 2, 0]),
    wheel(-4),
    wheel(4),
    box(MAT.straw, [-4, 4, -2], [2, 5, 2]),
    box(MAT.straw, [-3, 6, -1], [0, 6, 1]),
  ]);

export const buildGarden = (): VoxelGrid =>
  voxels(0.15, [
    box(MAT.darkWood, [-7, 0, -4], [7, 1, 4]),
    box(MAT.soil, [-6, 1, -3], [6, 1, 3]),
    row(4, (i) => box(MAT.leaf, [-6 + i * 4, 2, -3], [-5 + i * 4, 2, -2])),
    row(6, (i) => box(MAT.paleLeaf, [-5 + i * 2, 2, 0], [-5 + i * 2, 2 + (i % 2), 0])),
    row(4, (i) => [
      box(MAT.leaf, [-5 + i * 3, 2, 3], [-5 + i * 3, 4, 3]),
      box(MAT.bloom, [-5 + i * 3, 3 + (i % 2), 3]),
    ]),
  ]);

/** A solid stack under a thatch cap; only the sawn ends facing out are cut log by log. */
export const buildWoodpile = (): VoxelGrid =>
  voxels(0.12, [
    pair(MAT.darkWood, [7, 0, -2], [7, 7, 1]),
    box(MAT.log, [-6, 0, -2], [6, 5, 1]),
    row(3, (level) =>
      row(4, (i) =>
        box(
          MAT.paleWood,
          [-6 + i * 3 + (level % 2), level * 2, 1],
          [-5 + i * 3 + (level % 2), level * 2, 1],
        ),
      ),
    ),
    box(MAT.thatch, [-7, 8, -2], [7, 8, 2]),
  ]);

export const buildHay = (): VoxelGrid =>
  voxels(0.16, [
    box(MAT.straw, [-4, 0, -3], [4, 3, 3]),
    box(MAT.straw, [-3, 4, -2], [3, 5, 2]),
    box(MAT.thatch, [-2, 6, -1], [2, 6, 1]),
    pair(MAT.rust, [2, 0, -3], [2, 3, 3]),
  ]);

export const buildTrough = (): VoxelGrid =>
  voxels(0.12, [
    box(MAT.darkWood, [-6, 0, -2], [6, 4, 2]),
    box(MAT.water, [-5, 4, -1], [5, 4, 1]),
    pair(MAT.iron, [4, 0, -2], [4, 3, 2]),
  ]);

export const buildCoal = (): VoxelGrid =>
  voxels(0.15, [
    box(MAT.coal, [-4, 0, -3], [4, 0, 3]),
    box(MAT.coal, [-3, 1, -3], [3, 1, 2]),
    box(MAT.coal, [-2, 2, -2], [2, 2, 1]),
    box(MAT.coal, [-1, 3, -1], [0, 3, 0]),
    box(MAT.darkWood, [-4, 1, -3], [-4, 2, 2]),
    box(MAT.iron, [3, 1, 1], [3, 5, 1]),
  ]);

export const buildAnvil = (): VoxelGrid =>
  voxels(0.12, [
    box(MAT.log, [-3, 0, -2], [1, 3, 2]),
    box(MAT.iron, [-2, 4, -1], [0, 4, 1]),
    box(MAT.iron, [-4, 5, -1], [2, 6, 1]),
    box(MAT.iron, [3, 6, 0]),
    box(MAT.rust, [3, 0, -3], [5, 0, 2]),
    box(MAT.iron, [4, 1, -2], [5, 1, 0]),
    box(MAT.rust, [5, 1, 1], [5, 3, 1]),
  ]);

/** A shop board hung from an arm on its own post, front on +Z. */
export const buildShopSign = (): VoxelGrid =>
  voxels(0.12, [
    box(MAT.darkStone, [-3, 0, -1], [-2, 0, 1]),
    box(MAT.darkWood, [-3, 1, 0], [-3, 18, 0]),
    box(MAT.darkWood, [-3, 17, 0], [3, 17, 0]),
    box(MAT.iron, [-1, 16, 0]),
    box(MAT.iron, [2, 16, 0]),
    box(MAT.paleWood, [-2, 11, 0], [3, 15, 0]),
    box(MAT.gold, [0, 12, 1], [1, 14, 1]),
  ]);

const post = (top: number) => pair(MAT.darkWood, [7, 0, -1], [7, top, 0]);

export const buildFence = (): VoxelGrid =>
  voxels(0.1, [
    box(MAT.wood, [-7, 3, 0], [7, 3, 0]),
    box(MAT.wood, [-7, 7, 0], [7, 7, 0]),
    row(4, (i) => box(MAT.paleWood, [-5 + i * 3, 1, -1], [-4 + i * 3, 9, -1])),
    post(10),
  ]);

export const buildYardWall = (): VoxelGrid =>
  voxels(0.1, [
    box(MAT.darkStone, [-7, 0, -1], [7, 2, 1]),
    box(MAT.stone, [-7, 3, -1], [7, 7, 1]),
    box(MAT.darkStone, [-7, 8, -1], [7, 8, 1]),
  ]);

export const buildGate = (): VoxelGrid =>
  voxels(0.15, [
    box(MAT.paleWood, [-3, 2, 0], [3, 2, 0]),
    box(MAT.paleWood, [-3, 5, 0], [3, 5, 0]),
    row(4, (i) => box(MAT.wood, [-3 + i * 2, 1, 0], [-3 + i * 2, 6, 0])),
    pair(MAT.darkWood, [4, 0, 0], [4, 8, 0]),
  ]);

const CROP_VOXEL_M = 2 / 11;

/** Ripe grain in drilled rows; ears stand at uneven heights so a field does not read as a slab. */
export const buildGrain = (): VoxelGrid =>
  voxels(CROP_VOXEL_M, [
    box(MAT.soil, [-5, 0, -5], [5, 0, 5]),
    row(5, (r) => [
      box(MAT.paleLeaf, [-4 + r * 2, 1, -5], [-4 + r * 2, 1, 5]),
      ...row(4, (i) =>
        box(
          MAT.grain,
          [-4 + r * 2, 2, -5 + i * 3],
          [-4 + r * 2, 3 + ((i + r) % 2), Math.min(5, -3 + i * 3)],
        ),
      ),
    ]),
  ]);

/** Cabbages and flowering beans in alternating furrows. */
export const buildGreens = (): VoxelGrid =>
  voxels(CROP_VOXEL_M, [
    box(MAT.soil, [-5, 0, -5], [5, 0, 5]),
    row(3, (r) =>
      row(3, (i) => [
        box(MAT.leaf, [-5 + r * 4, 1, -5 + i * 4], [-3 + r * 4, 1, -3 + i * 4]),
        box(
          (r + i) % 3 === 0 ? MAT.bloom : MAT.paleLeaf,
          [-4 + r * 4, 2, -4 + i * 4],
          [-4 + r * 4, 2 + ((r + i) % 2), -4 + i * 4],
        ),
      ]),
    ),
  ]);
