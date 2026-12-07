import { clamp, lerp } from '@ashfox/internal-contracts';
import { add3, cross3, normalize3, scale3, sub3 } from '../../../../math/vec3';
import type { LinearRgb } from '../../../../textures/colorSpace';
import type { ShootSpecies } from '../../../../textures/procedural/shootAtlas';
import { propRoleUvRect } from './worldAtlas';
import { TERRAIN_TILE_PX } from './worldAtlasSpec';
import type { PropSurfaceRole } from './worldAtlasPbr';
import {
  PROP_TEXELS_PER_METER,
  crownSwayWeight,
  trunkSwayWeight,
  type CrownSwaySpec,
  type PropMeshDraft,
  type Vec3,
} from './worldPropGrid';
import { shootQuadrantUvRect } from './worldShootTex';

export interface ShootSpec {
  readonly anchor: Vec3;
  readonly dir: Vec3;
  readonly len: number;
  readonly width: number;
  readonly rollAngle: number;
  readonly vFoldRad: number;
  readonly droopM: number;
  readonly tipLiftM?: number;
  readonly crownCenter: Vec3;
  readonly species: ShootSpecies;
  readonly tint: LinearRgb;
  readonly baseAo: number;
}

const UV_SCALE_PER_M = PROP_TEXELS_PER_METER / TERRAIN_TILE_PX;

const crownOutwardNormal = (p: Vec3, crownCenter: Vec3): Vec3 => {
  const rad = normalize3(sub3(p, crownCenter), 1e-4, [0, 1, 0]);
  return normalize3([rad[0] * 0.85, rad[1] * 0.85 + 0.25, rad[2] * 0.85], 1e-4, [0, 1, 0]);
};

/** Emits a separate-vertex dual-wound FrontSide quad bound to the 512px botanical shoot atlas. */
export const emitDualWoundShootQuad = (
  draft: PropMeshDraft,
  pts: readonly [Vec3, Vec3, Vec3, Vec3],
  uvs: readonly [
    readonly [number, number],
    readonly [number, number],
    readonly [number, number],
    readonly [number, number],
  ],
  aos: readonly [number, number, number, number],
  crownCenter: Vec3,
  species: ShootSpecies,
  tint: LinearRgb,
  sway: CrownSwaySpec,
): void => {
  const [u0, v0, u1, v1] = shootQuadrantUvRect(species);
  const [du, dv] = [u1 - u0, v1 - v0];
  const normals = pts.map((p) => crownOutwardNormal(p, crownCenter));
  for (const order of [
    [0, 1, 2, 3],
    [0, 3, 2, 1],
  ] as const) {
    const base = draft.positions.length / 3;
    for (const idx of order) {
      const p = pts[idx]!;
      const n = normals[idx]!;
      const [lu, lv] = uvs[idx]!;
      draft.positions.push(p[0], p[1], p[2]);
      draft.normals.push(n[0], n[1], n[2]);
      draft.uvs.push(u0 + du * lu, v0 + dv * lv);
      if (draft.uv1) draft.uv1.push(sway.packedUv1X, crownSwayWeight(p[0], p[1], p[2], sway));
      draft.colors.corner(tint, aos[idx]!);
    }
    draft.indices.push(base, base + 1, base + 2, base, base + 2, base + 3);
  }
};

const shootFrame = (spec: ShootSpec) => {
  const fwd = normalize3(spec.dir, 1e-4, [0, 1, 0]);
  const upRef: Vec3 = Math.abs(fwd[1]) > 0.92 ? [1, 0, 0] : [0, 1, 0];
  const side = normalize3(cross3(fwd, upRef), 1e-4, [1, 0, 0]);
  const up = cross3(side, fwd);
  const [cr, sr] = [Math.cos(spec.rollAngle), Math.sin(spec.rollAngle)];
  return {
    fwd,
    rSide: add3(scale3(side, cr), scale3(up, sr)),
    rUp: add3(scale3(up, cr), scale3(side, -sr)),
  };
};

const wingOffset = (
  origin: Vec3,
  rSide: Vec3,
  rUp: Vec3,
  span: number,
  lift: number,
  sMul: number,
  uMul: number,
): Vec3 => add3(add3(origin, scale3(rSide, span * sMul)), scale3(rUp, lift * uMul));

type QuadUvs = readonly [
  readonly [number, number],
  readonly [number, number],
  readonly [number, number],
  readonly [number, number],
];

