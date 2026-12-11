import { add3 } from '../math/vec3';
import type { Vec3 } from '../model/identity';
import type { Quat } from './contract';
import { IDENTITY_QUAT, mulQuat } from './quat';

const REL_SINGULAR_EPS = 1e-9;

/** Column-major 3x3 linear transform matrix `[c0x, c0y, c0z, c1x, c1y, c1z, c2x, c2y, c2z]`. */
export type Mat3 = readonly [
  number,
  number,
  number,
  number,
  number,
  number,
  number,
  number,
  number,
];

const IDENTITY_MAT3: Mat3 = [1, 0, 0, 0, 1, 0, 0, 0, 1];

/**
 * Exact affine parent-first TRS world pose: `world(p) = pos + linear * p`.
 * This is the single animation/model pose authority shared by bake FK (IK, secondary),
 * skin bounds, death pinning and motion audits, matching glTF node matrix composition
 * for all uniform, non-uniform and sheared hierarchies.
 */
export interface WorldPose {
  readonly pos: Vec3;
  readonly quat: Quat;
  readonly linear: Mat3;
}

export const IDENTITY_WORLD: WorldPose = {
  pos: [0, 0, 0],
  quat: IDENTITY_QUAT,
  linear: IDENTITY_MAT3,
};

/** Build the column-major 3x3 linear matrix `R(q) * diag(s)`. */
const linearFromQuatScale = (q: Quat, s: Vec3): Mat3 => {
  const [x, y, z, w] = q;
  const x2 = x + x;
  const y2 = y + y;
  const z2 = z + z;
  const xx = x * x2;
  const xy = x * y2;
  const xz = x * z2;
  const yy = y * y2;
  const yz = y * z2;
  const zz = z * z2;
  const wx = w * x2;
  const wy = w * y2;
  const wz = w * z2;
  return [
    (1 - (yy + zz)) * s[0],
    (xy + wz) * s[0],
    (xz - wy) * s[0],
    (xy - wz) * s[1],
    (1 - (xx + zz)) * s[1],
    (yz + wx) * s[1],
    (xz + wy) * s[2],
    (yz - wx) * s[2],
    (1 - (xx + yy)) * s[2],
  ];
};

/** Multiply two column-major 3x3 matrices (`a * b`). */
const mulMat3 = (a: Mat3, b: Mat3): Mat3 => [
  a[0] * b[0] + a[3] * b[1] + a[6] * b[2],
  a[1] * b[0] + a[4] * b[1] + a[7] * b[2],
  a[2] * b[0] + a[5] * b[1] + a[8] * b[2],
  a[0] * b[3] + a[3] * b[4] + a[6] * b[5],
  a[1] * b[3] + a[4] * b[4] + a[7] * b[5],
  a[2] * b[3] + a[5] * b[4] + a[8] * b[5],
  a[0] * b[6] + a[3] * b[7] + a[6] * b[8],
  a[1] * b[6] + a[4] * b[7] + a[7] * b[8],
  a[2] * b[6] + a[5] * b[7] + a[8] * b[8],
];

/** Transform a 3D vector by a column-major 3x3 matrix (`m * v`). */
export const mulMat3Vec3 = (m: Mat3, v: Vec3): Vec3 => [
  m[0] * v[0] + m[3] * v[1] + m[6] * v[2],
  m[1] * v[0] + m[4] * v[1] + m[7] * v[2],
  m[2] * v[0] + m[5] * v[1] + m[8] * v[2],
];

