import { clamp, lerp } from '@ashfox/internal-contracts';
import { createMulberry32 } from '../../../../math/rng';
import { add3, normalize3, scale3 } from '../../../../math/vec3';
import { srgb, toLinear } from '../../../../textures/colorSpace';
import { createVertexColorWriter } from '../../../../textures/vertexColor';
import { propRoleUvRect } from './worldAtlas';
import { TERRAIN_TILE_PX } from './worldAtlasSpec';
import {
  emitArchingShoot,
  emitCrossedBoughFans,
  emitInnerShadowCore,
  emitTaperedBranch,
} from './worldLeafDetail';
import {
  PROP_TEXELS_PER_METER,
  buildPropSwaySpec,
  crownSwayWeight,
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
const PINE_CORE_LIN = toLinear(srgb(0.09, 0.24, 0.16));
const BOXWOOD_CORE_LIN = toLinear(srgb(0.11, 0.27, 0.1));

// Compensates for terrain_base luminance normalization so tex * COLOR_0 matches species palettes.
const PINE_SHOOT_LIN = toLinear(srgb(0.47, 0.69, 0.56));
const BOXWOOD_SHOOT_LIN = toLinear(srgb(0.32, 0.58, 0.24));

const UV_SCALE_PER_M = PROP_TEXELS_PER_METER / TERRAIN_TILE_PX;

const emitConiferTrunkAndCore = (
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
    [0, lod === 0 ? 10.6 : 9.4, 0],
    0.32,
    0.045,
    sides,
    'prop_bark',
    PINE_BARK_LIN,
    sway,
  );
  const cores: readonly (readonly [number, number, number])[] =
    lod === 0
      ? [
          [3.6, 0.28, 1.05],
          [6.1, 0.22, 1.0],
          [8.3, 0.14, 0.8],
        ]
      : [[5.2, 0.42, 1.8]];
  for (const [cy, rx, ry] of cores) {
    emitInnerShadowCore(
      trunkDraft,
      [0, cy, 0],
      rx,
      ry,
      rx,
      'prop_leaf_needle',
      PINE_CORE_LIN,
      sway,
    );
  }
};

const emitWhorlBough = (
  leafDraft: PropMeshDraft,
  w: number,
  k: number,
  t: number,
  wy: number,
  boughLen: number,
  boughWid: number,
  lod0: boolean,
  sway: CrownSwaySpec,
  rng: () => number,
): void => {
  const inset = lod0 ? 0.16 : 0.32;
  const a = w * 2.39996 + (k / 3) * Math.PI * 2 + (rng() - 0.5) * 0.14;
  const pitch = lerp(lod0 ? -0.44 : -0.28, lod0 ? -0.18 : 0.15, t) + (rng() - 0.5) * 0.06;
  const sign = (k + w) % 2 === 0 ? 1 : -1;
  const roll = sign * (lod0 ? 0.36 : 0.56) + (rng() - 0.5) * 0.2;
  emitArchingShoot(
    leafDraft,
    {
      anchor: [-Math.cos(a) * inset, wy, -Math.sin(a) * inset],
      dir: normalize3([Math.cos(a), pitch, Math.sin(a)], 1e-4, [1, 0, 0]),
      len: boughLen,
      width: boughWid,
      rollAngle: roll,
      vFoldRad: 0.36,
      droopM: lerp(0.32, 0.1, t),
      crownCenter: [0, wy - 0.3, 0],
      role: 'prop_leaf_needle',
      tint: PINE_SHOOT_LIN,
      baseAo: 0.42,
    },
    sway,
    true,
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
  const wy = lerp(lod0 ? 2.05 : 2.5, lod0 ? 9.75 : 8.1, t);
  const boughLen = lerp(lod0 ? 2.9 : 3.4, lod0 ? 0.95 : 1.8, Math.pow(t, 0.82));
  const boughWid = lerp(lod0 ? 2.85 : 4.2, lod0 ? 1.2 : 2.2, Math.pow(t, 0.78));
  for (let k = 0; k < 3; k += 1) {
    emitWhorlBough(leafDraft, w, k, t, wy, boughLen, boughWid, lod0, sway, rng);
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
      [0, 8.8, 0],
      0.36,
      0.06,
      4,
      'prop_bark',
      PINE_BARK_LIN,
      sway,
    );
    emitCrossedBoughFans(
      leafDraft,
      [0, 6.2, 0],
      2.55,
      4.6,
      'prop_leaf_needle',
      PINE_SHOOT_LIN,
      sway,
      0.12,
      5,
    );
    return;
  }
  emitConiferTrunkAndCore(trunkDraft, sway, lod);
  const whorls = lod === 0 ? 10 : 3;
  for (let w = 0; w < whorls; w += 1) emitConiferWhorl(leafDraft, w, whorls, sway, rng, lod);
  if (lod !== 0) return;
  for (const s of [0, 1]) {
    const a = s * Math.PI * 0.5;
    emitArchingShoot(
      leafDraft,
      {
        anchor: [0, 9.4, 0],
        dir: [Math.cos(a) * 0.14, 1, Math.sin(a) * 0.14],
        len: 1.7,
        width: 1.05,
        rollAngle: a,
        vFoldRad: 0.36,
        droopM: 0,
        crownCenter: [0, 9.2, 0],
        role: 'prop_leaf_needle',
        tint: PINE_SHOOT_LIN,
        baseAo: 0.65,
      },
      sway,
      true,
    );
  }
};

