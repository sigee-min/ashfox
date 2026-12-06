import { srgb, type SrgbRgb } from '../../../../textures/colorSpace';
import type { PropSurfaceRole } from './worldAtlasPbr';
import { voxelKey } from './worldPropTrees';

interface VillagePropCell {
  readonly role: PropSurfaceRole;
  readonly tint: SrgbRgb;
}

interface VillageVoxelGrid {
  readonly size: number;
  readonly cells: Map<number, VillagePropCell>;
}

const put = (
  g: VillageVoxelGrid,
  x: number,
  y: number,
  z: number,
  role: PropSurfaceRole,
  tint: SrgbRgb,
): void => {
  g.cells.set(voxelKey(x, y, z), { role, tint });
};

const fillBox = (
  g: VillageVoxelGrid,
  x0: number,
  y0: number,
  z0: number,
  x1: number,
  y1: number,
  z1: number,
  role: PropSurfaceRole,
  tint: SrgbRgb,
): void => {
  for (let y = y0; y <= y1; y += 1) {
    for (let x = x0; x <= x1; x += 1) {
      for (let z = z0; z <= z1; z += 1) put(g, x, y, z, role, tint);
    }
  }
};

const STONE = srgb(0.54, 0.53, 0.51);
const DARK_STONE = srgb(0.42, 0.41, 0.4);
const WOOD = srgb(0.52, 0.36, 0.22);
const DARK_WOOD = srgb(0.36, 0.24, 0.15);
const THATCH = srgb(0.7, 0.56, 0.34);
const WATER_BLUE = srgb(0.3, 0.62, 0.78);
const GLOW = srgb(0.98, 0.8, 0.36);
const IRON = srgb(0.32, 0.33, 0.36);
const LEAF = srgb(0.28, 0.55, 0.23);
const SOIL = srgb(0.32, 0.23, 0.16);
const CLOTH_A = srgb(0.82, 0.28, 0.22);
const CLOTH_B = srgb(0.94, 0.88, 0.74);

const buildWellGrid = (): VillageVoxelGrid => {
  const g: VillageVoxelGrid = { size: 0.32, cells: new Map() };
  fillBox(g, -2, 0, -2, 2, 2, 2, 'prop_stone_cut', STONE);
  fillBox(g, -1, 1, -1, 1, 2, 1, 'prop_water', WATER_BLUE);
  for (let y = 3; y <= 7; y += 1) {
    put(g, -2, y, 0, 'prop_wood_plank', WOOD);
    put(g, 2, y, 0, 'prop_wood_plank', WOOD);
  }
  fillBox(g, -1, 6, 0, 1, 6, 0, 'prop_metal', IRON);
  fillBox(g, -3, 8, -2, 3, 8, 2, 'prop_thatch', THATCH);
  fillBox(g, -2, 9, -1, 2, 9, 1, 'prop_thatch', THATCH);
  return g;
};

const buildFountainGrid = (): VillageVoxelGrid => {
  const g: VillageVoxelGrid = { size: 0.35, cells: new Map() };
  fillBox(g, -3, 0, -3, 3, 1, 3, 'prop_stone_cut', STONE);
  fillBox(g, -2, 1, -2, 2, 1, 2, 'prop_water', WATER_BLUE);
  fillBox(g, 0, 1, 0, 0, 5, 0, 'prop_stone_cut', DARK_STONE);
  fillBox(g, -1, 4, -1, 1, 4, 1, 'prop_stone_cut', STONE);
  put(g, 0, 6, 0, 'prop_water', WATER_BLUE);
  return g;
};

const buildHearthGrid = (): VillageVoxelGrid => {
  const g: VillageVoxelGrid = { size: 0.35, cells: new Map() };
  fillBox(g, -2, 0, -2, 2, 1, 2, 'prop_stone_cut', DARK_STONE);
  fillBox(g, -1, 1, -1, 1, 1, 1, 'prop_glass_glow', GLOW);
  put(g, 0, 2, 0, 'prop_glass_glow', srgb(0.96, 0.54, 0.18));
  return g;
};

