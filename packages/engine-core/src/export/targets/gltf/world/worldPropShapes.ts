import { srgb, type SrgbRgb } from '../../../../textures/colorSpace';
import type { PropSurfaceRole } from './worldAtlasPbr';
import {
  DEAD_BARK,
  MARKER_WOOD,
  OAK_BARK,
  PALM_BARK,
  ROCK_MOSS,
  TREE_CROWN_BASE_M,
  addLimb,
  addRootFlare,
  buildBirchLeafGrid,
  buildBirchTree,
  buildConiferLeafGrid,
  buildDeadTree,
  buildOakLeafGrid,
  buildOakTree,
  decodeVoxelX,
  decodeVoxelY,
  decodeVoxelZ,
  downsampleRawLeafVolume,
  pruneDisconnected,
  setCell,
  shade,
  shadeLeafVolume,
  voxelKey,
  type PropCell,
  type VoxelGrid,
} from './worldPropTrees';

const isRockVoxel = (x: number, y: number, z: number, rng: () => number): boolean => {
  const oct = Math.abs(x * 0.85) + Math.abs(z * 0.95) + Math.abs(y - 1.2) * 1.15;
  const shoulder = Math.hypot((x - 1.3) / 2.2, (y - 2.3) / 1.8, (z + 0.5) / 2.0);
  const spur = Math.hypot((x + 1.7) / 1.9, (y - 0.7) / 1.2, (z - 1.2) / 1.7);
  return oct <= 3.6 - rng() * 0.45 || shoulder <= 1 - rng() * 0.25 || spur <= 1 - rng() * 0.25;
};

const paintRockVoxel = (
  cells: Map<number, PropCell>,
  x: number,
  y: number,
  z: number,
  rng: () => number,
  stone: SrgbRgb,
): void => {
  if (!isRockVoxel(x, y, z, rng)) return;
  const moss = y >= 2 && rng() < 0.32;
  const tint = moss ? shade(ROCK_MOSS, 0.94) : shade(stone, y >= 2 ? 1.0 : 0.9);
  setCell(cells, x, y, z, 'prop_moss_rock', tint);
};

const buildRock = (rng: () => number, stone: SrgbRgb): VoxelGrid => {
  const cells = new Map<number, PropCell>();
  for (let y = 0; y <= 5; y += 1) {
    for (let x = -4; x <= 4; x += 1) {
      for (let z = -4; z <= 4; z += 1) paintRockVoxel(cells, x, y, z, rng, stone);
    }
  }
  return { size: 0.34, cells };
};

const buildFallenLog = (rng: () => number): VoxelGrid => {
  const cells = new Map<number, PropCell>();
  for (let x = -3; x <= 3; x += 1) {
    for (let y = 0; y <= 1; y += 1) {
      for (let z = 0; z <= 1; z += 1) {
        if (y === 1 && z === 1 && Math.abs(x) === 3) continue;
        setCell(cells, x, y, z, 'prop_bark', shade(OAK_BARK, rng() < 0.3 ? 0.9 : 1.0));
      }
    }
  }
  pruneDisconnected(cells);
  return { size: 0.42, cells };
};

const buildMarker = (rng: () => number): VoxelGrid => {
  const cells = new Map<number, PropCell>();
  const tint = shade(MARKER_WOOD, rng() < 0.4 ? 0.94 : 1.0);
  for (let y = 0; y < 6; y += 1) setCell(cells, 0, y, 0, 'prop_wood_plank', tint);
  for (let x = -1; x <= 1; x += 1) {
    for (let z = -1; z <= 1; z += 1) setCell(cells, x, 6, z, 'prop_wood_plank', tint);
  }
  return { size: 0.3, cells };
};