/** Invert a column-major 3x3 matrix using a scale-relative singularity test; `null` when singular. */
export const invertMat3 = (m: Mat3): Mat3 | null => {
  const a00 = m[0];
  const a10 = m[1];
  const a20 = m[2];
  const a01 = m[3];
  const a11 = m[4];
  const a21 = m[5];
  const a02 = m[6];
  const a12 = m[7];
  const a22 = m[8];
  const n0 = Math.hypot(a00, a10, a20);
  const n1 = Math.hypot(a01, a11, a21);
  const n2 = Math.hypot(a02, a12, a22);
  const maxN = Math.max(n0, n1, n2);
  if (
    !(maxN > 0) ||
    n0 <= REL_SINGULAR_EPS * maxN ||
    n1 <= REL_SINGULAR_EPS * maxN ||
    n2 <= REL_SINGULAR_EPS * maxN
  ) {
    return null;
  }
  const c00 = a11 * a22 - a12 * a21;
  const c01 = a02 * a21 - a01 * a22;
  const c02 = a01 * a12 - a02 * a11;
  const c10 = a12 * a20 - a10 * a22;
  const c11 = a00 * a22 - a02 * a20;
  const c12 = a02 * a10 - a00 * a12;
  const c20 = a10 * a21 - a11 * a20;
  const c21 = a01 * a20 - a00 * a21;
  const c22 = a00 * a11 - a01 * a10;
  const det = a00 * c00 + a01 * c10 + a02 * c20;
  const vol = n0 * n1 * n2;
  if (!(Math.abs(det) > REL_SINGULAR_EPS * vol) || !Number.isFinite(1 / det)) return null;
  const d = 1 / det;
  const inv: Mat3 = [
    c00 * d,
    c10 * d,
    c20 * d,
    c01 * d,
    c11 * d,
    c21 * d,
    c02 * d,
    c12 * d,
    c22 * d,
  ];
  return inv.every(Number.isFinite) ? inv : null;
};

const JACOBI_PAIRS: readonly (readonly [0 | 1 | 2, 0 | 1 | 2])[] = [
  [0, 1],
  [0, 2],
  [1, 2],
];

type MutableMat3 = [[number, number, number], [number, number, number], [number, number, number]];

const maxAbsMat3 = (m: Mat3): number => {
  let maxAbs = 0;
  for (let i = 0; i < 9; i += 1) {
    const a = Math.abs(m[i]!);
    if (a > maxAbs) maxAbs = a;
  }
  return maxAbs;
};

const scaledNormalMatrix = (
  m: Mat3,
  invScale: number,
): { readonly s: Mat3; readonly gram: MutableMat3 } => {
  const s: Mat3 = [
    m[0] * invScale,
    m[1] * invScale,
    m[2] * invScale,
    m[3] * invScale,
    m[4] * invScale,
    m[5] * invScale,
    m[6] * invScale,
    m[7] * invScale,
    m[8] * invScale,
  ];
  const g01 = s[0] * s[3] + s[1] * s[4] + s[2] * s[5];
  const g02 = s[0] * s[6] + s[1] * s[7] + s[2] * s[8];
  const g12 = s[3] * s[6] + s[4] * s[7] + s[5] * s[8];
  return {
    s,
    gram: [
      [s[0] * s[0] + s[1] * s[1] + s[2] * s[2], g01, g02],
      [g01, s[3] * s[3] + s[4] * s[4] + s[5] * s[5], g12],
      [g02, g12, s[6] * s[6] + s[7] * s[7] + s[8] * s[8]],
    ],
  };
};

const applyJacobiRotation = (
  a: MutableMat3,
  vec: MutableMat3,
  p: 0 | 1 | 2,
  q: 0 | 1 | 2,
): number => {
  const apq = a[p][q];
  const absApq = Math.abs(apq);
  if (absApq <= 1e-15) return absApq;
  const tau = (a[q][q] - a[p][p]) / (2 * apq);
  const t = (tau >= 0 ? 1 : -1) / (Math.abs(tau) + Math.hypot(1, tau));
  const c = 1 / Math.hypot(1, t);
  const s = t * c;
  a[p][p] -= t * apq;
  a[q][q] += t * apq;
  a[p][q] = 0;
  a[q][p] = 0;
  const r = (3 - p - q) as 0 | 1 | 2;
  const arp = a[r][p];
  const arq = a[r][q];
  a[r][p] = c * arp - s * arq;
  a[p][r] = a[r][p];
  a[r][q] = s * arp + c * arq;
  a[q][r] = a[r][q];
  for (let i = 0; i < 3; i += 1) {
    const vip = vec[i]![p];
    const viq = vec[i]![q];
    vec[i]![p] = c * vip - s * viq;
    vec[i]![q] = s * vip + c * viq;
  }
  return absApq;
};

