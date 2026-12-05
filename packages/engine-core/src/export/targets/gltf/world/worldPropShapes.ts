import { srgb, type SrgbRgb } from '../../../../textures/colorSpace';
import {
  DEAD_BARK,
  MARKER_WOOD,
  ROCK_MOSS,
  buildBirchTree,
  buildConifer,
  buildDeadTree,
  buildOakTree,
  buildPalm,
  buildShrub,
  setCell,
  shade,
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

const buildRock = (rng: () => number, stone: SrgbRgb): VoxelGrid => {
  const cells = new Map<string, PropCell>();
  for (let y = 0; y <= 5; y += 1) {
    for (let x = -4; x <= 4; x += 1) {
      for (let z = -4; z <= 4; z += 1) {
        if (!isRockVoxel(x, y, z, rng)) continue;
        const moss = y >= 2 && rng() < 0.28;
        const tint = moss
          ? shade(ROCK_MOSS, 0.92 + rng() * 0.16)
          : shade(stone, 0.88 + rng() * 0.22);
        setCell(cells, x, y, z, 'prop_moss_rock', tint);
      }
    }
  }
  return { size: 0.34, cells };
};

const buildMarker = (rng: () => number): VoxelGrid => {
  const cells = new Map<string, PropCell>();
  for (let y = 0; y < 6; y += 1) {
    setCell(cells, 0, y, 0, 'prop_wood_plank', shade(MARKER_WOOD, 0.92 + rng() * 0.14));
  }
  for (let x = -1; x <= 1; x += 1) {
    for (let z = -1; z <= 1; z += 1) {
      setCell(cells, x, 6, z, 'prop_wood_plank', shade(MARKER_WOOD, 0.88 + rng() * 0.14));
    }
  }
  return { size: 0.3, cells };
};

export { voxelKey, type PropCell, type VoxelGrid };

type PropSpecies = 'rock' | 'conifer' | 'palm' | 'shrub' | 'broadleaf' | 'marker';
type PropVariant = 'oak' | 'birch' | 'dead' | 'conifer' | 'palm' | 'shrub' | 'rock' | 'marker';

/** Proxy class of a scatter/POI asset: the one table the glTF proxies and the world QA read. */
interface PropClass {
  readonly species: PropSpecies;
  readonly variant: PropVariant;
  /** Base and highlight colours, authored sRGB; a rock's highlight is its moss. */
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

export const createRng = (seed: number): (() => number) => {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
};

const propCls = (
  species: PropSpecies,
  variant: PropVariant,
  base: SrgbRgb,
  tip: SrgbRgb,
  berries = false,
): PropClass => ({ species, variant, colors: [base, tip], berries });

const PROP_CLASS_RULES: readonly (readonly [RegExp, (lower: string) => PropClass])[] = [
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
    () => propCls('conifer', 'conifer', srgb(0.24, 0.54, 0.32), srgb(0.42, 0.7, 0.42)),
  ],
  [/palm/, () => propCls('palm', 'palm', srgb(0.34, 0.68, 0.28), srgb(0.62, 0.84, 0.36))],
  [
    /bush|shrub|thicket|berry|hedge/,
    (lower) =>
      propCls('shrub', 'shrub', srgb(0.34, 0.64, 0.26), srgb(0.58, 0.8, 0.34), /berry/.test(lower)),
  ],
  [
    /birch|aspen/,
    () => propCls('broadleaf', 'birch', srgb(0.54, 0.76, 0.3), srgb(0.84, 0.92, 0.44)),
  ],
  [
    /tree|oak|maple|elm|willow|grove/,
    () => propCls('broadleaf', 'oak', srgb(0.36, 0.68, 0.26), srgb(0.62, 0.84, 0.34)),
  ],
];

/** Classifies an asset id; unmatched (non-vegetation) assets get the neutral timber marker. */
export const classifyPropAsset = (asset: string): PropClass => {
  const lower = asset.toLowerCase();
  for (const [re, build] of PROP_CLASS_RULES) if (re.test(lower)) return build(lower);
  return propCls('marker', 'marker', MARKER_WOOD, MARKER_WOOD);
};

/** Builds the deterministic species voxel grid with per-cell surface role and linear-ready tint. */
export const buildSpeciesGrid = (asset: string, rng: () => number): VoxelGrid => {
  const cls = classifyPropAsset(asset);
  const [base, tip] = cls.colors;
  switch (cls.variant) {
    case 'rock':
      return buildRock(rng, base);
    case 'conifer':
      return buildConifer(rng, base, tip);
    case 'palm':
      return buildPalm(rng, base, tip);
    case 'shrub':
      return buildShrub(rng, base, tip, cls.berries);
    case 'birch':
      return buildBirchTree(rng, base, tip);
    case 'dead':
      return buildDeadTree(rng);
    case 'oak':
      return buildOakTree(rng, base, tip);
    case 'marker':
      return buildMarker(rng);
  }
};