/** Grounded centered conifer trunk tucked cleanly inside the 1x1x1m stepped pyramid. */
const buildConifer = (rng: () => number): VoxelGrid => {
  const cells = new Map<number, PropCell>();
  addRootFlare(cells, 'prop_bark', OAK_BARK, rng, 4);
  for (let y = 1; y <= 24; y += 1) {
    setCell(cells, 0, y, 0, 'prop_bark', shade(OAK_BARK, rng() < 0.3 ? 0.9 : 1.0));
    if (y <= 2) setCell(cells, 1, y, 0, 'prop_bark', shade(OAK_BARK, 0.9));
    if (y <= 1) setCell(cells, 0, y, 1, 'prop_bark', shade(OAK_BARK, 0.9));
  }
  pruneDisconnected(cells);
  return { size: 0.5, cells };
};

const buildPalm = (rng: () => number): VoxelGrid => {
  const cells = new Map<number, PropCell>();
  addRootFlare(cells, 'prop_bark', PALM_BARK, rng, 3);
  let lean = 0;
  for (let y = 1; y <= 16; y += 1) {
    if (y > 4 && y % 3 === 0) {
      setCell(cells, lean, y, 0, 'prop_bark', shade(PALM_BARK, y % 2 ? 0.92 : 1.0));
      lean += 1;
    }
    setCell(cells, lean, y, 0, 'prop_bark', shade(PALM_BARK, y % 2 ? 0.92 : 1.0));
    if (y <= 4) setCell(cells, 0, y, 1, 'prop_bark', shade(PALM_BARK, 0.92));
  }
  pruneDisconnected(cells);
  return { size: 0.55, cells };
};

const buildShrub = (rng: () => number): VoxelGrid => {
  const cells = new Map<number, PropCell>();
  for (let y = 0; y <= 2; y += 1) {
    setCell(cells, 0, y, 0, 'prop_bark', shade(OAK_BARK, rng() < 0.3 ? 0.9 : 1.0));
  }
  addLimb(cells, [0, 1, 0], [1, 2, 0], 'prop_bark', OAK_BARK, rng);
  pruneDisconnected(cells);
  return { size: 0.25, cells };
};

const buildHedge = (rng: () => number): VoxelGrid => {
  const cells = new Map<number, PropCell>();
  for (let x = -1; x <= 1; x += 1) {
    setCell(cells, x, 0, 0, 'prop_bark', shade(OAK_BARK, rng() < 0.3 ? 0.9 : 1.0));
  }
  setCell(cells, 0, 1, 0, 'prop_bark', shade(OAK_BARK, 0.92));
  pruneDisconnected(cells);
  return { size: 0.25, cells };
};

const fillLeafBox = (
  raw: Map<number, PropSurfaceRole>,
  role: PropSurfaceRole,
  x0: number,
  x1: number,
  y0: number,
  y1: number,
  z0: number,
  z1: number,
): void => {
  for (let y = y0; y <= y1; y += 1) {
    for (let x = x0; x <= x1; x += 1) {
      for (let z = z0; z <= z1; z += 1) raw.set(voxelKey(x, y, z), role);
    }
  }
};

/** Clean 1x1x1m radiating palm frond canopy blocks (crownBaseY >= 3.5m). */
const buildPalmLeafGrid = (_rng: () => number, voxelSize = 1.0): VoxelGrid => {
  const baseSize = 1.0;
  const raw = new Map<number, PropSurfaceRole>();
  const hx = 2;
  const hy = 8;
  fillLeafBox(raw, 'prop_leaf_frond', hx - 2, hx + 2, hy, hy, 0, 0);
  fillLeafBox(raw, 'prop_leaf_frond', hx, hx, hy, hy, -2, 2);
  raw.set(voxelKey(hx, hy + 1, 0), 'prop_leaf_frond');
  raw.set(voxelKey(hx + 3, hy - 1, 0), 'prop_leaf_frond');
  raw.set(voxelKey(hx - 3, hy - 1, 0), 'prop_leaf_frond');
  raw.set(voxelKey(hx, hy - 1, 3), 'prop_leaf_frond');
  raw.set(voxelKey(hx, hy - 1, -3), 'prop_leaf_frond');
  const gridRaw =
    voxelSize > baseSize
      ? downsampleRawLeafVolume(raw, baseSize, voxelSize, TREE_CROWN_BASE_M)
      : raw;
  return shadeLeafVolume(gridRaw, voxelSize, srgb(0.84, 0.9, 0.76), srgb(0.96, 1.0, 0.84));
};