const jacobiEigen3 = (a: MutableMat3): MutableMat3 => {
  const vec: MutableMat3 = [
    [1, 0, 0],
    [0, 1, 0],
    [0, 0, 1],
  ];
  for (let sweep = 0; sweep < 12; sweep += 1) {
    let off = 0;
    for (const [p, q] of JACOBI_PAIRS) {
      off = Math.max(off, applyJacobiRotation(a, vec, p, q));
    }
    if (off <= 1e-15) break;
  }
  return vec;
};

/**
 * Moore-Penrose pseudoinverse action `M^+ v` for singular 3x3 matrices, preserving exact
 * inverse scaling on every surviving axis and zeroing collapsed directions.
 */
const pseudoinverseMat3Vec3 = (m: Mat3, v: Vec3): Vec3 => {
  const maxAbs = maxAbsMat3(m);
  if (!(maxAbs > 0) || !Number.isFinite(1 / maxAbs)) return [0, 0, 0];
  const invScale = 1 / maxAbs;
  const { s, gram } = scaledNormalMatrix(m, invScale);
  const vec = jacobiEigen3(gram);
  const mtv0 = s[0] * v[0] + s[1] * v[1] + s[2] * v[2];
  const mtv1 = s[3] * v[0] + s[4] * v[1] + s[5] * v[2];
  const mtv2 = s[6] * v[0] + s[7] * v[1] + s[8] * v[2];
  const maxLam = Math.max(gram[0][0], gram[1][1], gram[2][2]);
  const lamEps = REL_SINGULAR_EPS * REL_SINGULAR_EPS * maxLam;
  let ox = 0;
  let oy = 0;
  let oz = 0;
  for (let k = 0; k < 3; k += 1) {
    const lam = gram[k]![k]!;
    if (lam <= lamEps) continue;
    const vx = vec[0][k]!;
    const vy = vec[1][k]!;
    const vz = vec[2][k]!;
    const coeff = (vx * mtv0 + vy * mtv1 + vz * mtv2) / lam;
    ox += vx * coeff;
    oy += vy * coeff;
    oz += vz * coeff;
  }
  const out: Vec3 = [ox * invScale, oy * invScale, oz * invScale];
  return out.every(Number.isFinite) ? out : [0, 0, 0];
};

/** Build a root world pose from its local TRS. */
export const worldPoseFromTrs = (pos: Vec3, quat: Quat, scale: Vec3): WorldPose => ({
  pos,
  quat,
  linear: linearFromQuatScale(quat, scale),
});

/** Map a point from a pose's local space into world space. */
export const worldPointOf = (pose: WorldPose, pt: Vec3): Vec3 =>
  add3(pose.pos, mulMat3Vec3(pose.linear, pt));

/** Compose a child's local TRS under its parent's exact affine world pose. */
export const composeWorldPose = (
  p: WorldPose,
  lPos: Vec3,
  lQuat: Quat,
  lScale: Vec3,
): WorldPose => ({
  pos: worldPointOf(p, lPos),
  quat: mulQuat(p.quat, lQuat),
  linear: mulMat3(p.linear, linearFromQuatScale(lQuat, lScale)),
});

/**
 * Map a world-space direction/offset into a pose's local space via its inverse linear matrix,
 * falling back to the Moore-Penrose pseudoinverse on singular transforms so surviving axes
 * retain their exact inverse scale.
 */
export const localVectorOf = (pose: WorldPose, v: Vec3): Vec3 => {
  const inv = invertMat3(pose.linear);
  return inv ? mulMat3Vec3(inv, v) : pseudoinverseMat3Vec3(pose.linear, v);
};