const buildMarketStallGrid = (): VillageVoxelGrid => {
  const g: VillageVoxelGrid = { size: 0.35, cells: new Map() };
  fillBox(g, -2, 0, -1, 2, 1, 1, 'prop_wood_plank', WOOD);
  for (let y = 2; y <= 5; y += 1) {
    put(g, -2, y, -1, 'prop_wood_plank', DARK_WOOD);
    put(g, 2, y, -1, 'prop_wood_plank', DARK_WOOD);
    put(g, -2, y, 1, 'prop_wood_plank', DARK_WOOD);
    put(g, 2, y, 1, 'prop_wood_plank', DARK_WOOD);
  }
  for (let x = -2; x <= 2; x += 1) {
    fillBox(g, x, 6, -1, x, 6, 1, 'prop_cloth', Math.abs(x) % 2 === 0 ? CLOTH_A : CLOTH_B);
  }
  return g;
};

const buildLanternGrid = (): VillageVoxelGrid => {
  const g: VillageVoxelGrid = { size: 0.25, cells: new Map() };
  fillBox(g, 0, 0, 0, 0, 8, 0, 'prop_wood_plank', DARK_WOOD);
  put(g, 1, 8, 0, 'prop_metal', IRON);
  put(g, 1, 7, 0, 'prop_glass_glow', GLOW);
  put(g, 1, 6, 0, 'prop_metal', IRON);
  return g;
};

const buildBenchGrid = (): VillageVoxelGrid => {
  const g: VillageVoxelGrid = { size: 0.28, cells: new Map() };
  fillBox(g, -2, 1, -1, 2, 1, 0, 'prop_wood_plank', WOOD);
  put(g, -2, 0, 0, 'prop_metal', IRON);
  put(g, 2, 0, 0, 'prop_metal', IRON);
  fillBox(g, -2, 2, -1, 2, 3, -1, 'prop_wood_plank', WOOD);
  return g;
};

const buildCratesGrid = (): VillageVoxelGrid => {
  const g: VillageVoxelGrid = { size: 0.3, cells: new Map() };
  fillBox(g, -1, 0, -1, 0, 1, 0, 'prop_wood_plank', WOOD);
  fillBox(g, 1, 0, 0, 2, 2, 1, 'prop_wood_plank', DARK_WOOD);
  put(g, 0, 2, 0, 'prop_cloth', CLOTH_B);
  put(g, 2, 2, 1, 'prop_metal', IRON);
  return g;
};

const buildCartGrid = (): VillageVoxelGrid => {
  const g: VillageVoxelGrid = { size: 0.32, cells: new Map() };
  fillBox(g, -2, 1, -1, 2, 2, 1, 'prop_wood_plank', WOOD);
  for (const wx of [-1, 1]) {
    for (const wz of [-2, 2]) put(g, wx, 0, wz, 'prop_metal', IRON);
  }
  put(g, 3, 1, -1, 'prop_wood_plank', DARK_WOOD);
  put(g, 3, 1, 1, 'prop_wood_plank', DARK_WOOD);
  put(g, 0, 3, 0, 'prop_thatch', THATCH);
  return g;
};

const buildGardenGrid = (): VillageVoxelGrid => {
  const g: VillageVoxelGrid = { size: 0.35, cells: new Map() };
  fillBox(g, -2, 0, -1, 2, 0, 1, 'prop_wood_plank', WOOD);
  fillBox(g, -1, 0, 0, 1, 0, 0, 'prop_soil', SOIL);
  put(g, -1, 1, 0, 'prop_leaf_broad', LEAF);
  put(g, 0, 1, 0, 'prop_leaf_broad', srgb(0.88, 0.36, 0.24));
  put(g, 1, 1, 0, 'prop_leaf_broad', LEAF);
  return g;
};

