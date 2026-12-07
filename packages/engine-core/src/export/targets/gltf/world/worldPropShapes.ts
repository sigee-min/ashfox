import { normalize3 } from '../../../../math/vec3';
import { srgb, toLinear, type SrgbRgb } from '../../../../textures/colorSpace';
import {
  emitArchingShoot,
  emitCrossedBoughFans,
  emitInnerShadowCore,
  emitTaperedBranch,
} from './worldLeafDetail';
import type { CrownSwaySpec, PropMeshDraft, Vec3 } from './worldPropGrid';
import {
  DEAD_BARK,
  MARKER_WOOD,
  OAK_BARK,
  OAK_BARK_LIN,
  PALM_BARK,
  ROCK_MOSS,
  addLimb,
  addRootFlare,
  buildBirchTree,
  buildDeadTree,
  buildOakTree,
  decodeVoxelX,
  decodeVoxelY,
  decodeVoxelZ,
  pruneDisconnected,
  setCell,
  shade,
  voxelKey,
  type FoliageLodTier,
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

export { decodeVoxelX, decodeVoxelY, decodeVoxelZ, voxelKey, type PropCell, type VoxelGrid };

export type PropSpecies = 'rock' | 'log' | 'conifer' | 'palm' | 'shrub' | 'broadleaf' | 'marker';
export type PropVariant =
  'oak' | 'birch' | 'dead' | 'conifer' | 'palm' | 'shrub' | 'hedge' | 'rock' | 'log' | 'marker';
export type FoliageVariant = 'oak' | 'birch' | 'conifer' | 'palm' | 'shrub' | 'hedge';

export const isFoliageVariant = (v: PropVariant): v is FoliageVariant =>
  v === 'oak' || v === 'birch' || v === 'conifer' || v === 'palm' || v === 'shrub' || v === 'hedge';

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

const PALM_BARK_LIN = toLinear(srgb(0.45, 0.32, 0.2));
const BERRY_LIN = toLinear(srgb(0.76, 0.16, 0.2));
const BOXWOOD_SHOOT_LIN = toLinear(srgb(0.92, 1.0, 0.9));
const PALM_SHOOT_LIN = toLinear(srgb(0.92, 1.0, 0.62));

const PALM_CURVE: readonly [Vec3, number][] = [
  [[0, 0, 0], 0.36],
  [[0.12, 1.8, 0.04], 0.28],
  [[0.4, 3.8, 0.1], 0.24],
  [[0.78, 5.8, 0.16], 0.2],
  [[1.05, 7.6, 0.22], 0.16],
  [[1.15, 8.6, 0.25], 0.14],
];

const emitPalmFronds = (
  leafDraft: PropMeshDraft,
  crownPt: Vec3,
  sway: CrownSwaySpec,
  rng: () => number,
  lod: FoliageLodTier,
): void => {
  const count = lod === 0 ? 16 : 10;
  for (let k = 0; k < count; k += 1) {
    const upper = k >= Math.ceil(count * 0.56);
    const a = (k / count) * Math.PI * 2 + (upper ? 0.35 : 0) + (rng() - 0.5) * 0.2;
    emitArchingShoot(
      leafDraft,
      {
        anchor: crownPt,
        dir: normalize3([Math.cos(a), upper ? 0.96 : 0.48, Math.sin(a)], 1e-4, [1, 0, 0]),
        len: upper ? 2.55 : 3.05,
        width: upper ? 1.55 : 1.75,
        rollAngle: (rng() - 0.5) * 0.22,
        vFoldRad: 0.42,
        droopM: upper ? 0.65 : 1.65,
        crownCenter: crownPt,
        species: 'conifer',
        tint: PALM_SHOOT_LIN,
        baseAo: 0.52,
      },
      sway,
      lod === 1,
    );
  }
};

/** Builds curved ringed palm trunk and arching V-folded feather fronds across LOD0/1/2. */
export const buildPalmAssembly = (
  trunkDraft: PropMeshDraft,
  leafDraft: PropMeshDraft,
  sway: CrownSwaySpec,
  rng: () => number,
  lod: FoliageLodTier,
): void => {
  const crownPt = PALM_CURVE[PALM_CURVE.length - 1]![0];
  if (lod === 2) {
    emitTaperedBranch(
      trunkDraft,
      [0, 0, 0],
      crownPt,
      0.34,
      0.14,
      4,
      'prop_bark',
      PALM_BARK_LIN,
      sway,
    );
    emitCrossedBoughFans(leafDraft, crownPt, 2.65, 1.55, 'conifer', PALM_SHOOT_LIN, sway, 0.92, 5);
    return;
  }
  const sides = lod === 0 ? 6 : 4;
  for (let i = 0; i < PALM_CURVE.length - 1; i += 1) {
    emitTaperedBranch(
      trunkDraft,
      PALM_CURVE[i]![0],
      PALM_CURVE[i + 1]![0],
      PALM_CURVE[i]![1],
      PALM_CURVE[i + 1]![1],
      sides,
      'prop_bark',
      PALM_BARK_LIN,
      sway,
    );
  }
  emitTaperedBranch(
    trunkDraft,
    [crownPt[0], crownPt[1] - 0.25, crownPt[2]],
    [crownPt[0], crownPt[1] + 0.22, crownPt[2]],
    0.22,
    0.12,
    sides,
    'prop_bark',
    PALM_BARK_LIN,
    sway,
  );
  emitPalmFronds(leafDraft, crownPt, sway, rng, lod);
};

const emitShrubWoodyCore = (
  trunkDraft: PropMeshDraft,
  sway: CrownSwaySpec,
  lod0: boolean,
): void => {
  emitTaperedBranch(
    trunkDraft,
    [0, 0, 0],
    [0, 0.44, 0],
    0.1,
    0.045,
    4,
    'prop_bark',
    OAK_BARK_LIN,
    sway,
  );
  if (!lod0) return;
  const twigs: readonly (readonly [Vec3, Vec3])[] = [
    [
      [0, 0.16, 0],
      [0.28, 0.52, 0.12],
    ],
    [
      [0, 0.18, 0],
      [-0.26, 0.5, 0.16],
    ],
    [
      [0, 0.18, 0],
      [0.02, 0.54, -0.28],
    ],
  ];
  for (const [a, b] of twigs) {
    emitTaperedBranch(trunkDraft, a, b, 0.05, 0.02, 4, 'prop_bark', OAK_BARK_LIN, sway);
  }
};

interface ShrubTierSpec {
  readonly pitch: number;
  readonly radOff: number;
  readonly anchorY: number;
  readonly len: number;
  readonly droopM: number;
}

const SHRUB_TIERS: readonly ShrubTierSpec[] = [
  { pitch: 0.06, radOff: 0.09, anchorY: 0.34, len: 0.74, droopM: 0.14 },
  { pitch: 0.44, radOff: 0.09, anchorY: 0.46, len: 0.64, droopM: 0.05 },
  { pitch: 0.88, radOff: 0.04, anchorY: 0.46, len: 0.52, droopM: 0.05 },
];

const emitShrubShoots = (
  leafDraft: PropMeshDraft,
  sway: CrownSwaySpec,
  rng: () => number,
  lod: FoliageLodTier,
): void => {
  const lod0 = lod === 0;
  const count = lod0 ? 24 : 12;
  const width = lod0 ? 0.84 : 0.98;
  const center: Vec3 = [0, 0.48, 0];
  for (let k = 0; k < count; k += 1) {
    const tierIdx = k < count * 0.45 ? 0 : k < count * 0.78 ? 1 : 2;
    const spec = SHRUB_TIERS[tierIdx]!;
    const a = k * 2.3999632 + (rng() - 0.5) * 0.24;
    const rollSign = (k & 1) === 0 ? 0.45 : -0.45;
    emitArchingShoot(
      leafDraft,
      {
        anchor: [Math.cos(a) * spec.radOff, spec.anchorY, Math.sin(a) * spec.radOff],
        dir: normalize3([Math.cos(a), spec.pitch, Math.sin(a)], 1e-4, [0, 1, 0]),
        len: spec.len,
        width,
        rollAngle: rollSign + (rng() - 0.5) * 0.3,
        vFoldRad: 0.34,
        droopM: spec.droopM,
        crownCenter: center,
        species: 'boxwood',
        tint: BOXWOOD_SHOOT_LIN,
        baseAo: 0.72,
      },
      sway,
      true,
    );
  }
};

const SHRUB_BERRIES: readonly Vec3[] = [
  [-0.45, 0.62, 0.35],
  [0.48, 0.55, -0.3],
  [0.12, 0.85, 0.38],
  [-0.28, 0.78, -0.36],
];

const emitShrubBerries = (trunkDraft: PropMeshDraft, sway: CrownSwaySpec): void => {
  for (const pos of SHRUB_BERRIES) {
    emitInnerShadowCore(trunkDraft, pos, 0.08, 0.08, 0.08, 'prop_cloth', BERRY_LIN, sway);
  }
};

/** Builds compact outward-radiating woody-core shrub/berry bush across LOD0/1/2. */
export const buildShrubAssembly = (
  trunkDraft: PropMeshDraft,
  leafDraft: PropMeshDraft,
  sway: CrownSwaySpec,
  rng: () => number,
  berries: boolean,
  lod: FoliageLodTier,
): void => {
  if (lod === 2) {
    emitTaperedBranch(
      trunkDraft,
      [0, 0, 0],
      [0, 0.45, 0],
      0.1,
      0.05,
      4,
      'prop_bark',
      OAK_BARK_LIN,
      sway,
    );
    emitCrossedBoughFans(
      leafDraft,
      [0, 0.52, 0],
      0.78,
      0.5,
      'boxwood',
      BOXWOOD_SHOOT_LIN,
      sway,
      0.84,
      5,
    );
    return;
  }
  emitShrubWoodyCore(trunkDraft, sway, lod === 0);
  emitShrubShoots(leafDraft, sway, rng, lod);
  if (berries && lod === 0) emitShrubBerries(trunkDraft, sway);
};
