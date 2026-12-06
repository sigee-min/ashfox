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
  buildCrownBotanicalShell,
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
  type BotanicalCard,
  type BotanicalShellSpec,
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

/** Grounded voxel conifer trunk + root flare tucked cleanly inside stepped needle whorls. */
const buildConifer = (rng: () => number): VoxelGrid => {
  const cells = new Map<number, PropCell>();
  addRootFlare(cells, 'prop_bark', OAK_BARK, rng, 4);
  for (let y = 1; y <= 18; y += 1) {
    setCell(cells, 0, y, 0, 'prop_bark', shade(OAK_BARK, rng() < 0.3 ? 0.9 : 1.0));
    if (y <= 2) setCell(cells, 1, y, 0, 'prop_bark', shade(OAK_BARK, 0.9));
    if (y <= 1) setCell(cells, 0, y, 1, 'prop_bark', shade(OAK_BARK, 0.9));
  }
  pruneDisconnected(cells);
  return { size: 0.65, cells };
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
  addLimb(cells, [0, 1, 0], [-1, 2, 1], 'prop_bark', OAK_BARK, rng);
  pruneDisconnected(cells);
  return { size: 0.32, cells };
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

const fillPalmFronds = (
  raw: Map<number, PropSurfaceRole>,
  hx: number,
  hy: number,
  s: number,
): void => {
  const [h, hub, arm, w] = [s, s * 2, s * 2, s];
  const boxes: readonly (readonly [number, number, number, number, number, number])[] = [
    [hx, hx + hub - 1, hy, hy + h - 1, -w, w - 1],
    [hx + hub, hx + hub + arm - 1, hy, hy + h - 1, 0, w - 1],
    [hx - arm, hx - 1, hy, hy + h - 1, -w, -1],
    [hx, hx + w - 1, hy, hy + h - 1, w, w + arm - 1],
    [hx + w, hx + w * 2 - 1, hy, hy + h - 1, -w - arm, -w - 1],
  ];
  for (const [x0, x1, y0, y1, z0, z1] of boxes)
    fillLeafBox(raw, 'prop_leaf_frond', x0, x1, y0, y1, z0, z1);
  if (s < 2) return;
  const tips: readonly (readonly [number, number, number, number, number, number])[] = [
    [hx + hub + arm, hx + hub + arm + 1, hy - 1, hy + h - 2, 0, 1],
    [hx - arm - 2, hx - arm - 1, hy - 1, hy + h - 2, -2, -1],
    [hx, hx + 1, hy - 1, hy + h - 2, w + arm, w + arm + 1],
    [hx + 2, hx + 3, hy - 1, hy + h - 2, -w - arm - 2, -w - arm - 1],
  ];
  for (const [x0, x1, y0, y1, z0, z1] of tips)
    fillLeafBox(raw, 'prop_leaf_frond', x0, x1, y0, y1, z0, z1);
};

/** Stepped voxel frond/crown clusters radiating from palm apex (crownBaseY >= 3.5m). */
const buildPalmLeafGrid = (_rng: () => number, voxelSize = 0.5): VoxelGrid => {
  const baseSize = 0.5;
  const raw = new Map<number, PropSurfaceRole>();
  const minCellY = Math.ceil(TREE_CROWN_BASE_M / baseSize);
  const hx = Math.round(2.0 / baseSize);
  const hy = Math.max(minCellY, Math.round(8.0 / baseSize / 2) * 2);
  fillPalmFronds(raw, hx, hy, 2);
  const gridRaw =
    voxelSize > baseSize
      ? downsampleRawLeafVolume(raw, baseSize, voxelSize, TREE_CROWN_BASE_M)
      : raw;
  return shadeLeafVolume(gridRaw, voxelSize, srgb(0.24, 0.44, 0.24), srgb(0.62, 0.78, 0.36));
};

const fillShrubRow = (
  raw: Map<number, PropSurfaceRole>,
  y: number,
  r: number,
  cut: number,
): void => {
  for (let x = -r; x <= r - 1; x += 1) {
    const ex = Math.min(x + r, r - 1 - x);
    for (let z = -r; z <= r - 1; z += 1) {
      if (ex + Math.min(z + r, r - 1 - z) >= cut) raw.set(voxelKey(x, y, z), 'prop_leaf_broad');
    }
  }
};

const fillShrubTier = (
  raw: Map<number, PropSurfaceRole>,
  y0: number,
  h: number,
  r: number,
): void => {
  const cut = r >= 4 ? 1 : 0;
  for (let y = y0; y < y0 + h; y += 1) fillShrubRow(raw, y, r, cut);
};

const buildShrubBerries = (
  raw: ReadonlyMap<number, PropSurfaceRole>,
  r0: number,
  h: number,
  rng: () => number,
): Map<number, SrgbRgb> => {
  const overrides = new Map<number, SrgbRgb>();
  const berryRgb = srgb(0.66, 0.14, 0.2);
  const coords: readonly (readonly [number, number, number])[] = [
    [-r0, h - 1, -1],
    [r0 - 1, h - 1, 0],
    [0, h * 2 - 1, -Math.max(1, r0 - 2)],
    [-1, h * 2 - 1, Math.max(0, r0 - 3)],
  ];
  for (const [bx, by, bz] of coords) {
    const k = voxelKey(bx, by, bz);
    if (raw.has(k) && rng() >= 0) overrides.set(k, berryRgb);
  }
  return overrides;
};

/** Compact inset 3-tier rounded voxel bush mound with optional crimson berry accents. */
const buildShrubLeafGrid = (rng: () => number, berries: boolean, voxelSize = 0.25): VoxelGrid => {
  const baseSize = 0.25;
  const raw = new Map<number, PropSurfaceRole>();
  const h = 2;
  for (const [y0, r] of [
    [0, 3],
    [h, 2],
    [h * 2, 1],
  ] as const) {
    fillShrubTier(raw, y0, h, r);
  }
  const overrides =
    berries && voxelSize <= baseSize ? buildShrubBerries(raw, 3, h, rng) : undefined;
  const gridRaw = voxelSize > baseSize ? downsampleRawLeafVolume(raw, baseSize, voxelSize) : raw;
  return shadeLeafVolume(
    gridRaw,
    voxelSize,
    srgb(0.24, 0.42, 0.24),
    srgb(0.58, 0.72, 0.36),
    overrides,
  );
};

export {
  decodeVoxelX,
  decodeVoxelY,
  decodeVoxelZ,
  voxelKey,
  type BotanicalCard,
  type PropCell,
  type VoxelGrid,
};

type PropSpecies = 'rock' | 'log' | 'conifer' | 'palm' | 'shrub' | 'broadleaf' | 'marker';
type PropVariant =
  'oak' | 'birch' | 'dead' | 'conifer' | 'palm' | 'shrub' | 'rock' | 'log' | 'marker';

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
  [
    /bush|shrub|thicket|berry|hedge/,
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

/** Builds layered 0.5m-grid (or LOD1 1.0m-grid) voxel leaf-block crown geometry. */
export const buildSpeciesLeafGrid = (
  asset: string,
  rng: () => number,
  voxelSize?: number,
): VoxelGrid | null => {
  const cls = classifyPropAsset(asset);
  const treeSize = voxelSize ?? 0.5;
  switch (cls.variant) {
    case 'oak':
      return buildOakLeafGrid(rng, treeSize);
    case 'birch':
      return buildBirchLeafGrid(rng, treeSize);
    case 'conifer':
      return buildConiferLeafGrid(rng, treeSize);
    case 'palm':
      return buildPalmLeafGrid(rng, treeSize);
    case 'shrub':
      return buildShrubLeafGrid(
        rng,
        cls.berries,
        voxelSize ? Math.min(0.5, voxelSize * 0.5) : 0.25,
      );
    case 'rock':
    case 'log':
    case 'dead':
    case 'marker':
      return null;
  }
};

const BOTANICAL_SHELL_SPEC: Readonly<Partial<Record<PropVariant, BotanicalShellSpec>>> = {
  oak: {
    cell: 'oak_cluster',
    innerTone: srgb(0.32, 0.48, 0.25),
    outerTone: srgb(0.52, 0.7, 0.32),
    lod0Pairs: 16,
    spanRange: [0.82, 1.12],
    halfWidthRange: [0.46, 0.58],
    pitchMode: 'broadleaf',
  },
  birch: {
    cell: 'birch_sprig',
    innerTone: srgb(0.42, 0.56, 0.28),
    outerTone: srgb(0.72, 0.84, 0.38),
    lod0Pairs: 15,
    spanRange: [0.78, 1.08],
    halfWidthRange: [0.43, 0.54],
    pitchMode: 'birch',
  },
  conifer: {
    cell: 'pine_bough',
    apexCell: 'conifer_spire',
    innerTone: srgb(0.22, 0.37, 0.27),
    outerTone: srgb(0.36, 0.54, 0.32),
    lod0Pairs: 19,
    apexPairs: 2,
    spanRange: [0.84, 1.15],
    halfWidthRange: [0.45, 0.58],
    pitchMode: 'conifer',
  },
  palm: {
    cell: 'palm_frond',
    innerTone: srgb(0.32, 0.48, 0.22),
    outerTone: srgb(0.56, 0.74, 0.34),
    lod0Pairs: 7,
    spanRange: [0.88, 1.2],
    halfWidthRange: [0.43, 0.52],
    pitchMode: 'palm',
  },
  shrub: {
    cell: 'oak_cluster',
    innerTone: srgb(0.32, 0.48, 0.24),
    outerTone: srgb(0.54, 0.7, 0.34),
    lod0Pairs: 7,
    spanRange: [0.76, 0.92],
    halfWidthRange: [0.42, 0.47],
    pitchMode: 'shrub',
  },
};

/** Builds the lush crossed 2.5D outer botanical shell for LOD0 (full) and LOD1 (~50% hero cards). */
export const buildSpeciesBotanicalShell = (
  asset: string,
  leafGrid: VoxelGrid | null,
  rng: () => number,
  densityScale = 1.0,
): readonly BotanicalCard[] => {
  if (!leafGrid) return [];
  const spec = BOTANICAL_SHELL_SPEC[classifyPropAsset(asset).variant];
  if (!spec) return [];
  return buildCrownBotanicalShell(leafGrid, spec, [0.35, 0.95], rng, densityScale);
};