const emitWingQuads = (
  draft: PropMeshDraft,
  spec: ShootSpec,
  sway: CrownSwaySpec,
  quads: readonly (readonly [
    readonly [Vec3, Vec3, Vec3, Vec3],
    QuadUvs,
    readonly [number, number, number, number],
  ])[],
): void => {
  for (const [pts, uvs, aos] of quads) {
    emitDualWoundShootQuad(draft, pts, uvs, aos, spec.crownCenter, spec.species, spec.tint, sway);
  }
};

// prettier-ignore
const SIMPLE_LEFT_UV: QuadUvs = [[0.5, 0.98], [0.5, 0.02], [0.06, 0.02], [0.12, 0.98]];
// prettier-ignore
const SIMPLE_RIGHT_UV: QuadUvs = [[0.5, 0.98], [0.88, 0.98], [0.94, 0.02], [0.5, 0.02]];
// prettier-ignore
const FULL_BASE_L_UV: QuadUvs = [[0.5, 0.98], [0.5, 0.48], [0.02, 0.48], [0.14, 0.98]];
// prettier-ignore
const FULL_TIP_L_UV: QuadUvs = [[0.5, 0.48], [0.5, 0.02], [0.08, 0.02], [0.02, 0.48]];
// prettier-ignore
const FULL_BASE_R_UV: QuadUvs = [[0.5, 0.98], [0.86, 0.98], [0.98, 0.48], [0.5, 0.48]];
// prettier-ignore
const FULL_TIP_R_UV: QuadUvs = [[0.5, 0.48], [0.98, 0.48], [0.92, 0.02], [0.5, 0.02]];

const emitFullShoot = (
  draft: PropMeshDraft,
  spec: ShootSpec,
  sway: CrownSwaySpec,
  pts: readonly [Vec3, Vec3, Vec3, Vec3, Vec3, Vec3, Vec3, Vec3],
): void => {
  const [tip, leftBase, rightBase, leftTip, rightTip, mid, leftMid, rightMid] = pts;
  const midAo = lerp(spec.baseAo, 1.0, 0.58);
  emitWingQuads(draft, spec, sway, [
    [
      [spec.anchor, mid, leftMid, leftBase],
      FULL_BASE_L_UV,
      [spec.baseAo, midAo, midAo, spec.baseAo],
    ],
    [[mid, tip, leftTip, leftMid], FULL_TIP_L_UV, [midAo, 1.0, 1.0, midAo]],
    [
      [spec.anchor, rightBase, rightMid, mid],
      FULL_BASE_R_UV,
      [spec.baseAo, spec.baseAo, midAo, midAo],
    ],
    [[mid, rightMid, rightTip, tip], FULL_TIP_R_UV, [midAo, midAo, 1.0, 1.0]],
  ]);
};

/** Emits a 3D V-folded arching leafy shoot with optional mid-droop & sunlit tip upturn. */
export const emitArchingShoot = (
  draft: PropMeshDraft,
  spec: ShootSpec,
  sway: CrownSwaySpec,
  simplified = false,
): void => {
  const { fwd, rSide, rUp } = shootFrame(spec);
  const tipLift = spec.tipLiftM ?? 0;
  const tip: Vec3 = [
    spec.anchor[0] + fwd[0] * spec.len,
    spec.anchor[1] + fwd[1] * spec.len - spec.droopM + tipLift,
    spec.anchor[2] + fwd[2] * spec.len,
  ];
  const hw = spec.width * 0.5;
  const [lift, span] = [Math.sin(spec.vFoldRad) * hw, Math.cos(spec.vFoldRad) * hw];
  const [leftBase, rightBase] = [
    wingOffset(spec.anchor, rSide, rUp, span, lift, -0.44, 0.35),
    wingOffset(spec.anchor, rSide, rUp, span, lift, 0.44, 0.35),
  ];
  const [leftTip, rightTip] = [
    wingOffset(tip, rSide, rUp, span, lift, -0.74, 0.55),
    wingOffset(tip, rSide, rUp, span, lift, 0.74, 0.55),
  ];
  if (simplified) {
    emitWingQuads(draft, spec, sway, [
      [[spec.anchor, tip, leftTip, leftBase], SIMPLE_LEFT_UV, [spec.baseAo, 1.0, 1.0, spec.baseAo]],
      [
        [spec.anchor, rightBase, rightTip, tip],
        SIMPLE_RIGHT_UV,
        [spec.baseAo, spec.baseAo, 1.0, 1.0],
      ],
    ]);
    return;
  }
  const midDroop = tipLift > 0 ? spec.droopM * 0.78 : spec.droopM * 0.38;
  const mid: Vec3 = [
    spec.anchor[0] + fwd[0] * spec.len * 0.52,
    spec.anchor[1] + fwd[1] * spec.len * 0.52 - midDroop,
    spec.anchor[2] + fwd[2] * spec.len * 0.52,
  ];
  emitFullShoot(draft, spec, sway, [
    tip,
    leftBase,
    rightBase,
    leftTip,
    rightTip,
    mid,
    wingOffset(mid, rSide, rUp, span, lift, -1.0, 1.0),
    wingOffset(mid, rSide, rUp, span, lift, 1.0, 1.0),
  ]);
};

