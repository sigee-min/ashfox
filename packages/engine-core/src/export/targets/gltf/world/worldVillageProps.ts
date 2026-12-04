import { srgb, type SrgbRgb } from '../../../../textures/colorSpace';

interface VillageVoxelGrid {
  readonly size: number;
  readonly cells: Map<string, SrgbRgb>;
}

const k = (x: number, y: number, z: number) => `${x},${y},${z}`;
const fillBox = (
  g: VillageVoxelGrid,
  x0: number,
  y0: number,
  z0: number,
  x1: number,
  y1: number,
  z1: number,
  col: SrgbRgb,
): void => {
  for (let y = y0; y <= y1; y += 1) {
    for (let x = x0; x <= x1; x += 1) {
      for (let z = z0; z <= z1; z += 1) g.cells.set(k(x, y, z), col);
    }
  }
};

const STONE = srgb(0.48, 0.47, 0.45);
const DARK_STONE = srgb(0.36, 0.35, 0.34);
const WOOD = srgb(0.44, 0.3, 0.18);
const DARK_WOOD = srgb(0.3, 0.2, 0.12);
const ROOF_TILE = srgb(0.62, 0.28, 0.2);
const WATER_BLUE = srgb(0.24, 0.56, 0.72);
const GLOW = srgb(0.98, 0.78, 0.32);
const IRON = srgb(0.22, 0.22, 0.25);
const LEAF = srgb(0.24, 0.5, 0.2);
const SOIL = srgb(0.26, 0.19, 0.13);
const CLOTH_A = srgb(0.76, 0.24, 0.2);
const CLOTH_B = srgb(0.92, 0.86, 0.72);

const buildWellGrid = (): VillageVoxelGrid => {
  const g: VillageVoxelGrid = { size: 0.32, cells: new Map() };
  fillBox(g, -2, 0, -2, 2, 2, 2, STONE);
  fillBox(g, -1, 1, -1, 1, 2, 1, WATER_BLUE);
  for (let y = 3; y <= 7; y += 1) {
    g.cells.set(k(-2, y, 0), WOOD);
    g.cells.set(k(2, y, 0), WOOD);
  }
  fillBox(g, -3, 8, -2, 3, 8, 2, ROOF_TILE);
  fillBox(g, -2, 9, -1, 2, 9, 1, ROOF_TILE);
  return g;
};

const buildFountainGrid = (): VillageVoxelGrid => {
  const g: VillageVoxelGrid = { size: 0.35, cells: new Map() };
  fillBox(g, -3, 0, -3, 3, 1, 3, STONE);
  fillBox(g, -2, 1, -2, 2, 1, 2, WATER_BLUE);
  fillBox(g, 0, 1, 0, 0, 5, 0, DARK_STONE);
  fillBox(g, -1, 4, -1, 1, 4, 1, STONE);
  g.cells.set(k(0, 6, 0), WATER_BLUE);
  return g;
};

const buildHearthGrid = (): VillageVoxelGrid => {
  const g: VillageVoxelGrid = { size: 0.35, cells: new Map() };
  fillBox(g, -2, 0, -2, 2, 1, 2, DARK_STONE);
  fillBox(g, -1, 1, -1, 1, 1, 1, GLOW);
  g.cells.set(k(0, 2, 0), srgb(0.95, 0.5, 0.16));
  return g;
};

const buildMarketStallGrid = (): VillageVoxelGrid => {
  const g: VillageVoxelGrid = { size: 0.35, cells: new Map() };
  fillBox(g, -2, 0, -1, 2, 1, 1, WOOD);
  for (let y = 2; y <= 5; y += 1) {
    g.cells.set(k(-2, y, -1), DARK_WOOD);
    g.cells.set(k(2, y, -1), DARK_WOOD);
    g.cells.set(k(-2, y, 1), DARK_WOOD);
    g.cells.set(k(2, y, 1), DARK_WOOD);
  }
  for (let x = -2; x <= 2; x += 1) {
    fillBox(g, x, 6, -1, x, 6, 1, Math.abs(x) % 2 === 0 ? CLOTH_A : CLOTH_B);
  }
  return g;
};

const buildLanternGrid = (): VillageVoxelGrid => {
  const g: VillageVoxelGrid = { size: 0.25, cells: new Map() };
  fillBox(g, 0, 0, 0, 0, 8, 0, DARK_WOOD);
  g.cells.set(k(1, 8, 0), IRON);
  g.cells.set(k(1, 7, 0), GLOW);
  return g;
};

const buildBenchGrid = (): VillageVoxelGrid => {
  const g: VillageVoxelGrid = { size: 0.28, cells: new Map() };
  fillBox(g, -2, 1, -1, 2, 1, 0, WOOD);
  g.cells.set(k(-2, 0, 0), DARK_WOOD);
  g.cells.set(k(2, 0, 0), DARK_WOOD);
  fillBox(g, -2, 2, -1, 2, 3, -1, WOOD);
  return g;
};

const buildCratesGrid = (): VillageVoxelGrid => {
  const g: VillageVoxelGrid = { size: 0.3, cells: new Map() };
  fillBox(g, -1, 0, -1, 0, 1, 0, WOOD);
  fillBox(g, 1, 0, 0, 2, 2, 1, DARK_WOOD);
  g.cells.set(k(0, 2, 0), CLOTH_B);
  return g;
};

const buildCartGrid = (): VillageVoxelGrid => {
  const g: VillageVoxelGrid = { size: 0.32, cells: new Map() };
  fillBox(g, -2, 1, -1, 2, 2, 1, WOOD);
  for (const wx of [-1, 1]) {
    for (const wz of [-2, 2]) g.cells.set(k(wx, 0, wz), DARK_WOOD);
  }
  g.cells.set(k(3, 1, -1), DARK_WOOD);
  g.cells.set(k(3, 1, 1), DARK_WOOD);
  return g;
};

const buildGardenGrid = (): VillageVoxelGrid => {
  const g: VillageVoxelGrid = { size: 0.35, cells: new Map() };
  fillBox(g, -2, 0, -1, 2, 0, 1, WOOD);
  fillBox(g, -1, 0, 0, 1, 0, 0, SOIL);
  g.cells.set(k(-1, 1, 0), LEAF);
  g.cells.set(k(0, 1, 0), srgb(0.86, 0.34, 0.24));
  g.cells.set(k(1, 1, 0), LEAF);
  return g;
};

const buildFenceGrid = (): VillageVoxelGrid => {
  const g: VillageVoxelGrid = { size: 0.3, cells: new Map() };
  fillBox(g, -2, 0, 0, -2, 2, 0, DARK_WOOD);
  fillBox(g, 2, 0, 0, 2, 2, 0, DARK_WOOD);
  fillBox(g, -2, 1, 0, 2, 1, 0, WOOD);
  fillBox(g, -2, 2, 0, 2, 2, 0, WOOD);
  return g;
};

const buildSignpostGrid = (): VillageVoxelGrid => {
  const g: VillageVoxelGrid = { size: 0.28, cells: new Map() };
  fillBox(g, 0, 0, 0, 0, 7, 0, DARK_WOOD);
  fillBox(g, -1, 6, 0, 2, 6, 0, CLOTH_B);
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
};

/** Returns a voxel proxy grid for village dressing assets, or null for non-village props. */
export const buildVillagePropGrid = (asset: string): VillageVoxelGrid | null => {
  const builder = VILLAGE_PROP_BUILDERS[asset];
  return builder ? builder() : null;
};
