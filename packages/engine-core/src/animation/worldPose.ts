import { add3, addScaled3, dot3, length3, scale3 } from '../math/vec3';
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

type MatrixColumns = [Vec3, Vec3, Vec3];

const maxAbsMat3 = (m: Mat3): number => {
  let maxAbs = 0;
  for (let i = 0; i < 9; i += 1) {
    const a = Math.abs(m[i]!);
    if (a > maxAbs) maxAbs = a;
  }
  return maxAbs;
};

const scaledColumns = (m: Mat3, invScale: number): MatrixColumns => [
  scale3([m[0], m[1], m[2]], invScale),
  scale3([m[3], m[4], m[5]], invScale),
  scale3([m[6], m[7], m[8]], invScale),
];

const rotateColumns = (
  cols: MatrixColumns,
  p: 0 | 1 | 2,
  q: 0 | 1 | 2,
  c: number,
  s: number,
): void => {
  const u = cols[p];
  const v = cols[q];
  cols[p] = addScaled3(scale3(u, c), v, -s);
  cols[q] = addScaled3(scale3(v, c), u, s);
};

const orthogonalizePair = (
  cols: MatrixColumns,
  right: MatrixColumns,
  p: 0 | 1 | 2,
  q: 0 | 1 | 2,
): boolean => {
  const pp = dot3(cols[p], cols[p]);
  const qq = dot3(cols[q], cols[q]);
  const pq = dot3(cols[p], cols[q]);
  if (Math.abs(pq) <= Number.EPSILON * Math.sqrt(pp) * Math.sqrt(qq)) return false;
  const tau = (qq - pp) / (2 * pq);
  const t = (tau >= 0 ? 1 : -1) / (Math.abs(tau) + Math.hypot(1, tau));
  const c = 1 / Math.hypot(1, t);
  const s = t * c;
  rotateColumns(cols, p, q, c, s);
  rotateColumns(right, p, q, c, s);
  return true;
};

/** One-sided Jacobi SVD: orthogonalize M directly, without squaring its condition number. */
const jacobiRightVectors = (cols: MatrixColumns): MatrixColumns => {
  const right: MatrixColumns = [
    [1, 0, 0],
    [0, 1, 0],
    [0, 0, 1],
  ];
  for (let sweep = 0; sweep < 12; sweep += 1) {
    let changed = false;
    for (const [p, q] of JACOBI_PAIRS) {
      if (orthogonalizePair(cols, right, p, q)) changed = true;
    }
    if (!changed) break;
  }
  return right;
};

/**
 * Moore-Penrose pseudoinverse action `M^+ v` for singular 3x3 matrices, preserving exact
 * inverse scaling on every surviving axis and zeroing collapsed directions.
 */
const pseudoinverseMat3Vec3 = (m: Mat3, v: Vec3): Vec3 => {
  const maxAbs = maxAbsMat3(m);
  if (!(maxAbs > 0) || !Number.isFinite(1 / maxAbs)) return [0, 0, 0];
  const invScale = 1 / maxAbs;
  const cols = scaledColumns(m, invScale);
  const right = jacobiRightVectors(cols);
  const norms = cols.map(length3);
  // Test singular values directly. A collapsed column has only roundoff-sized
  // residual length, even when its corresponding Gram eigenvalue would not be zero.
  const cutoff = REL_SINGULAR_EPS * Math.max(...norms);
  let result: Vec3 = [0, 0, 0];
  for (let k = 0; k < 3; k += 1) {
    const norm = norms[k]!;
    if (norm <= cutoff) continue;
    result = addScaled3(result, right[k]!, dot3(cols[k]!, v) / (norm * norm));
  }
  const out = scale3(result, invScale);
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