const emitRecessedHedgeCoreFace = (
  draft: PropMeshDraft,
  bc: Vec3,
  d: Vec3,
  uA: Vec3,
  vA: Vec3,
  sway: CrownSwaySpec,
): void => {
  const c = add3(bc, scale3(d, 0.32));
  const half = 0.34;
  const p0 = add3(add3(c, scale3(uA, -half)), scale3(vA, -half));
  const p1 = add3(add3(c, scale3(uA, half)), scale3(vA, -half));
  const p2 = add3(add3(c, scale3(uA, half)), scale3(vA, half));
  const p3 = add3(add3(c, scale3(uA, -half)), scale3(vA, half));
  const [u0, v0, u1, v1] = propRoleUvRect('prop_leaf_frond');
  const [du, dv] = [u1 - u0, v1 - v0];
  const span = clamp(half * 2 * UV_SCALE_PER_M, 0.1, 0.85);
  const base = draft.positions.length / 3;
  const pts: readonly [Vec3, number, number][] = [
    [p0, 0.07, 0.07],
    [p1, 0.07 + span, 0.07],
    [p2, 0.07 + span, 0.07 + span],
    [p3, 0.07, 0.07 + span],
  ];
  for (const [pt, lu, lv] of pts) {
    draft.positions.push(pt[0], pt[1], pt[2]);
    draft.normals.push(d[0], d[1], d[2]);
    draft.uvs.push(u0 + du * lu, v0 + dv * lv);
    if (draft.uv1) draft.uv1.push(sway.packedUv1X, crownSwayWeight(pt[0], pt[1], pt[2], sway));
    draft.colors.corner(BOXWOOD_CORE_LIN, 0.72);
  }
  draft.indices.push(base, base + 1, base + 2, base, base + 2, base + 3);
};

const emitHedgeFaceShoots = (
  leafDraft: PropMeshDraft,
  bc: Vec3,
  d: Vec3,
  uA: Vec3,
  vA: Vec3,
  sway: CrownSwaySpec,
  rng: () => number,
  lod: FoliageLodTier,
): void => {
  const isTop = d[1] > 0.5;
  const offsets: readonly (readonly [number, number])[] =
    lod === 0
      ? [
          [-0.24, -0.18],
          [0.24, -0.18],
          [0.0, 0.16],
        ]
      : [[0, 0]];
  for (let i = 0; i < offsets.length; i += 1) {
    const [uOff, vOff] = offsets[i]!;
    const baseDepth = isTop ? 0.22 : 0.1;
    const anchor = add3(add3(add3(bc, scale3(d, baseDepth)), scale3(uA, uOff)), scale3(vA, vOff));
    const yTilt = vOff < 0 ? 0.12 : 0.72;
    const dir = isTop
      ? normalize3(add3(add3(d, scale3(uA, uOff * 0.7)), scale3(vA, vOff * 0.7)), 1e-4, d)
      : normalize3(
          [
            d[0] * 0.65 + uA[0] * uOff * 0.45 + (rng() - 0.5) * 0.16,
            yTilt,
            d[2] * 0.65 + uA[2] * uOff * 0.45 + (rng() - 0.5) * 0.16,
          ],
          1e-4,
          d,
        );
    emitArchingShoot(
      leafDraft,
      {
        anchor,
        dir,
        len: isTop ? 0.34 : 0.54,
        width: lod === 0 ? 0.92 : 1.15,
        rollAngle: (rng() - 0.5) * 0.45,
        vFoldRad: 0.32,
        droopM: 0.03,
        crownCenter: bc,
        role: 'prop_leaf_frond',
        tint: BOXWOOD_SHOOT_LIN,
        baseAo: 0.74,
      },
      sway,
      true,
    );
  }
};

const HEDGE_FACES: readonly (readonly [Vec3, Vec3, Vec3])[] = [
  [
    [1, 0, 0],
    [0, 1, 0],
    [0, 0, 1],
  ],
  [
    [-1, 0, 0],
    [0, 1, 0],
    [0, 0, -1],
  ],
  [
    [0, 1, 0],
    [1, 0, 0],
    [0, 0, -1],
  ],
  [
    [0, 0, 1],
    [1, 0, 0],
    [0, 1, 0],
  ],
  [
    [0, 0, -1],
    [-1, 0, 0],
    [0, 1, 0],
  ],
];

export const buildHedgeAssembly = (
  trunkDraft: PropMeshDraft,
  leafDraft: PropMeshDraft,
  sway: CrownSwaySpec,
  rng: () => number,
  lod: FoliageLodTier,
): void => {
  for (const bx of [-1, 0, 1]) {
    emitTaperedBranch(
      trunkDraft,
      [bx, 0, 0],
      [bx, 0.24, 0],
      0.1,
      0.07,
      4,
      'prop_bark',
      OAK_BARK_LIN,
      sway,
    );
  }
  if (lod === 2) {
    emitCrossedBoughFans(
      leafDraft,
      [0, 0.5, 0],
      1.48,
      0.5,
      'prop_leaf_frond',
      BOXWOOD_SHOOT_LIN,
      sway,
      0.96,
      5,
    );
    return;
  }
  const blocks: readonly Vec3[] = [
    [-1, 0, 0],
    [0, 0, 0],
    [1, 0, 0],
  ];
  const occ = new Set(blocks.map(([x, y, z]) => `${x},${y},${z}`));
  for (const [bx, by, bz] of blocks) {
    const bc: Vec3 = [bx, by + 0.5, bz];
    for (const [d, uA, vA] of HEDGE_FACES) {
      if (occ.has(`${bx + d[0]},${by + d[1]},${bz + d[2]}`)) continue;
      emitRecessedHedgeCoreFace(trunkDraft, bc, d, uA, vA, sway);
      if (lod === 1 && d[0] !== 0) continue;
      emitHedgeFaceShoots(leafDraft, bc, d, uA, vA, sway, rng, lod);
    }
  }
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

/** Builds branch-radiating grounded trunk/core (`world_scatter`) and 3D V-shoot shell (`world_leaf_block`). */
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
