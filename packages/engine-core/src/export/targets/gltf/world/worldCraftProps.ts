import { srgb, type SrgbRgb } from '../../../../textures/colorSpace';
import type { VoxelGrid } from './worldPropGrid';
import { MAT, box, pair, row, voxels, type PropBox, type PropMaterial } from './worldPropKit';

const tinted = (base: PropMaterial, tint: SrgbRgb): PropMaterial => ({ role: base.role, tint });

const WOAD = tinted(MAT.linen, srgb(0.24, 0.38, 0.58));
const MOSS_CLOTH = tinted(MAT.linen, srgb(0.36, 0.5, 0.3));
const MADDER = tinted(MAT.linen, srgb(0.7, 0.34, 0.24));
const CRUST = tinted(MAT.straw, srgb(0.74, 0.48, 0.22));
const CHEESE = tinted(MAT.gold, srgb(0.95, 0.78, 0.34));
const CLAY = tinted(MAT.stone, srgb(0.68, 0.38, 0.26));
const HEATHER = tinted(MAT.leaf, srgb(0.58, 0.42, 0.72));

/** Striped awning over a counter, front on +Z; a stall's goods stand at `y = 7` and above. */
const stallFrame = (
  stripe: PropMaterial,
  ground: PropMaterial,
  run: number,
): readonly PropBox[] => [
  box(MAT.wood, [-6, 0, 0], [6, 5, 3]),
  box(MAT.paleWood, [-6, 6, 0], [6, 6, 3]),
  ...pair(MAT.darkWood, [6, 0, -4], [6, 14, -4]),
  ...pair(MAT.darkWood, [6, 7, 3], [6, 12, 3]),
  ...row(Math.ceil(13 / run), (i) => {
    const cloth = i % 2 === 0 ? stripe : ground;
    const [a, b] = [i * run - 6, Math.min(6, i * run + run - 7)];
    return [
      box(cloth, [a, 15, -4], [b, 15, -2]),
      box(cloth, [a, 14, -1], [b, 14, 1]),
      box(cloth, [a, 13, 2], [b, 13, 4]),
      ...(i % 2 === 0 ? [box(cloth, [a, 12, 4], [b, 12, 4])] : []),
    ];
  }),
];

/** Greengrocer: tilted crates of produce on the counter, a barrel and a sack below. */
export const buildMarketStall = (): VoxelGrid =>
  voxels(0.15, [
    stallFrame(MAT.crimson, MAT.linen, 2),
    row(3, (i) => [
      box(MAT.darkWood, [-6 + i * 4, 7, 0], [-3 + i * 4, 7, 3]),
      box([MAT.bloom, MAT.leaf, MAT.straw][i]!, [-5 + i * 4, 8, 1], [-4 + i * 4, 8, 2]),
    ]),
    box(MAT.darkWood, [-5, 0, -3], [-3, 4, -1]),
    box(MAT.leaf, [-4, 5, -2]),
    box(MAT.linen, [2, 0, -3], [4, 2, -1]),
  ]);

/** Draper: bolts of dyed cloth stacked in layers, one length draped over the counter. */
export const buildClothStall = (): VoxelGrid =>
  voxels(0.15, [
    stallFrame(WOAD, MAT.linen, 3),
    box(WOAD, [-5, 7, 0], [-2, 7, 2]),
    box(MADDER, [-5, 8, 0], [-2, 8, 1]),
    box(MAT.gold, [0, 7, 0], [2, 8, 1]),
    box(MOSS_CLOTH, [4, 3, 4], [5, 6, 4]),
    box(MOSS_CLOTH, [4, 7, 0], [5, 7, 4]),
    row(3, (i) => box([MADDER, MOSS_CLOTH, WOAD][i]!, [-4 + i * 3, 0, -3], [-3 + i * 3, 5, -2])),
  ]);

/** Baker and cheesemonger: loaves in a basket, whole wheels, a small keg. */
export const buildBakeryStall = (): VoxelGrid =>
  voxels(0.15, [
    stallFrame(MAT.gold, MADDER, 4),
    box(MAT.thatch, [-6, 7, 0], [-2, 7, 3]),
    box(CRUST, [-5, 8, 1], [-3, 8, 2]),
    box(CHEESE, [0, 7, 1], [2, 8, 3]),
    box(CHEESE, [1, 9, 1], [2, 9, 2]),
    box(CRUST, [4, 7, 0], [4, 7, 3]),
    box(CRUST, [6, 7, 0], [6, 7, 2]),
    box(MAT.wood, [-5, 0, -3], [-2, 3, -1]),
    box(MAT.iron, [-5, 2, -3], [-2, 2, -1]),
  ]);

