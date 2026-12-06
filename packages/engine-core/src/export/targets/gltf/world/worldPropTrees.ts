import { lerp } from '@ashfox/internal-contracts';
import { add3, normalize3, scale3, sub3 } from '../../../../math/vec3';
import { srgb, toLinear, type LinearRgb, type SrgbRgb } from '../../../../textures/colorSpace';
import type { PropSurfaceRole } from './worldAtlasPbr';
import {
  emitArchingShoot,
  emitCrossedBoughFans,
  emitInnerShadowCore,
  emitTaperedBranch,
} from './worldLeafDetail';
import {
  DIRS_4,
  decodeVoxelX,
  decodeVoxelY,
  decodeVoxelZ,
  pruneDisconnected,
  setCell,
  shade,
  voxelKey,
  type CrownSwaySpec,
  type PropCell,
  type PropMeshDraft,
  type Vec3,
  type VoxelGrid,
} from './worldPropGrid';

export {
  decodeVoxelX,
  decodeVoxelY,
  decodeVoxelZ,
  pruneDisconnected,
  setCell,
  shade,
  voxelKey,
  type PropCell,
  type VoxelGrid,
};

export const OAK_BARK: SrgbRgb = srgb(0.62, 0.44, 0.29);
const BIRCH_BARK: SrgbRgb = srgb(0.84, 0.82, 0.78);
export const PALM_BARK: SrgbRgb = srgb(0.7, 0.54, 0.36);
export const DEAD_BARK: SrgbRgb = srgb(0.62, 0.56, 0.48);
export const ROCK_MOSS: SrgbRgb = srgb(0.42, 0.56, 0.28);
export const MARKER_WOOD: SrgbRgb = srgb(0.62, 0.46, 0.3);

const TREE_VOXEL = 0.5;

/** Quantizes a tint scale into 2 discrete bark bands so greedy meshing merges bark faces cleanly. */
const barkTint = (bark: SrgbRgb, rng: () => number): SrgbRgb =>
  shade(bark, rng() < 0.35 ? 0.9 : 1.0);

export const addRootFlare = (
  cells: Map<number, PropCell>,
  role: PropSurfaceRole,
  bark: SrgbRgb,
  rng: () => number,
  spurs: number,
): void => {
  for (let y = 0; y <= 1; y += 1) setCell(cells, 0, y, 0, role, barkTint(bark, rng));
  for (let i = 0; i < Math.min(spurs, DIRS_4.length); i += 1) {
    const [dx, dz] = DIRS_4[i]!;
    setCell(cells, dx, 0, dz, role, barkTint(bark, rng));
    if (rng() < 0.75) setCell(cells, dx * 2, 0, dz * 2, role, barkTint(bark, rng));
    if (rng() < 0.7) setCell(cells, dx, 1, dz, role, barkTint(bark, rng));
  }
};

const stepToward = (cur: number, target: number): number =>
  cur < target ? cur + 1 : cur > target ? cur - 1 : cur;

export const addLimb = (
  cells: Map<number, PropCell>,
  from: readonly [number, number, number],
  to: readonly [number, number, number],
  role: PropSurfaceRole,
  bark: SrgbRgb,
  rng: () => number,
): void => {
  const steps = Math.max(
    1,
    Math.ceil(Math.hypot(to[0] - from[0], to[1] - from[1], to[2] - from[2]) * 1.8),
  );
  let [px, py, pz] = [Math.round(from[0]), Math.max(0, Math.round(from[1])), Math.round(from[2])];
  setCell(cells, px, py, pz, role, barkTint(bark, rng));
  for (let s = 1; s <= steps; s += 1) {
    const t = s / steps;
    const x = Math.round(from[0] + (to[0] - from[0]) * t);
    const y = Math.max(0, Math.round(from[1] + (to[1] - from[1]) * t));
    const z = Math.round(from[2] + (to[2] - from[2]) * t);
    while (px !== x || pz !== z || py !== y) {
      const [dx, dy, dz] = [Math.abs(x - px), Math.abs(y - py), Math.abs(z - pz)];
      if (dy >= dx && dy >= dz) py = stepToward(py, y);
      else if (dx >= dz) px = stepToward(px, x);
      else pz = stepToward(pz, z);
      setCell(cells, px, py, pz, role, barkTint(bark, rng));
    }
  }
};