const buildFenceGrid = (): VillageVoxelGrid => {
  const g: VillageVoxelGrid = { size: 0.3, cells: new Map() };
  fillBox(g, -2, 0, 0, -2, 2, 0, 'prop_wood_plank', DARK_WOOD);
  fillBox(g, 2, 0, 0, 2, 2, 0, 'prop_wood_plank', DARK_WOOD);
  fillBox(g, -2, 1, 0, 2, 1, 0, 'prop_wood_plank', WOOD);
  fillBox(g, -2, 2, 0, 2, 2, 0, 'prop_wood_plank', WOOD);
  return g;
};

const buildSignpostGrid = (): VillageVoxelGrid => {
  const g: VillageVoxelGrid = { size: 0.28, cells: new Map() };
  fillBox(g, 0, 0, 0, 0, 7, 0, 'prop_wood_plank', DARK_WOOD);
  fillBox(g, -1, 6, 0, 2, 6, 0, 'prop_cloth', CLOTH_B);
  put(g, 0, 7, 0, 'prop_metal', IRON);
  return g;
};

const STEEL = srgb(0.48, 0.52, 0.57);
const CONCRETE = srgb(0.7, 0.72, 0.75);
const LED_COOL = srgb(0.92, 0.96, 1.0);

const buildModernStreetlightGrid = (): VillageVoxelGrid => {
  const g: VillageVoxelGrid = { size: 0.25, cells: new Map() };
  fillBox(g, 0, 0, 0, 0, 10, 0, 'prop_metal', STEEL);
  fillBox(g, 0, 10, 0, 2, 10, 0, 'prop_metal', STEEL);
  fillBox(g, 1, 9, 0, 2, 9, 0, 'prop_glass_glow', LED_COOL);
  return g;
};

const buildModernBenchGrid = (): VillageVoxelGrid => {
  const g: VillageVoxelGrid = { size: 0.28, cells: new Map() };
  fillBox(g, -2, 1, -1, 2, 1, 0, 'prop_stone_cut', CONCRETE);
  put(g, -2, 0, 0, 'prop_metal', STEEL);
  put(g, 2, 0, 0, 'prop_metal', STEEL);
  fillBox(g, -2, 2, -1, 2, 2, -1, 'prop_metal', STEEL);
  return g;
};

const buildModernPlanterGrid = (): VillageVoxelGrid => {
  const g: VillageVoxelGrid = { size: 0.34, cells: new Map() };
  fillBox(g, -1, 0, -1, 1, 1, 1, 'prop_stone_cut', CONCRETE);
  fillBox(g, -1, 2, -1, 1, 2, 1, 'prop_leaf_broad', LEAF);
  put(g, 0, 3, 0, 'prop_leaf_broad', LEAF);
  return g;
};

const buildModernBollardGrid = (): VillageVoxelGrid => {
  const g: VillageVoxelGrid = { size: 0.24, cells: new Map() };
  fillBox(g, 0, 0, 0, 0, 3, 0, 'prop_metal', STEEL);
  put(g, 0, 4, 0, 'prop_glass_glow', LED_COOL);
  return g;
};

const VILLAGE_PROP_BUILDERS: Readonly<Record<string, () => VillageVoxelGrid>> = {
  village_well: buildWellGrid,
  village_fountain: buildFountainGrid,
  village_hearth: buildHearthGrid,
  market_stall: buildMarketStallGrid,
  village_lantern: buildLanternGrid,
  village_bench: buildBenchGrid,
  village_crates: buildCratesGrid,
  village_cart: buildCartGrid,
  village_garden: buildGardenGrid,
  village_fence: buildFenceGrid,
  village_signpost: buildSignpostGrid,
  modern_streetlight: buildModernStreetlightGrid,
  modern_bench: buildModernBenchGrid,
  modern_planter: buildModernPlanterGrid,
  modern_bollard: buildModernBollardGrid,
};

/** Returns a voxel proxy grid for village dressing assets, or null for non-village props. */
export const buildVillagePropGrid = (asset: string): VillageVoxelGrid | null => {
  const builder = VILLAGE_PROP_BUILDERS[asset];
  return builder ? builder() : null;
};
