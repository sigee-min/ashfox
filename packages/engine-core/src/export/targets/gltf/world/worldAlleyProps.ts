import { srgb } from '../../../../textures/colorSpace';
import type { VoxelGrid } from './worldPropGrid';
import { MAT, box, row, voxels, type PropBox, type PropMaterial } from './worldPropKit';

const cloth = (r: number, g: number, b: number): PropMaterial => ({
  role: MAT.linen.role,
  tint: srgb(r, g, b),
});
const leafy = (r: number, g: number, b: number): PropMaterial => ({
  role: MAT.leaf.role,
  tint: srgb(r, g, b),
});

const BURLAP = cloth(0.68, 0.55, 0.36);
const WOAD = cloth(0.22, 0.36, 0.6);
const SAGE = cloth(0.38, 0.52, 0.32);
const MOSS = leafy(0.32, 0.44, 0.18);
const IVY = leafy(0.2, 0.4, 0.18);
const ROSE = leafy(0.86, 0.36, 0.46);
const LAVENDER = leafy(0.56, 0.42, 0.74);
const BUTTER = leafy(0.95, 0.8, 0.3);

const keg = (x: number, y: number): readonly PropBox[] => [
  box(MAT.wood, [x - 2, y, -2], [x + 2, y + 5, 2]),
  box(MAT.iron, [x - 2, y + 1, -2], [x + 2, y + 1, 2]),
  box(MAT.iron, [x - 2, y + 4, -2], [x + 2, y + 4, 2]),
];

/** Two banded barrels with a third stood on top. */
export const buildBarrelStack = (): VoxelGrid =>
  voxels(0.12, [keg(-3, 0), keg(2, 0), keg(-1, 6), box(MAT.darkWood, [-2, 11, -1], [0, 11, 1])]);

/** Grain sacks slumped against each other, one open. */
export const buildGrainSacks = (): VoxelGrid =>
  voxels(0.12, [
    box(BURLAP, [-5, 0, -2], [-1, 3, 2]),
    box(BURLAP, [0, 0, -2], [4, 4, 1]),
    box(MAT.straw, [1, 5, -1], [3, 5, 0]),
    box(BURLAP, [-5, 4, -2], [-2, 6, 0]),
  ]);

/** Split logs stacked to lean on the wall, stepping down toward the street. */
export const buildSplitFirewood = (): VoxelGrid =>
  voxels(0.12, [
    box(MAT.log, [-5, 0, -2], [5, 8, -1]),
    box(MAT.paleWood, [-5, 0, 0], [5, 5, 0]),
    box(MAT.log, [-4, 0, 1], [4, 2, 1]),
  ]);

const blooms = (count: number, y: number, z: number): readonly PropBox[] =>
  row(count, (i) => {
    const x = Math.round((i - (count - 1) / 2) * 3.4);
    return box([ROSE, BUTTER, LAVENDER][i % 3]!, [x, y + (i % 2), z], [x + 1, y + (i % 2), z + 1]);
  });

/** Low box of dressed stone, planted full. */
export const buildStonePlanter = (): VoxelGrid =>
  voxels(0.12, [
    box(MAT.stone, [-5, 0, -2], [5, 3, 2]),
    box(MAT.leaf, [-4, 4, -1], [4, 4, 1]),
    box(MAT.paleLeaf, [-3, 5, -1], [2, 5, 0]),
    blooms(3, 5, 0),
  ]);

/** Timber trough of cut flowers, shallow enough for a sill. */
export const buildFlowerTrough = (): VoxelGrid =>
  voxels(0.1, [
    box(MAT.darkWood, [-6, 0, -1], [6, 3, 1]),
    box(MAT.leaf, [-5, 4, -1], [5, 4, 0]),
    blooms(3, 4, 0),
  ]);

/** Ivy climbing out of the paving, thinning toward the top. */
export const buildWallIvy = (): VoxelGrid =>
  voxels(0.1, [
    box(IVY, [-6, 0, -1], [5, 4, -1]),
    box(IVY, [-5, 5, -1], [2, 9, -1]),
    box(IVY, [-3, 10, -1], [0, 14, -1]),
    box(IVY, [3, 5, -1], [4, 7, -1]),
    box(MAT.leaf, [-4, 0, 0], [3, 2, 0]),
    box(MAT.leaf, [-2, 6, 0], [0, 7, 0]),
  ]);