/** Grounded centered oak trunk whose primary limbs tuck cleanly inside the 1x1x1m crown. */
export const buildOakTree = (rng: () => number): VoxelGrid => {
  const cells = new Map<number, PropCell>();
  addRootFlare(cells, 'prop_bark', OAK_BARK, rng, 4);
  for (let y = 1; y <= 9; y += 1) {
    setCell(cells, 0, y, 0, 'prop_bark', barkTint(OAK_BARK, rng));
    if (y <= 3) setCell(cells, 1, y, 0, 'prop_bark', barkTint(OAK_BARK, rng));
    if (y <= 2) setCell(cells, 0, y, 1, 'prop_bark', barkTint(OAK_BARK, rng));
  }
  const limbTargets: readonly (readonly [number, number, number])[] = [
    [1, 9, 1],
    [-1, 9, 1],
    [-1, 9, -1],
    [1, 9, -1],
  ];
  for (const target of limbTargets) {
    addLimb(cells, [0, 7, 0], target, 'prop_bark', OAK_BARK, rng);
  }
  pruneDisconnected(cells);
  return { size: TREE_VOXEL, cells };
};

/** Grounded slender pale birch trunk centered cleanly inside the 1x1x1m leaf pads. */
export const buildBirchTree = (rng: () => number): VoxelGrid => {
  const cells = new Map<number, PropCell>();
  addRootFlare(cells, 'prop_bark_pale', BIRCH_BARK, rng, 3);
  for (let y = 1; y <= 19; y += 1) {
    setCell(cells, 0, y, 0, 'prop_bark_pale', barkTint(BIRCH_BARK, rng));
    if (y === 12 || y === 15) {
      const [bx, bz] = y === 12 ? [1, 0] : [0, 1];
      setCell(cells, bx, y, bz, 'prop_bark_pale', barkTint(BIRCH_BARK, rng));
    }
  }
  pruneDisconnected(cells);
  return { size: TREE_VOXEL, cells };
};

export const buildDeadTree = (rng: () => number): VoxelGrid => {
  const cells = new Map<number, PropCell>();
  addRootFlare(cells, 'prop_bark', DEAD_BARK, rng, 5);
  let cx = 0;
  for (let y = 1; y <= 10; y += 1) {
    if (y === 4 || y === 8) {
      setCell(cells, cx, y, 0, 'prop_bark', barkTint(DEAD_BARK, rng));
      cx += 1;
    }
    setCell(cells, cx, y, 0, 'prop_bark', barkTint(DEAD_BARK, rng));
    if (y <= 3) setCell(cells, 0, y, 1, 'prop_bark', barkTint(DEAD_BARK, rng));
  }
  const branches: readonly (readonly [number, number, number, number, number, number])[] = [
    [1, 5, 0, -3, 9, 2],
    [1, 7, 0, 4, 11, -2],
    [2, 8, 0, -2, 13, -3],
    [2, 9, 0, 4, 14, 3],
    [2, 10, 0, 1, 15, 0],
  ];
  for (const [x0, y0, z0, x1, y1, z1] of branches) {
    addLimb(cells, [x0, y0, z0], [x1, y1, z1], 'prop_bark', DEAD_BARK, rng);
  }
  pruneDisconnected(cells);
  return { size: TREE_VOXEL, cells };
};

export type FoliageLodTier = 0 | 1 | 2;

