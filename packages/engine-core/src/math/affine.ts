import type { Vec3 } from '../model/identity';
import { add3 } from './vec3';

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

/** Column-major 4x4 affine transform matrix in glTF layout. */
export type Mat4 = readonly number[];

/** Exact affine 3D transform: `map(p) = pos + linear * p`. */
export interface Affine3 {
  readonly pos: Vec3;
  readonly linear: Mat3;
}

export const IDENTITY_MAT3: Mat3 = Object.freeze([1, 0, 0, 0, 1, 0, 0, 0, 1]);

export const IDENTITY_AFFINE3: Affine3 = Object.freeze({
  pos: Object.freeze([0, 0, 0] as const),
  linear: IDENTITY_MAT3,
});

/** Return a fresh column-major 4x4 identity matrix. */
export const identityMat4 = (): Mat4 => [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1];

const writeQuatScaleCols = (
  q: readonly [number, number, number, number],
  s: Vec3,
  out: number[],
  stride: 3 | 4,
): void => {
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
  out[0] = (1 - (yy + zz)) * s[0];
  out[1] = (xy + wz) * s[0];
  out[2] = (xz - wy) * s[0];
  out[stride] = (xy - wz) * s[1];
  out[stride + 1] = (1 - (xx + zz)) * s[1];
  out[stride + 2] = (yz + wx) * s[1];
  out[stride * 2] = (xz + wy) * s[2];
  out[stride * 2 + 1] = (yz - wx) * s[2];
  out[stride * 2 + 2] = (1 - (xx + yy)) * s[2];
};

/** Build the column-major 3x3 linear matrix `R(q) * diag(s)`. */
export const linearFromQuatScale = (
  q: readonly [number, number, number, number],
  s: Vec3,
): Mat3 => {
  const out: [number, number, number, number, number, number, number, number, number] = [
    0, 0, 0, 0, 0, 0, 0, 0, 0,
  ];
  writeQuatScaleCols(q, s, out, 3);
  return out;
};

/** Compose a column-major 4x4 matrix from translation, quaternion rotation, and scale. */
export const trsMat4 = (
  t: Vec3,
  q: readonly [number, number, number, number],
  s: Vec3,
  out = new Array<number>(16),
): number[] => {
  writeQuatScaleCols(q, s, out, 4);
  out[3] = 0;
  out[7] = 0;
  out[11] = 0;
  out[12] = t[0];
  out[13] = t[1];
  out[14] = t[2];
  out[15] = 1;
  return out;
};

/** Multiply two column-major 3x3 matrices (`a * b`). */
export const mulMat3 = (a: Mat3, b: Mat3): Mat3 => [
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

/** Map a point by an affine 3D transform (`pos + linear * pt`). */
export const applyAffine3 = (xform: Affine3, pt: Vec3): Vec3 =>
  add3(xform.pos, mulMat3Vec3(xform.linear, pt));

/** Compose two affine 3D transforms (`outer(inner(p))`). */
export const composeAffine3 = (outer: Affine3, inner: Affine3): Affine3 => ({
  pos: applyAffine3(outer, inner.pos),
  linear: mulMat3(outer.linear, inner.linear),
});

/** Multiply two column-major 4x4 matrices (`a * b`). */
export const multiplyMat4 = (a: Mat4, b: Mat4, out = new Array<number>(16)): number[] => {
  for (let col = 0; col < 4; col += 1) {
    const b0 = b[col * 4]!;
    const b1 = b[col * 4 + 1]!;
    const b2 = b[col * 4 + 2]!;
    const b3 = b[col * 4 + 3]!;
    for (let row = 0; row < 4; row += 1) {
      out[col * 4 + row] = a[row]! * b0 + a[4 + row]! * b1 + a[8 + row]! * b2 + a[12 + row]! * b3;
    }
  }
  return out;
};

/** Transform a 3D point by a column-major 4x4 affine matrix. */
export const transformPointMat4 = (m: Mat4, p: Vec3): Vec3 => [
  m[0]! * p[0] + m[4]! * p[1] + m[8]! * p[2] + m[12]!,
  m[1]! * p[0] + m[5]! * p[1] + m[9]! * p[2] + m[13]!,
  m[2]! * p[0] + m[6]! * p[1] + m[10]! * p[2] + m[14]!,
];

/**
 * Cofactor matrix (column-major `Mat3`) and determinant of the upper-left 3x3 block of a
 * column-major `Mat3` (`stride = 3`) or `Mat4` (`stride = 4`).
 */
export const cofactors3x3 = (
  m: readonly number[],
  stride: 3 | 4 = 3,
): { readonly cof: Mat3; readonly det: number } => {
  const a00 = m[0]!;
  const a10 = m[1]!;
  const a20 = m[2]!;
  const a01 = m[stride]!;
  const a11 = m[stride + 1]!;
  const a21 = m[stride + 2]!;
  const a02 = m[stride * 2]!;
  const a12 = m[stride * 2 + 1]!;
  const a22 = m[stride * 2 + 2]!;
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
  return { cof: [c00, c01, c02, c10, c11, c12, c20, c21, c22], det };
};

/** Invert an affine 4x4 matrix, returning identity when the upper 3x3 is singular. */
export const invertAffineMat4 = (m: Mat4): number[] => {
  const { cof, det } = cofactors3x3(m, 4);
  if (Math.abs(det) <= 1e-12) return [...identityMat4()];
  const d = 1 / det;
  const tx = m[12]!;
  const ty = m[13]!;
  const tz = m[14]!;
  return [
    cof[0] * d,
    cof[3] * d,
    cof[6] * d,
    0,
    cof[1] * d,
    cof[4] * d,
    cof[7] * d,
    0,
    cof[2] * d,
    cof[5] * d,
    cof[8] * d,
    0,
    -(cof[0] * tx + cof[1] * ty + cof[2] * tz) * d,
    -(cof[3] * tx + cof[4] * ty + cof[5] * tz) * d,
    -(cof[6] * tx + cof[7] * ty + cof[8] * tz) * d,
    1,
  ];
};

/** Build a column-major 3x3 intrinsic-XYZ Euler rotation matrix from degrees. */
export const rotationMat3XYZ = (degrees: Vec3): Mat3 => {
  const k = Math.PI / 180;
  const [cx, sx] = [Math.cos(degrees[0] * k), Math.sin(degrees[0] * k)];
  const [cy, sy] = [Math.cos(degrees[1] * k), Math.sin(degrees[1] * k)];
  const [cz, sz] = [Math.cos(degrees[2] * k), Math.sin(degrees[2] * k)];
  return [
    cy * cz,
    sx * sy * cz + cx * sz,
    -cx * sy * cz + sx * sz,
    -cy * sz,
    -sx * sy * sz + cx * cz,
    cx * sy * sz + sx * cz,
    sy,
    -sx * cy,
    cx * cy,
  ];
};

/** Extract intrinsic-XYZ Euler angles in degrees from a column-major 3x3 or 4x4 rotation block. */
export const eulerXYZFromLinear = (m: readonly number[], stride: 3 | 4 = 3): Vec3 => {
  const c2 = stride * 2;
  const ry = Math.asin(Math.max(-1, Math.min(1, m[c2]!)));
  const k = 180 / Math.PI;
  if (Math.abs(Math.cos(ry)) > 1e-6) {
    return [Math.atan2(-m[c2 + 1]!, m[c2 + 2]!) * k, ry * k, Math.atan2(-m[stride]!, m[0]!) * k];
  }
  return [Math.atan2(m[stride + 2]!, m[stride + 1]!) * k, ry * k, 0];
};