/** Cushion moss over the seam between wall and ground, with a fallen stone in it. */
export const buildWallMoss = (): VoxelGrid =>
  voxels(0.08, [
    box(MOSS, [-5, 0, -2], [4, 0, 1]),
    box(MOSS, [-3, 1, -2], [1, 1, -1]),
    box(MAT.darkStone, [3, 0, 0], [5, 1, 1]),
  ]);

/** Weeds that found a crack: a few uneven blades and one flower. */
export const buildWallWeeds = (): VoxelGrid =>
  voxels(0.08, [
    box(MOSS, [-4, 0, -2], [3, 0, 0]),
    box(MAT.leaf, [-4, 1, -2], [-3, 4, -2]),
    box(MAT.paleLeaf, [-1, 1, -1], [-1, 3, -1]),
    box(MAT.leaf, [1, 1, -2], [2, 5, -2]),
    box(BUTTER, [-1, 4, -1]),
  ]);

/** One metre of raised kerb. */
export const buildKerbStone = (): VoxelGrid =>
  voxels(0.075, [
    box(MAT.stone, [-6, 0, -2], [5, 1, 1]),
    box(MAT.darkStone, [6, 0, -2], [6, 1, 1]),
  ]);

/** Wrought-iron bracket let into the wall at `-Z`, a caged lantern hung clear of heads below it. */
export const buildEaveLantern = (): VoxelGrid =>
  voxels(0.1, [
    box(MAT.iron, [0, 33, -4], [0, 33, 2]),
    box(MAT.iron, [0, 31, -4], [0, 32, -4]),
    box(MAT.iron, [-1, 31, 0], [1, 32, 2]),
    box(MAT.glow, [-1, 28, 0], [1, 30, 2]),
    box(MAT.iron, [-1, 27, 0], [1, 27, 2]),
  ]);

const ROPE = cloth(0.62, 0.5, 0.34);
const LINE_VOXEL_M = 0.1;
const ROPE_Y = 45;

/** Rope tied level at both ends and sagging in steps; `sagAt` is the drop in voxels at a cell. */
const sagAt = (x: number, half: number): number => Math.round(2 * (1 - (x / half) ** 2));

const rope = (half: number): readonly PropBox[] => {
  const parts: PropBox[] = [];
  let from = -half;
  for (let x = -half + 1; x <= half; x += 1) {
    if (x < half && sagAt(x, half) === sagAt(from, half)) continue;
    const y = ROPE_Y - sagAt(from, half);
    parts.push(box(ROPE, [from, y, 0], [x - 1, y, 0]));
    from = x;
  }
  return parts;
};

const PENNANTS = [MAT.crimson, MAT.gold, WOAD, MAT.linen, SAGE] as const;

/** Swallow-pointed pennants on a festival rope `half * 2` voxels long. */
const bunting = (half: number, count: number): VoxelGrid => {
  const pitch = (half * 2) / count;
  return voxels(LINE_VOXEL_M, [
    rope(half),
    row(count, (i) => {
      const x = Math.round(-half + pitch * (i + 0.5));
      const y = ROPE_Y - 1 - sagAt(x, half);
      const dyed = PENNANTS[i % PENNANTS.length]!;
      return [box(dyed, [x - 1, y - 1, 0], [x + 1, y, 0]), box(dyed, [x, y - 3, 0], [x, y - 2, 0])];
    }),
  ]);
};

export const buildShortBunting = (): VoxelGrid => bunting(25, 7);
export const buildLongBunting = (): VoxelGrid => bunting(45, 11);

/** Washing strung across an alley, upstairs window to upstairs window. */
export const buildLaundrySpan = (): VoxelGrid =>
  voxels(LINE_VOXEL_M, [
    rope(27),
    box(MAT.linen, [-21, 37, 0], [-14, 43, 0]),
    box(WOAD, [-11, 38, 0], [-7, 42, 0]),
    box(MAT.linen, [-4, 37, 0], [0, 42, 0]),
    box(SAGE, [3, 38, 0], [8, 42, 0]),
    box(MAT.crimson, [11, 39, 0], [13, 42, 0]),
    box(MAT.linen, [16, 37, 0], [22, 43, 0]),
  ]);
