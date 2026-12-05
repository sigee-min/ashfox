import { srgb, toLinear, type SrgbRgb } from '../../../../textures/colorSpace';
import {
  DEAD_BARK,
  MARKER_WOOD,
  OAK_BARK,
  PALM_BARK,
  ROCK_MOSS,
  addLimb,
  addRootFlare,
  buildBirchTree,
  buildBroadleafCanopy,
  buildConiferCanopy,
  buildDeadTree,
  buildOakTree,
  pruneDisconnected,
  setCell,
  shade,
  voxelKey,
  type BotanicalCard,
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
        const moss = y >= 2 && rng() < 0.32;
        const tint = moss
          ? shade(ROCK_MOSS, 0.9 + rng() * 0.16)
          : shade(stone, 0.88 + rng() * 0.22);
        setCell(cells, x, y, z, 'prop_moss_rock', tint);
      }
    }
  }
  return { size: 0.34, cells };
};

const buildFallenLog = (rng: () => number): VoxelGrid => {
  const cells = new Map<string, PropCell>();
  for (let x = -3; x <= 3; x += 1) {
    for (let y = 0; y <= 1; y += 1) {
      for (let z = 0; z <= 1; z += 1) {
        if (y === 1 && z === 1 && Math.abs(x) === 3) continue;
        setCell(cells, x, y, z, 'prop_bark', shade(OAK_BARK, 0.86 + rng() * 0.16));
      }
    }
  }
  pruneDisconnected(cells);
  return { size: 0.42, cells };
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

/** Grounded 1m-scale voxel conifer trunk + root flare (wrapped cleanly inside botanical needle tiers). */
const buildConifer = (rng: () => number): VoxelGrid => {
  const cells = new Map<string, PropCell>();
  addRootFlare(cells, 'prop_bark', OAK_BARK, rng, 4);
  for (let y = 1; y <= 19; y += 1) {
    setCell(cells, 0, y, 0, 'prop_bark', shade(OAK_BARK, 0.9 + rng() * 0.14));
    if (y <= 2) setCell(cells, 1, y, 0, 'prop_bark', shade(OAK_BARK, 0.88 + rng() * 0.14));
    if (y <= 1) setCell(cells, 0, y, 1, 'prop_bark', shade(OAK_BARK, 0.88 + rng() * 0.14));
  }
  pruneDisconnected(cells);
  return { size: 0.65, cells };
};

const buildPalm = (rng: () => number): VoxelGrid => {
  const cells = new Map<string, PropCell>();
  addRootFlare(cells, 'prop_bark', PALM_BARK, rng, 3);
  let lean = 0;
  for (let y = 1; y <= 16; y += 1) {
    if (y > 4 && y % 3 === 0) {
      setCell(cells, lean, y, 0, 'prop_bark', shade(PALM_BARK, y % 2 ? 0.92 : 1.04));
      lean += 1;
    }
    setCell(cells, lean, y, 0, 'prop_bark', shade(PALM_BARK, y % 2 ? 0.92 : 1.04));
    if (y <= 4) setCell(cells, 0, y, 1, 'prop_bark', shade(PALM_BARK, 0.92));
  }
  pruneDisconnected(cells);
  return { size: 0.55, cells };
};

const buildShrub = (rng: () => number): VoxelGrid => {
  const cells = new Map<string, PropCell>();
  for (let y = 0; y <= 2; y += 1) {
    setCell(cells, 0, y, 0, 'prop_bark', shade(OAK_BARK, 0.9 + rng() * 0.12));
  }
  addLimb(cells, [0, 1, 0], [1, 2, 0], 'prop_bark', OAK_BARK, rng);
  addLimb(cells, [0, 1, 0], [-1, 2, 1], 'prop_bark', OAK_BARK, rng);
  pruneDisconnected(cells);
  return { size: 0.32, cells };
};

const buildPalmCanopy = (rng: () => number): BotanicalCard[] => {
  const cards: BotanicalCard[] = [];
  const apex: readonly [number, number, number] = [2.2, 8.8, 0];
  const outer = toLinear(srgb(0.56, 0.72, 0.34));
  const inner = toLinear(srgb(0.28, 0.42, 0.18));
  for (let f = 0; f < 9; f += 1) {
    const a = (f / 9) * Math.PI * 2 + rng() * 0.3;
    const len = 3.1 + rng() * 0.8;
    const tip: readonly [number, number, number] = [
      apex[0] + Math.cos(a) * len,
      apex[1] + 0.4 - rng() * 0.8,
      apex[2] + Math.sin(a) * len,
    ];
    cards.push(
      {
        cell: 'palm_frond',
        origin: apex,
        tip,
        halfWidth: 0.82,
        rollRad: 0.25,
        innerTint: inner,
        outerTint: outer,
        swayWeight: 0.9,
      },
      {
        cell: 'palm_frond',
        origin: apex,
        tip,
        halfWidth: 0.72,
        rollRad: 1.65,
        innerTint: inner,
        outerTint: outer,
        swayWeight: 0.9,
      },
    );
  }
  return cards;
};

const buildShrubCanopy = (rng: () => number): BotanicalCard[] => {
  const cards: BotanicalCard[] = [];
  const outer = toLinear(srgb(0.5, 0.64, 0.34));
  const inner = toLinear(srgb(0.46, 0.59, 0.315));
  for (let i = 0; i < 6; i += 1) {
    const a = (i / 6) * Math.PI * 2 + rng() * 0.5;
    const origin: readonly [number, number, number] = [0, 0.35, 0];
    const tip: readonly [number, number, number] = [
      Math.cos(a) * 0.95,
      1.15 + rng() * 0.35,
      Math.sin(a) * 0.95,
    ];
    cards.push(
      {
        cell: i % 2 === 0 ? 'broadleaf_cluster' : 'fern',
        origin,
        tip,
        halfWidth: 0.62,
        rollRad: 0.3,
        innerTint: inner,
        outerTint: outer,
        swayWeight: 0.6,
      },
      {
        cell: i % 2 === 0 ? 'broadleaf_cluster' : 'fern',
        origin,
        tip,
        halfWidth: 0.58,
        rollRad: 1.7,
        innerTint: inner,
        outerTint: outer,
        swayWeight: 0.6,
      },
    );
  }
  return cards;
};

const buildBoulderMossCards = (rng: () => number): BotanicalCard[] => {
  const outer = toLinear(srgb(0.5, 0.62, 0.36));
  const inner = toLinear(srgb(0.28, 0.4, 0.22));
  const cards: BotanicalCard[] = [];
  for (let i = 0; i < 3; i += 1) {
    const a = (i / 3) * Math.PI * 2 + rng() * 0.6;
    cards.push({
      cell: 'fern',
      origin: [Math.cos(a) * 0.4, 0.95, Math.sin(a) * 0.4],
      tip: [Math.cos(a) * 0.85, 1.48, Math.sin(a) * 0.85],
      halfWidth: 0.38,
      rollRad: 0.35,
      innerTint: inner,
      outerTint: outer,
      swayWeight: 0.35,
    });
  }
  return cards;
};

export { voxelKey, type BotanicalCard, type PropCell, type VoxelGrid };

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

/** Builds crisp alpha-cutout botanical canopy cards for foliated tree, shrub, and mossy rock props. */
export const buildSpeciesCanopy = (asset: string, rng: () => number): readonly BotanicalCard[] => {
  const cls = classifyPropAsset(asset);
  switch (cls.variant) {
    case 'conifer':
      return buildConiferCanopy(rng);
    case 'oak':
      return buildBroadleafCanopy(rng, 'broadleaf_cluster', 8.6);
    case 'birch':
      return buildBroadleafCanopy(rng, 'birch_spray', 9.2);
    case 'palm':
      return buildPalmCanopy(rng);
    case 'shrub':
      return buildShrubCanopy(rng);
    case 'rock':
    case 'log':
      return buildBoulderMossCards(rng);
    case 'dead':
    case 'marker':
      return [];
  }
};
