import { lerp } from '@ashfox/internal-contracts';
import { createMulberry32 } from '../../../../math/rng';
import { normalize3 } from '../../../../math/vec3';
import { srgb, toLinear } from '../../../../textures/colorSpace';
import { createVertexColorWriter } from '../../../../textures/vertexColor';
import { emitArchingShoot, emitCrossedBoughFans, emitTaperedBranch } from './worldLeafDetail';
import {
  buildPropSwaySpec,
  type CrownSwaySpec,
  type PropFoliageGeometry,
  type PropMeshDraft,
  type Vec3,
} from './worldPropGrid';
import { buildPalmAssembly, buildShrubAssembly, type FoliageVariant } from './worldPropShapes';
import {
  OAK_BARK_LIN,
  buildBirchAssembly,
  buildOakAssembly,
  type FoliageLodTier,
} from './worldPropTrees';

export type { FoliageLodTier };

const PINE_BARK_LIN = toLinear(srgb(0.36, 0.21, 0.14));
const PINE_ARM_LIN = toLinear(srgb(0.24, 0.14, 0.09));
// Near-white species-harmonized vertex tints (shoot_base.png carries true species albedo).
const PINE_SHOOT_LIN = toLinear(srgb(0.92, 1.0, 0.96));
const BOXWOOD_SHOOT_LIN = toLinear(srgb(0.92, 1.0, 0.9));

const GOLDEN_ANGLE = 2.3999632;

const emitConiferTrunkAndArms = (
  trunkDraft: PropMeshDraft,
  sway: CrownSwaySpec,
  lod: FoliageLodTier,
): void => {
  const sides = lod === 0 ? 6 : 4;
  emitTaperedBranch(
    trunkDraft,
    [0, 0, 0],
    [0, 0.7, 0],
    0.44,
    0.32,
    sides,
    'prop_bark',
    PINE_BARK_LIN,
    sway,
  );
  emitTaperedBranch(
    trunkDraft,
    [0, 0.7, 0],
    [0, lod === 0 ? 10.6 : 9.8, 0],
    0.32,
    0.045,
    sides,
    'prop_bark',
    PINE_BARK_LIN,
    sway,
  );
  if (lod !== 0) return;
  const armTiers: readonly (readonly [number, number, number])[] = [
    [2.3, 1.35, 5],
    [4.4, 1.1, 4],
    [6.6, 0.78, 4],
  ];
  for (let ti = 0; ti < armTiers.length; ti += 1) {
    const [ay, armLen, count] = armTiers[ti]!;
    for (let k = 0; k < count; k += 1) {
      const a = ti * GOLDEN_ANGLE + (k / count) * Math.PI * 2;
      emitTaperedBranch(
        trunkDraft,
        [0, ay, 0],
        [Math.cos(a) * armLen, ay - 0.32, Math.sin(a) * armLen],
        0.075,
        0.024,
        4,
        'prop_bark',
        PINE_ARM_LIN,
        sway,
      );
    }
  }
};

const emitWhorlBough = (
  leafDraft: PropMeshDraft,
  w: number,
  k: number,
  perWhorl: number,
  t: number,
  wy: number,
  boughLen: number,
  boughWid: number,
  lod0: boolean,
  sway: CrownSwaySpec,
  rng: () => number,
): void => {
  const inset = lod0 ? 0.14 : 0.22;
  const a = w * GOLDEN_ANGLE + (k / perWhorl) * Math.PI * 2 + (rng() - 0.5) * 0.16;
  const pitch = lerp(lod0 ? -0.34 : -0.26, lod0 ? -0.06 : 0.04, t) + (rng() - 0.5) * 0.06;
  const sign = (k + w) % 2 === 0 ? 1 : -1;
  const roll = sign * (lod0 ? 0.24 : 0.34) + (rng() - 0.5) * 0.16;
  emitArchingShoot(
    leafDraft,
    {
      anchor: [-Math.cos(a) * inset, wy, -Math.sin(a) * inset],
      dir: normalize3([Math.cos(a), pitch, Math.sin(a)], 1e-4, [1, 0, 0]),
      len: boughLen,
      width: boughWid,
      rollAngle: roll,
      vFoldRad: 0.34,
      droopM: lerp(0.56, 0.16, t),
      tipLiftM: lod0 ? lerp(0.26, 0.08, t) : 0,
      crownCenter: [0, wy - 0.25, 0],
      species: 'conifer',
      tint: PINE_SHOOT_LIN,
      baseAo: 0.44,
    },
    sway,
    !lod0,
  );
};