/** Seamless 3x1x1m fused 1x1x1m hedge wall blocks (`village_hedge`). */
const buildHedgeLeafGrid = (_rng: () => number, voxelSize = 1.0): VoxelGrid => {
  const baseSize = 1.0;
  const raw = new Map<number, PropSurfaceRole>();
  for (let x = -1; x <= 1; x += 1) raw.set(voxelKey(x, 0, 0), 'prop_leaf_broad');
  const gridRaw = voxelSize > baseSize ? downsampleRawLeafVolume(raw, baseSize, voxelSize) : raw;
  return shadeLeafVolume(gridRaw, voxelSize, srgb(0.84, 0.9, 0.78), srgb(0.96, 1.0, 0.86));
};

const buildShrubBerries = (
  raw: ReadonlyMap<number, PropSurfaceRole>,
  rng: () => number,
): Map<number, SrgbRgb> => {
  const overrides = new Map<number, SrgbRgb>();
  const berryRgb = srgb(0.82, 0.24, 0.28);
  const coords: readonly (readonly [number, number, number])[] = [
    [-1, 0, 1],
    [1, 0, -1],
    [0, 1, 1],
    [-1, 1, 0],
  ];
  for (const [bx, by, bz] of coords) {
    const k = voxelKey(bx, by, bz);
    if (raw.has(k) && rng() >= 0) overrides.set(k, berryRgb);
  }
  return overrides;
};

/** Compact rounded 0.5m (LOD0) / 1.0m (LOD1+) bush mound with optional crimson berry accents. */
const buildShrubLeafGrid = (rng: () => number, berries: boolean, voxelSize = 0.5): VoxelGrid => {
  const baseSize = 0.5;
  const raw = new Map<number, PropSurfaceRole>();
  fillLeafBox(raw, 'prop_leaf_broad', -1, 1, 0, 0, -1, 1);
  for (const [x, z] of [
    [0, 0],
    [1, 0],
    [-1, 0],
    [0, 1],
    [0, -1],
  ] as const) {
    raw.set(voxelKey(x, 1, z), 'prop_leaf_broad');
  }
  const overrides = berries && voxelSize <= baseSize ? buildShrubBerries(raw, rng) : undefined;
  const gridRaw = voxelSize > baseSize ? downsampleRawLeafVolume(raw, baseSize, voxelSize) : raw;
  return shadeLeafVolume(
    gridRaw,
    voxelSize,
    srgb(0.84, 0.9, 0.78),
    srgb(0.96, 1.0, 0.86),
    overrides,
  );
};

export { decodeVoxelX, decodeVoxelY, decodeVoxelZ, voxelKey, type PropCell, type VoxelGrid };

type PropSpecies = 'rock' | 'log' | 'conifer' | 'palm' | 'shrub' | 'broadleaf' | 'marker';
type PropVariant =
  'oak' | 'birch' | 'dead' | 'conifer' | 'palm' | 'shrub' | 'hedge' | 'rock' | 'log' | 'marker';

interface PropClass {
  readonly species: PropSpecies;
  readonly variant: PropVariant;
  readonly colors: readonly [SrgbRgb, SrgbRgb];
  readonly berries: boolean;
}

export const hashString = (text: string): number => {
  let h = 2166136261;
  for (let i = 0; i < text.length; i += 1) {
    h ^= text.charCodeAt(i);
    h = Math.imul(h, 16777619);
  }
  return h >>> 0;
};

const propCls = (
  species: PropSpecies,
  variant: PropVariant,
  base: SrgbRgb,
  tip: SrgbRgb,
  berries = false,
): PropClass => ({ species, variant, colors: [base, tip], berries });