export const OAK_BARK_LIN = toLinear(srgb(0.31, 0.22, 0.15));
const BIRCH_WHITE_LIN = toLinear(srgb(0.84, 0.82, 0.78));
const BIRCH_BASE_LIN = toLinear(srgb(0.24, 0.22, 0.21));
const BIRCH_TWIG_LIN = toLinear(srgb(0.26, 0.19, 0.14));
const OAK_CORE_LIN = toLinear(srgb(0.14, 0.3, 0.1));
const BIRCH_CORE_LIN = toLinear(srgb(0.28, 0.44, 0.12));
const OAK_SHOOT_LIN = toLinear(srgb(0.84, 0.95, 1.0));
const BIRCH_SHOOT_LIN = toLinear(srgb(0.96, 1.0, 0.96));

const emitOakTrunk = (
  trunkDraft: PropMeshDraft,
  sway: CrownSwaySpec,
  lod: FoliageLodTier,
): void => {
  if (lod === 2) {
    emitTaperedBranch(
      trunkDraft,
      [0, 0, 0],
      [0, 4.2, 0],
      0.42,
      0.24,
      4,
      'prop_bark',
      OAK_BARK_LIN,
      sway,
    );
    return;
  }
  const sides = lod === 0 ? 6 : 4;
  emitTaperedBranch(
    trunkDraft,
    [0, 0, 0],
    [0, 0.65, 0],
    0.54,
    0.39,
    sides,
    'prop_bark',
    OAK_BARK_LIN,
    sway,
  );
  emitTaperedBranch(
    trunkDraft,
    [0, 0.65, 0],
    [0, 2.75, 0],
    0.39,
    0.3,
    sides,
    'prop_bark',
    OAK_BARK_LIN,
    sway,
  );
  const limbs: readonly (readonly [Vec3, Vec3, number, number])[] = [
    [[0, 2.2, 0], [-1.5, 3.8, 0.5], 0.22, 0.09],
    [[0, 2.3, 0], [1.6, 3.9, -0.4], 0.22, 0.09],
    [[0, 2.4, 0], [0.25, 3.85, 1.45], 0.2, 0.08],
    [[0, 2.4, 0], [-0.35, 3.95, -1.45], 0.2, 0.08],
    [[0, 2.55, 0], [-0.95, 5.1, -0.45], 0.18, 0.07],
    [[0, 2.55, 0], [0.95, 5.2, 0.5], 0.18, 0.07],
    [[0, 2.7, 0], [0.0, 5.95, 0.0], 0.16, 0.06],
  ];
  const limbSides = lod === 0 ? 5 : 4;
  for (const [b0, b1, r0, r1] of limbs) {
    emitTaperedBranch(trunkDraft, b0, b1, r0, r1, limbSides, 'prop_bark', OAK_BARK_LIN, sway);
  }
};

const OAK_DOMES: readonly (readonly [number, number, number, number])[] = [
  [-1.65, 4.1, 0.55, 1.45],
  [1.75, 4.2, -0.45, 1.45],
  [0.25, 4.1, 1.5, 1.38],
  [-0.35, 4.2, -1.45, 1.38],
  [-0.95, 5.25, -0.45, 1.5],
  [0.95, 5.35, 0.5, 1.5],
  [0.0, 6.05, 0.0, 1.45],
];

const emitOakDomeShoot = (
  leafDraft: PropMeshDraft,
  dome: readonly [number, number, number, number],
  d: number,
  s: number,
  count: number,
  outBias: Vec3,
  sway: CrownSwaySpec,
  rng: () => number,
  lod0: boolean,
): void => {
  const [dx, dy, dz, rad] = dome;
  const a = ((d * 1.9 + (s / count) * Math.PI * 2) % (Math.PI * 2)) + (rng() - 0.5) * 0.28;
  const pitch = d === 6 ? 0.45 + (s & 1) * 0.3 : lerp(-0.22, 0.58, (s % 4) / 3);
  const dir = normalize3(
    [
      outBias[0] * 0.5 + Math.cos(a) * 0.82,
      outBias[1] * 0.35 + pitch,
      outBias[2] * 0.5 + Math.sin(a) * 0.82,
    ],
    1e-4,
    [0, 1, 0],
  );
  const roll = ((s & 1) === 0 ? 0.72 : -0.72) + (rng() - 0.5) * 0.35;
  emitArchingShoot(
    leafDraft,
    {
      anchor: add3([dx, dy, dz], scale3(dir, lod0 ? -0.46 : -0.7)),
      dir,
      len: rad * (lod0 ? 1.42 : 2.05),
      width: rad * (lod0 ? 1.72 : 2.55),
      rollAngle: roll,
      vFoldRad: 0.38,
      droopM: pitch < 0 ? 0.22 : 0.1,
      crownCenter: [0, 4.9, 0],
      role: 'prop_leaf_broad',
      tint: OAK_SHOOT_LIN,
      baseAo: 0.46,
    },
    sway,
    true,
  );
};

