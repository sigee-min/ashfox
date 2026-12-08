import { srgb, type SrgbRgb } from '../../../../textures/colorSpace';
import type { PropSurfaceRole } from './worldAtlasPbr';
import { setCell, type PropCell, type VoxelGrid } from './worldPropGrid';

type Cell3 = readonly [x: number, y: number, z: number];

export interface PropMaterial {
  readonly role: PropSurfaceRole;
  readonly tint: SrgbRgb;
}

/** One solid run of voxels between two inclusive corner cells. */
export interface PropBox {
  readonly from: Cell3;
  readonly to: Cell3;
  readonly mat: PropMaterial;
}

const mat = (role: PropSurfaceRole, r: number, g: number, b: number): PropMaterial => ({
  role,
  tint: srgb(r, g, b),
});

export const MAT = {
  stone: mat('prop_stone_cut', 0.54, 0.53, 0.51),
  darkStone: mat('prop_stone_cut', 0.42, 0.41, 0.4),
  coal: mat('prop_stone_cut', 0.15, 0.15, 0.17),
  bone: mat('prop_stone_cut', 0.86, 0.82, 0.7),
  concrete: mat('prop_stone_cut', 0.7, 0.72, 0.75),
  wood: mat('prop_wood_plank', 0.52, 0.36, 0.22),
  paleWood: mat('prop_wood_plank', 0.68, 0.52, 0.34),
  darkWood: mat('prop_wood_plank', 0.36, 0.24, 0.15),
  goblin: mat('prop_wood_plank', 0.38, 0.52, 0.24),
  log: mat('prop_bark', 0.5, 0.37, 0.25),
  thatch: mat('prop_thatch', 0.7, 0.56, 0.34),
  straw: mat('prop_thatch', 0.84, 0.69, 0.36),
  grain: mat('prop_thatch', 0.87, 0.71, 0.31),
  iron: mat('prop_metal', 0.32, 0.33, 0.36),
  rust: mat('prop_metal', 0.5, 0.33, 0.24),
  bronze: mat('prop_metal', 0.72, 0.5, 0.24),
  steel: mat('prop_metal', 0.48, 0.52, 0.57),
  water: mat('prop_water', 0.3, 0.62, 0.78),
  glow: mat('prop_glass_glow', 0.98, 0.8, 0.36),
  ember: mat('prop_glass_glow', 0.96, 0.54, 0.18),
  fel: mat('prop_glass_glow', 0.5, 0.95, 0.35),
  led: mat('prop_glass_glow', 0.92, 0.96, 1),
  leaf: mat('prop_leaf_broad', 0.28, 0.55, 0.23),
  paleLeaf: mat('prop_leaf_broad', 0.5, 0.7, 0.34),
  bloom: mat('prop_leaf_broad', 0.88, 0.36, 0.24),
  soil: mat('prop_soil', 0.32, 0.23, 0.16),
  crimson: mat('prop_cloth', 0.74, 0.2, 0.2),
  linen: mat('prop_cloth', 0.94, 0.88, 0.74),
  gold: mat('prop_cloth', 0.86, 0.66, 0.26),
} as const satisfies Readonly<Record<string, PropMaterial>>;

export const box = (material: PropMaterial, from: Cell3, to: Cell3 = from): PropBox => ({
  from,
  to,
  mat: material,
});

/** The same box at both `x` and `-x`. */
export const pair = (material: PropMaterial, from: Cell3, to: Cell3 = from): readonly PropBox[] => [
  box(material, from, to),
  box(material, [-to[0], from[1], from[2]], [-from[0], to[1], to[2]]),
];

/** `count` items produced from their index, flattened into one part list. */
export const row = (
  count: number,
  make: (i: number) => PropBox | readonly PropBox[],
): readonly PropBox[] => Array.from({ length: count }, (_, i) => make(i)).flat();

/** Fills a voxel grid; a later box replaces the cells of an earlier one. */
export const voxels = (
  size: number,
  parts: readonly (PropBox | readonly PropBox[])[],
): VoxelGrid => {
  const cells = new Map<number, PropCell>();
  for (const { from, to, mat: m } of parts.flat()) {
    for (let y = from[1]; y <= to[1]; y += 1) {
      for (let x = from[0]; x <= to[0]; x += 1) {
        for (let z = from[2]; z <= to[2]; z += 1) setCell(cells, x, y, z, m.role, m.tint);
      }
    }
  }
  return { size, cells };
};