/** Emits lean crossed conical/dome bough fans for LOD2 (`16-24` tris, 0 shadow cost). */
export const emitCrossedBoughFans = (
  leafDraft: PropMeshDraft,
  center: Vec3,
  rx: number,
  ry: number,
  species: ShootSpecies,
  tint: LinearRgb,
  sway: CrownSwaySpec,
  taperTop = 0.82,
  count = 6,
): void => {
  const [cx, cy, cz] = center;
  for (let i = 0; i < count; i += 1) {
    const a = (i / count) * Math.PI;
    const [ca, sa] = [Math.cos(a), Math.sin(a)];
    emitDualWoundShootQuad(
      leafDraft,
      [
        [cx - ca * rx, cy - ry, cz - sa * rx],
        [cx + ca * rx, cy - ry, cz + sa * rx],
        [cx + ca * rx * taperTop, cy + ry, cz + sa * rx * taperTop],
        [cx - ca * rx * taperTop, cy + ry, cz - sa * rx * taperTop],
      ],
      [
        [0.05, 0.97],
        [0.95, 0.97],
        [0.9, 0.03],
        [0.1, 0.03],
      ],
      [0.64, 0.64, 1.0, 1.0],
      center,
      species,
      tint,
      sway,
    );
  }
};

const emitBranchSegment = (
  draft: PropMeshDraft,
  p0: Vec3,
  p1: Vec3,
  r0: number,
  r1: number,
  sides: number,
  role: PropSurfaceRole,
  tint0: LinearRgb,
  tint1: LinearRgb,
  sway: CrownSwaySpec,
): void => {
  const axis = normalize3(sub3(p1, p0), 1e-4, [0, 1, 0]);
  const ref: Vec3 = Math.abs(axis[1]) > 0.9 ? [1, 0, 0] : [0, 1, 0];
  const uAxis = normalize3(cross3(axis, ref), 1e-4, [1, 0, 0]);
  const vAxis = cross3(axis, uAxis);
  const segLen = Math.hypot(p1[0] - p0[0], p1[1] - p0[1], p1[2] - p0[2]);
  const [u0, v0, u1, v1] = propRoleUvRect(role);
  const [du, dv] = [u1 - u0, v1 - v0];
  const dvLocal = clamp(segLen * UV_SCALE_PER_M, 0.015, 0.92);
  const vTop = 0.96 - dvLocal;
  for (let i = 0; i < sides; i += 1) {
    const [a0, a1] = [(i / sides) * Math.PI * 2, ((i + 1) / sides) * Math.PI * 2];
    const n0 = add3(scale3(uAxis, Math.cos(a0)), scale3(vAxis, Math.sin(a0)));
    const n1 = add3(scale3(uAxis, Math.cos(a1)), scale3(vAxis, Math.sin(a1)));
    const raw00 = add3(p0, scale3(n0, r0));
    const raw10 = add3(p0, scale3(n1, r0));
    const q00: Vec3 = p0[1] <= 1e-4 ? [raw00[0], 0, raw00[2]] : raw00;
    const q10: Vec3 = p0[1] <= 1e-4 ? [raw10[0], 0, raw10[2]] : raw10;
    const [q11, q01] = [add3(p1, scale3(n1, r1)), add3(p1, scale3(n0, r1))];
    const chord = Math.hypot(q10[0] - q00[0], q10[1] - q00[1], q10[2] - q00[2]);
    const duLocal = clamp(chord * UV_SCALE_PER_M, 0.015, 0.9);
    const [lu0, lu1] = (i & 1) === 0 ? [0.05, 0.05 + duLocal] : [0.05 + duLocal, 0.05];
    const base = draft.positions.length / 3;
    const verts: readonly [Vec3, Vec3, number, number, LinearRgb][] = [
      [q00, n0, lu0, 0.96, tint0],
      [q10, n1, lu1, 0.96, tint0],
      [q11, n1, lu1, vTop, tint1],
      [q01, n0, lu0, vTop, tint1],
    ];
    for (const [pt, nm, lu, lv, col] of verts) {
      draft.positions.push(pt[0], pt[1], pt[2]);
      draft.normals.push(nm[0], nm[1], nm[2]);
      draft.uvs.push(u0 + du * lu, v0 + dv * lv);
      if (draft.uv1) draft.uv1.push(sway.packedUv1X, trunkSwayWeight(pt[0], pt[1], pt[2], sway));
      draft.colors.corner(col, 1.0);
    }
    draft.indices.push(base, base + 1, base + 2, base, base + 2, base + 3);
  }
};