const emitOakDome = (
  trunkDraft: PropMeshDraft,
  leafDraft: PropMeshDraft,
  d: number,
  sway: CrownSwaySpec,
  rng: () => number,
  lod: FoliageLodTier,
): void => {
  const dome = OAK_DOMES[d]!;
  const [dx, dy, dz, rad] = dome;
  const lod0 = lod === 0;
  if (lod0) {
    emitInnerShadowCore(
      trunkDraft,
      [dx, dy, dz],
      rad * 0.24,
      rad * 0.2,
      rad * 0.24,
      'prop_leaf_broad',
      OAK_CORE_LIN,
      sway,
    );
  }
  const outBias = normalize3(sub3([dx, dy, dz], [0, 3.2, 0]), 1e-4, [0, 1, 0]);
  const count = lod0 ? 4 : d >= 5 ? 2 : 1;
  for (let s = 0; s < count; s += 1) {
    emitOakDomeShoot(leafDraft, dome, d, s, count, outBias, sway, rng, lod0);
  }
};

/** Builds species-authentic oak trunk, spreading limbs, hidden shadow cores, and 3D V-shoots. */
export const buildOakAssembly = (
  trunkDraft: PropMeshDraft,
  leafDraft: PropMeshDraft,
  sway: CrownSwaySpec,
  rng: () => number,
  lod: FoliageLodTier,
): void => {
  emitOakTrunk(trunkDraft, sway, lod);
  if (lod === 2) {
    emitCrossedBoughFans(
      leafDraft,
      [0, 5.2, 0],
      2.75,
      2.15,
      'prop_leaf_broad',
      OAK_SHOOT_LIN,
      sway,
      0.86,
      5,
    );
    return;
  }
  if (lod === 1) {
    emitInnerShadowCore(
      trunkDraft,
      [0, 4.9, 0],
      0.95,
      0.85,
      0.95,
      'prop_leaf_broad',
      OAK_CORE_LIN,
      sway,
    );
  }
  for (let d = 0; d < OAK_DOMES.length; d += 1)
    emitOakDome(trunkDraft, leafDraft, d, sway, rng, lod);
};

const BIRCH_CLUSTERS: readonly Vec3[] = [
  [-0.95, 4.3, 0.35],
  [1.0, 4.6, -0.3],
  [0.15, 4.9, 0.9],
  [-0.25, 5.2, -0.85],
  [-1.0, 6.0, -0.2],
  [0.95, 6.4, 0.35],
  [0.08, 7.8, 0.0],
];