/** Roofed board with pinned sheets on both sides. */
export const buildNoticeBoard = (): VoxelGrid =>
  voxels(0.12, [
    pair(MAT.darkWood, [6, 0, 0], [6, 15, 0]),
    box(MAT.wood, [-5, 6, 0], [5, 13, 0]),
    box(MAT.linen, [-4, 9, 1], [-2, 12, 1]),
    box(MAT.linen, [0, 7, 1], [1, 9, 1]),
    box(MAT.gold, [2, 10, 1], [4, 12, 1]),
    box(MAT.linen, [-3, 8, -1], [0, 11, -1]),
    box(MAT.thatch, [-7, 15, -1], [7, 15, 1]),
    box(MAT.darkWood, [-7, 16, 0], [7, 16, 0]),
  ]);

const SIGN_VOXEL_M = 0.12;

/** Iron bracket let into the wall at `-Z`, with a framed board hung across the street's view. */
const hangingSign = (board: PropMaterial, emblem: readonly PropBox[]): VoxelGrid =>
  voxels(SIGN_VOXEL_M, [
    box(MAT.iron, [0, 33, -4], [0, 33, 4]),
    box(MAT.iron, [0, 30, -4], [0, 32, -4]),
    box(MAT.iron, [0, 32, -3]),
    box(MAT.iron, [0, 32, -1]),
    box(MAT.iron, [0, 32, 3]),
    box(MAT.darkWood, [0, 25, -2], [0, 31, 4]),
    box(board, [0, 26, -1], [0, 30, 3]),
    emblem,
  ]);

/** The same emblem on both faces of the board; `y`/`z` count from the board's lower corner. */
const emblem = (
  material: PropMaterial,
  y0: number,
  y1: number,
  z0: number,
  z1: number,
): readonly PropBox[] => pair(material, [1, 26 + y0, -1 + z0], [1, 26 + y1, -1 + z1]);

export const buildTavernSign = (): VoxelGrid =>
  hangingSign(MAT.crimson, [
    ...emblem(MAT.gold, 0, 2, 1, 2),
    ...emblem(MAT.linen, 3, 3, 1, 2),
    ...emblem(MAT.gold, 1, 2, 3, 3),
  ]);

export const buildForgeSign = (): VoxelGrid =>
  hangingSign(MAT.linen, [
    ...emblem(MAT.coal, 1, 1, 1, 3),
    ...emblem(MAT.coal, 2, 2, 2, 2),
    ...emblem(MAT.coal, 3, 3, 0, 3),
  ]);

export const buildTraderSign = (): VoxelGrid =>
  hangingSign(WOAD, [...emblem(MAT.gold, 1, 3, 1, 3), ...emblem(WOAD, 2, 2, 2, 2)]);

/** Three clay pots of kitchen herbs. */
export const buildHerbPots = (): VoxelGrid =>
  voxels(0.1, [
    row(3, (i) => [
      box(CLAY, [-4 + i * 3, 0, -1], [-3 + i * 3, 1 + (i % 2), 0]),
      box([MAT.leaf, HEATHER, MAT.paleLeaf][i]!, [-4 + i * 3, 2 + (i % 2), -1], [-3 + i * 3, 4, 0]),
    ]),
  ]);

/** A washing line between two props, linen and dyed wool pegged out to dry. */
export const buildLaundryLine = (): VoxelGrid =>
  voxels(0.12, [
    pair(MAT.darkWood, [12, 0, 0], [12, 16, 0]),
    pair(MAT.darkWood, [12, 15, -1], [12, 15, 1]),
    box(MAT.linen, [-11, 15, 0], [11, 15, 0]),
    box(MAT.linen, [-9, 7, 0], [-5, 14, 0]),
    box(WOAD, [-3, 9, 0], [-1, 14, 0]),
    box(MADDER, [1, 10, 0], [4, 14, 0]),
    box(MAT.linen, [6, 8, 0], [9, 14, 0]),
  ]);

/** Barrow with its handles toward `+Z`, half loaded with soil. */
export const buildWheelbarrow = (): VoxelGrid =>
  voxels(0.12, [
    box(MAT.darkWood, [0, 0, -5], [0, 2, -3]),
    box(MAT.wood, [-2, 2, -2], [2, 2, 2]),
    box(MAT.wood, [-2, 3, -3], [2, 4, -3]),
    pair(MAT.wood, [2, 3, -2], [2, 4, 2]),
    box(MAT.soil, [-1, 3, -2], [1, 3, 1]),
    pair(MAT.darkWood, [2, 2, 3], [2, 2, 5]),
    pair(MAT.darkWood, [2, 0, 2], [2, 1, 2]),
  ]);

/** Tethering rail with an iron ring on each post. */
export const buildHitchingRail = (): VoxelGrid =>
  voxels(0.12, [
    pair(MAT.darkWood, [6, 0, 0], [6, 9, 0]),
    box(MAT.log, [-7, 7, 0], [7, 7, 0]),
    pair(MAT.iron, [5, 5, 1], [5, 6, 1]),
  ]);