/** Emits a grounded, UV-calibrated tapered wooden trunk/limb into the opaque `world_scatter` draft. */
export const emitTaperedBranch = (
  draft: PropMeshDraft,
  p0: Vec3,
  p1: Vec3,
  r0: number,
  r1: number,
  sides: number,
  role: PropSurfaceRole,
  tint: LinearRgb,
  sway: CrownSwaySpec,
  baseDarkTint?: LinearRgb,
): void => {
  const len = Math.hypot(p1[0] - p0[0], p1[1] - p0[1], p1[2] - p0[2]);
  const steps = Math.max(1, Math.ceil(len / 1.55));
  for (let s = 0; s < steps; s += 1) {
    const [t0, t1] = [s / steps, (s + 1) / steps];
    const a: Vec3 = [lerp(p0[0], p1[0], t0), lerp(p0[1], p1[1], t0), lerp(p0[2], p1[2], t0)];
    const b: Vec3 = [lerp(p0[0], p1[0], t1), lerp(p0[1], p1[1], t1), lerp(p0[2], p1[2], t1)];
    const col0 = baseDarkTint && s === 0 ? baseDarkTint : tint;
    emitBranchSegment(
      draft,
      a,
      b,
      lerp(r0, r1, t0),
      lerp(r0, r1, t1),
      sides,
      role,
      col0,
      tint,
      sway,
    );
  }
};

const OCTA_TRIS: readonly (readonly [number, number, number])[] = [
  [2, 4, 0],
  [2, 1, 4],
  [2, 5, 1],
  [2, 0, 5],
  [3, 0, 4],
  [3, 4, 1],
  [3, 1, 5],
  [3, 5, 0],
];

/** Emits a compact faceted opaque accent (8 tris, e.g. shrub berry cluster). */
export const emitInnerShadowCore = (
  draft: PropMeshDraft,
  center: Vec3,
  rx: number,
  ry: number,
  rz: number,
  role: PropSurfaceRole,
  tint: LinearRgb,
  sway: CrownSwaySpec,
): void => {
  const [cx, cy, cz] = center;
  const pts: readonly Vec3[] = [
    [cx + rx, cy, cz],
    [cx - rx, cy, cz],
    [cx, cy + ry, cz],
    [cx, cy - ry, cz],
    [cx, cy, cz + rz],
    [cx, cy, cz - rz],
  ];
  const [u0, v0, u1, v1] = propRoleUvRect(role);
  const [du, dv] = [u1 - u0, v1 - v0];
  for (const [ia, ib, ic] of OCTA_TRIS) {
    const [pa, pb, pc] = [pts[ia]!, pts[ib]!, pts[ic]!];
    const n = normalize3(cross3(sub3(pb, pa), sub3(pc, pa)), 1e-4, [0, 1, 0]);
    const e1 = clamp(
      Math.hypot(pb[0] - pa[0], pb[1] - pa[1], pb[2] - pa[2]) * UV_SCALE_PER_M,
      0.015,
      0.72,
    );
    const e2 = clamp(
      Math.hypot(pc[0] - pa[0], pc[1] - pa[1], pc[2] - pa[2]) * UV_SCALE_PER_M,
      0.015,
      0.72,
    );
    const base = draft.positions.length / 3;
    const corners: readonly [Vec3, number, number][] = [
      [pa, 0.14, 0.14],
      [pb, 0.14 + e1, 0.14],
      [pc, 0.14, 0.14 + e2],
    ];
    for (const [pt, lu, lv] of corners) {
      draft.positions.push(pt[0], pt[1], pt[2]);
      draft.normals.push(n[0], n[1], n[2]);
      draft.uvs.push(u0 + du * lu, v0 + dv * lv);
      if (draft.uv1) draft.uv1.push(sway.packedUv1X, crownSwayWeight(pt[0], pt[1], pt[2], sway));
      draft.colors.corner(tint, 0.78);
    }
    draft.indices.push(base, base + 1, base + 2);
  }
};