const emitConiferWhorl = (
  leafDraft: PropMeshDraft,
  w: number,
  whorls: number,
  sway: CrownSwaySpec,
  rng: () => number,
  lod: FoliageLodTier,
): void => {
  const lod0 = lod === 0;
  const t = w / Math.max(1, whorls - 1);
  const wy = lerp(lod0 ? 2.1 : 2.3, lod0 ? 9.65 : 9.2, t);
  const boughLen = lerp(lod0 ? 2.95 : 3.15, lod0 ? 0.95 : 1.25, Math.pow(t, 0.84));
  const boughWid = lerp(lod0 ? 2.15 : 2.75, lod0 ? 0.98 : 1.35, Math.pow(t, 0.78));
  const perWhorl = lod0 ? (w < 3 ? 8 : w < 6 ? 7 : 6) : w < 3 ? 5 : 4;
  for (let k = 0; k < perWhorl; k += 1) {
    emitWhorlBough(leafDraft, w, k, perWhorl, t, wy, boughLen, boughWid, lod0, sway, rng);
  }
};

const emitConiferSpire = (
  leafDraft: PropMeshDraft,
  sway: CrownSwaySpec,
  lod: FoliageLodTier,
): void => {
  const count = lod === 0 ? 4 : 2;
  for (let s = 0; s < count; s += 1) {
    const a = (s / count) * Math.PI * 2 + 0.35;
    emitArchingShoot(
      leafDraft,
      {
        anchor: [0, 9.35, 0],
        dir: normalize3([Math.cos(a) * 0.22, 1, Math.sin(a) * 0.22], 1e-4, [0, 1, 0]),
        len: 1.85,
        width: 1.05,
        rollAngle: a * 0.5,
        vFoldRad: 0.34,
        droopM: 0.04,
        crownCenter: [0, 9.2, 0],
        species: 'conifer',
        tint: PINE_SHOOT_LIN,
        baseAo: 0.62,
      },
      sway,
      true,
    );
  }
};

export const buildConiferAssembly = (
  trunkDraft: PropMeshDraft,
  leafDraft: PropMeshDraft,
  sway: CrownSwaySpec,
  rng: () => number,
  lod: FoliageLodTier,
): void => {
  if (lod === 2) {
    emitTaperedBranch(
      trunkDraft,
      [0, 0, 0],
      [0, 9.0, 0],
      0.36,
      0.06,
      4,
      'prop_bark',
      PINE_BARK_LIN,
      sway,
    );
    emitCrossedBoughFans(
      leafDraft,
      [0, 6.4, 0],
      2.65,
      4.5,
      'conifer',
      PINE_SHOOT_LIN,
      sway,
      0.12,
      6,
    );
    return;
  }
  emitConiferTrunkAndArms(trunkDraft, sway, lod);
  const whorls = lod === 0 ? 8 : 5;
  for (let w = 0; w < whorls; w += 1) emitConiferWhorl(leafDraft, w, whorls, sway, rng, lod);
  emitConiferSpire(leafDraft, sway, lod);
};

const emitHedgeWoodyCore = (
  trunkDraft: PropMeshDraft,
  sway: CrownSwaySpec,
  lod0: boolean,
): void => {
  for (const bx of [-1, 0, 1]) {
    emitTaperedBranch(
      trunkDraft,
      [bx, 0, 0],
      [bx, 0.46, 0],
      0.09,
      0.045,
      4,
      'prop_bark',
      OAK_BARK_LIN,
      sway,
    );
    if (!lod0) continue;
    emitTaperedBranch(
      trunkDraft,
      [bx, 0.24, 0],
      [bx + 0.22, 0.58, 0.16],
      0.045,
      0.02,
      4,
      'prop_bark',
      OAK_BARK_LIN,
      sway,
    );
    emitTaperedBranch(
      trunkDraft,
      [bx, 0.26, 0],
      [bx - 0.2, 0.56, -0.16],
      0.045,
      0.02,
      4,
      'prop_bark',
      OAK_BARK_LIN,
      sway,
    );
  }
};

const HEDGE_SIDE_ROWS = [
  { anchorY: 0.34, pitch: 0.08, rollSign: 0.38, lenLod0: 0.66, droopM: 0.1 },
  { anchorY: 0.52, pitch: 0.42, rollSign: -0.38, lenLod0: 0.58, droopM: 0.04 },
] as const;

const emitHedgeSideSprays = (
  leafDraft: PropMeshDraft,
  bx: number,
  center: Vec3,
  sway: CrownSwaySpec,
  rng: () => number,
  lod0: boolean,
): void => {
  const sideCount = lod0 ? 8 : 4;
  const width = lod0 ? 0.86 : 1.05;
  for (let k = 0; k < sideCount; k += 1) {
    const a = (k / sideCount) * Math.PI * 2 + bx * 0.65 + (rng() - 0.5) * 0.25;
    const row = HEDGE_SIDE_ROWS[k & 1]!;
    emitArchingShoot(
      leafDraft,
      {
        anchor: [bx + Math.cos(a) * 0.06, row.anchorY, Math.sin(a) * 0.06],
        dir: normalize3([Math.cos(a), row.pitch, Math.sin(a)], 1e-4, [0, 1, 0]),
        len: lod0 ? row.lenLod0 : 0.72,
        width,
        rollAngle: row.rollSign + (rng() - 0.5) * 0.26,
        vFoldRad: 0.34,
        droopM: row.droopM,
        crownCenter: center,
        species: 'boxwood',
        tint: BOXWOOD_SHOOT_LIN,
        baseAo: 0.74,
      },
      sway,
      true,
    );
  }
};