const emitBirchCluster = (
  trunkDraft: PropMeshDraft,
  leafDraft: PropMeshDraft,
  cIdx: number,
  sway: CrownSwaySpec,
  rng: () => number,
  lod: FoliageLodTier,
): void => {
  const c = BIRCH_CLUSTERS[cIdx]!;
  emitTaperedBranch(
    trunkDraft,
    [c[0] * 0.22, c[1] - 0.8, c[2] * 0.22],
    c,
    0.06,
    0.025,
    4,
    'prop_bark',
    BIRCH_TWIG_LIN,
    sway,
  );
  if (lod === 0)
    emitInnerShadowCore(trunkDraft, c, 0.22, 0.16, 0.22, 'prop_leaf_birch', BIRCH_CORE_LIN, sway);
  const count = lod === 0 ? 4 : cIdx >= 5 ? 2 : 1;
  for (let s = 0; s < count; s += 1) {
    const a = ((cIdx * 2.1 + (s / count) * Math.PI * 2) % (Math.PI * 2)) + (rng() - 0.5) * 0.32;
    const pitch = lerp(-0.22, 0.48, (s % 4) / 3);
    const dir = normalize3(
      [c[0] * 0.4 + Math.cos(a) * 0.86, pitch, c[2] * 0.4 + Math.sin(a) * 0.86],
      1e-4,
      [0, 1, 0],
    );
    emitArchingShoot(
      leafDraft,
      {
        anchor: add3(c, scale3(dir, lod === 0 ? -0.35 : -0.55)),
        dir,
        len: lod === 0 ? 1.7 + rng() * 0.25 : 2.35,
        width: lod === 0 ? 1.85 : 2.65,
        rollAngle: ((s & 1) === 0 ? 0.65 : -0.65) + (rng() - 0.5) * 0.3,
        vFoldRad: 0.34,
        droopM: 0.26,
        crownCenter: [0, 5.9, 0],
        role: 'prop_leaf_birch',
        tint: BIRCH_SHOOT_LIN,
        baseAo: 0.52,
      },
      sway,
      true,
    );
  }
};

const BIRCH_STEMS: readonly (readonly [Vec3, Vec3, number, number, LinearRgb | undefined])[] = [
  [[0, 0, 0], [0.08, 3.2, 0], 0.28, 0.18, BIRCH_BASE_LIN],
  [[0.08, 3.0, 0], [-0.52, 7.2, 0.16], 0.15, 0.05, undefined],
  [[0.08, 3.1, 0], [0.54, 7.6, -0.16], 0.14, 0.05, undefined],
];

const emitBirchLod2 = (
  trunkDraft: PropMeshDraft,
  leafDraft: PropMeshDraft,
  sway: CrownSwaySpec,
): void => {
  emitTaperedBranch(
    trunkDraft,
    [0, 0, 0],
    [0.06, 5.8, 0],
    0.25,
    0.1,
    4,
    'prop_bark_pale',
    BIRCH_WHITE_LIN,
    sway,
    BIRCH_BASE_LIN,
  );
  emitCrossedBoughFans(
    leafDraft,
    [0, 6.2, 0],
    2.15,
    2.75,
    'prop_leaf_birch',
    BIRCH_SHOOT_LIN,
    sway,
    0.72,
    5,
  );
};

/** Builds silver birch chalk-white V-stems, dark whip-twigs, shadow cores, and chartreuse sprays. */
export const buildBirchAssembly = (
  trunkDraft: PropMeshDraft,
  leafDraft: PropMeshDraft,
  sway: CrownSwaySpec,
  rng: () => number,
  lod: FoliageLodTier,
): void => {
  if (lod === 2) {
    emitBirchLod2(trunkDraft, leafDraft, sway);
    return;
  }
  const sides = lod === 0 ? 6 : 4;
  for (const [p0, p1, r0, r1, baseTint] of BIRCH_STEMS) {
    emitTaperedBranch(
      trunkDraft,
      p0,
      p1,
      r0,
      r1,
      sides,
      'prop_bark_pale',
      BIRCH_WHITE_LIN,
      sway,
      baseTint,
    );
  }
  if (lod === 1) {
    emitInnerShadowCore(
      trunkDraft,
      [0, 5.7, 0],
      0.52,
      0.7,
      0.52,
      'prop_leaf_birch',
      BIRCH_CORE_LIN,
      sway,
    );
  }
  for (let cIdx = 0; cIdx < BIRCH_CLUSTERS.length; cIdx += 1) {
    emitBirchCluster(trunkDraft, leafDraft, cIdx, sway, rng, lod);
  }
};