const PROP_CLASS_RULES: readonly (readonly [RegExp, (lower: string) => PropClass])[] = [
  [/fallen_log|dead_log|mossy_log/, () => propCls('log', 'log', OAK_BARK, ROCK_MOSS)],
  [
    /rock|boulder|stone|outcrop/,
    (lower) =>
      propCls(
        'rock',
        'rock',
        /sand|desert|canyon/.test(lower) ? srgb(0.8, 0.66, 0.48) : srgb(0.68, 0.66, 0.64),
        ROCK_MOSS,
      ),
  ],
  [
    /dead|snag|withered|charred|burnt/,
    () => propCls('broadleaf', 'dead', DEAD_BARK, srgb(0.7, 0.64, 0.56)),
  ],
  [
    /pine|spruce|fir|conifer|cedar/,
    () => propCls('conifer', 'conifer', srgb(0.38, 0.52, 0.44), srgb(0.52, 0.62, 0.35)),
  ],
  [/palm/, () => propCls('palm', 'palm', srgb(0.46, 0.64, 0.3), srgb(0.62, 0.78, 0.36))],
  [/hedge/, () => propCls('shrub', 'hedge', srgb(0.42, 0.58, 0.3), srgb(0.58, 0.72, 0.36))],
  [
    /bush|shrub|thicket|berry/,
    (lower) =>
      propCls('shrub', 'shrub', srgb(0.42, 0.58, 0.3), srgb(0.58, 0.72, 0.36), /berry/.test(lower)),
  ],
  [
    /birch|aspen/,
    () => propCls('broadleaf', 'birch', srgb(0.54, 0.68, 0.34), srgb(0.76, 0.84, 0.42)),
  ],
  [
    /tree|oak|maple|elm|willow|grove/,
    () => propCls('broadleaf', 'oak', srgb(0.42, 0.58, 0.32), srgb(0.58, 0.7, 0.36)),
  ],
];

/** Classifies an asset id; unmatched (non-vegetation) assets get the neutral timber marker. */
export const classifyPropAsset = (asset: string): PropClass => {
  const lower = asset.toLowerCase();
  for (const [re, build] of PROP_CLASS_RULES) if (re.test(lower)) return build(lower);
  return propCls('marker', 'marker', MARKER_WOOD, MARKER_WOOD);
};

/** Builds the deterministic grounded voxel trunk/boulder grid for a prop asset. */
export const buildSpeciesGrid = (asset: string, rng: () => number): VoxelGrid => {
  const cls = classifyPropAsset(asset);
  const [base] = cls.colors;
  switch (cls.variant) {
    case 'rock':
      return buildRock(rng, base);
    case 'log':
      return buildFallenLog(rng);
    case 'conifer':
      return buildConifer(rng);
    case 'palm':
      return buildPalm(rng);
    case 'hedge':
      return buildHedge(rng);
    case 'shrub':
      return buildShrub(rng);
    case 'birch':
      return buildBirchTree(rng);
    case 'dead':
      return buildDeadTree(rng);
    case 'oak':
      return buildOakTree(rng);
    case 'marker':
      return buildMarker(rng);
  }
};

/** Builds clean 1.0m-grid (0.5m for LOD0 shrub) voxel leaf-block crown geometry. */
export const buildSpeciesLeafGrid = (
  asset: string,
  rng: () => number,
  voxelSize?: number,
): VoxelGrid | null => {
  const cls = classifyPropAsset(asset);
  const treeSize = voxelSize ?? 1.0;
  switch (cls.variant) {
    case 'oak':
      return buildOakLeafGrid(rng, treeSize);
    case 'birch':
      return buildBirchLeafGrid(rng, treeSize);
    case 'conifer':
      return buildConiferLeafGrid(rng, treeSize);
    case 'palm':
      return buildPalmLeafGrid(rng, treeSize);
    case 'hedge':
      return buildHedgeLeafGrid(rng, treeSize);
    case 'shrub':
      return buildShrubLeafGrid(rng, cls.berries, voxelSize ?? 0.5);
    case 'rock':
    case 'log':
    case 'dead':
    case 'marker':
      return null;
  }
};