const emitHedgeTopSprays = (
  leafDraft: PropMeshDraft,
  bx: number,
  center: Vec3,
  sway: CrownSwaySpec,
  rng: () => number,
  lod0: boolean,
): void => {
  const topCount = lod0 ? 4 : 2;
  for (let k = 0; k < topCount; k += 1) {
    const a = (k / topCount) * Math.PI * 2 + 0.4 + bx * 0.5;
    emitArchingShoot(
      leafDraft,
      {
        anchor: [bx + Math.cos(a) * 0.14, 0.56, Math.sin(a) * 0.14],
        dir: normalize3([Math.cos(a) * 0.55, 0.85, Math.sin(a) * 0.55], 1e-4, [0, 1, 0]),
        len: lod0 ? 0.5 : 0.56,
        width: lod0 ? 0.84 : 1.0,
        rollAngle: (rng() - 0.5) * 0.5,
        vFoldRad: 0.32,
        droopM: 0.03,
        crownCenter: center,
        species: 'boxwood',
        tint: BOXWOOD_SHOOT_LIN,
        baseAo: 0.76,
      },
      sway,
      true,
    );
  }
};

const emitHedgeSegmentSprays = (
  leafDraft: PropMeshDraft,
  bx: number,
  sway: CrownSwaySpec,
  rng: () => number,
  lod0: boolean,
): void => {
  const center: Vec3 = [bx, 0.52, 0];
  emitHedgeSideSprays(leafDraft, bx, center, sway, rng, lod0);
  emitHedgeTopSprays(leafDraft, bx, center, sway, rng, lod0);
};

export const buildHedgeAssembly = (
  trunkDraft: PropMeshDraft,
  leafDraft: PropMeshDraft,
  sway: CrownSwaySpec,
  rng: () => number,
  lod: FoliageLodTier,
): void => {
  emitHedgeWoodyCore(trunkDraft, sway, lod === 0);
  if (lod === 2) {
    emitCrossedBoughFans(
      leafDraft,
      [0, 0.52, 0],
      1.52,
      0.52,
      'boxwood',
      BOXWOOD_SHOOT_LIN,
      sway,
      0.94,
      6,
    );
    return;
  }
  for (const bx of [-1, 0, 1]) emitHedgeSegmentSprays(leafDraft, bx, sway, rng, lod === 0);
};

const FOLIAGE_SWAY_BOUNDS: Readonly<Record<FoliageVariant, readonly [number, number, number]>> = {
  oak: [7.4, 3.2, 2.1],
  birch: [9.0, 2.4, 2.8],
  conifer: [11.2, 2.9, 1.6],
  palm: [10.6, 3.6, 6.2],
  shrub: [1.1, 0.85, 0],
  hedge: [1.05, 1.6, 0],
};

const createSwayDraft = (): PropMeshDraft => ({
  positions: [],
  normals: [],
  uvs: [],
  uv1: [],
  indices: [],
  colors: createVertexColorWriter(4),
});

/** Builds branch-radiating grounded trunk/limbs (`world_scatter`) and 3D V-shoot shell (`world_leaf_block`). */
export const buildSpeciesFoliageMeshes = (
  variant: FoliageVariant,
  berries: boolean,
  seed: number,
  lod: FoliageLodTier,
): { readonly trunkDraft: PropMeshDraft; readonly leafBlocks: PropFoliageGeometry } => {
  const [maxY, maxR, pivotY] = FOLIAGE_SWAY_BOUNDS[variant];
  const sway = buildPropSwaySpec(maxY, maxR, pivotY, seed);
  const rng = createMulberry32(seed ^ 0x9e3779b9);
  const trunkDraft = createSwayDraft();
  const leafDraft = createSwayDraft();
  switch (variant) {
    case 'oak':
      buildOakAssembly(trunkDraft, leafDraft, sway, rng, lod);
      break;
    case 'birch':
      buildBirchAssembly(trunkDraft, leafDraft, sway, rng, lod);
      break;
    case 'conifer':
      buildConiferAssembly(trunkDraft, leafDraft, sway, rng, lod);
      break;
    case 'palm':
      buildPalmAssembly(trunkDraft, leafDraft, sway, rng, lod);
      break;
    case 'shrub':
      buildShrubAssembly(trunkDraft, leafDraft, sway, rng, berries, lod);
      break;
    case 'hedge':
      buildHedgeAssembly(trunkDraft, leafDraft, sway, rng, lod);
      break;
  }
  return {
    trunkDraft,
    leafBlocks: {
      positions: leafDraft.positions,
      normals: leafDraft.normals,
      uvs: leafDraft.uvs,
      uv1: leafDraft.uv1!,
      colors: leafDraft.colors.finish(),
      indices: leafDraft.indices,
    },
  };
};
