import type { Vec3 } from '../model/identity';

/** Add two 3D vectors component-wise. */
export const add3 = (a: Vec3, b: Vec3): Vec3 => [a[0] + b[0], a[1] + b[1], a[2] + b[2]];

/** Subtract two 3D vectors component-wise (`a - b`). */
export const sub3 = (a: Vec3, b: Vec3): Vec3 => [a[0] - b[0], a[1] - b[1], a[2] - b[2]];

/** Multiply two 3D vectors component-wise. */
export const mul3 = (a: Vec3, b: Vec3): Vec3 => [a[0] * b[0], a[1] * b[1], a[2] * b[2]];

/** Scale a 3D vector by a scalar factor. */
export const scale3 = (v: Vec3, scalar: number): Vec3 => [
  v[0] * scalar,
  v[1] * scalar,
  v[2] * scalar,
];

/** Compute `a + b * scalar` component-wise. */
export const addScaled3 = (a: Vec3, b: Vec3, scalar: number): Vec3 => [
  a[0] + b[0] * scalar,
  a[1] + b[1] * scalar,
  a[2] + b[2] * scalar,
];

/** Linearly interpolate between two 3D vectors (`a + (b - a) * t`). */
export const lerp3 = (a: Vec3, b: Vec3, t: number): Vec3 => [
  a[0] + (b[0] - a[0]) * t,
  a[1] + (b[1] - a[1]) * t,
  a[2] + (b[2] - a[2]) * t,
];

/** Compute the Euclidean dot product of two 3D vectors. */
export const dot3 = (a: Vec3, b: Vec3): number => a[0] * b[0] + a[1] * b[1] + a[2] * b[2];

/** Compute the right-handed cross product of two 3D vectors. */
export const cross3 = (a: Vec3, b: Vec3): Vec3 => [
  a[1] * b[2] - a[2] * b[1],
  a[2] * b[0] - a[0] * b[2],
  a[0] * b[1] - a[1] * b[0],
];

/** Compute the Euclidean length of a 3D vector. */
export const length3 = (v: Vec3): number => Math.hypot(v[0], v[1], v[2]);

/** Normalize a 3D vector, returning `fallback` when shorter than `eps`. */
export const normalize3 = (v: Vec3, eps = 1e-6, fallback: Vec3 = [1, 0, 0]): Vec3 => {
  const length = length3(v);
  return length > eps ? [v[0] / length, v[1] / length, v[2] / length] : fallback;
};

/** Default component tolerance for identity transform vector checks. */
const IDENTITY_EPSILON = 0.000001;

/** Return true when a 3D translation vector is at the origin within `eps`. */
export const isIdentityPosition = (value: Vec3, eps = IDENTITY_EPSILON): boolean =>
  Math.abs(value[0]) <= eps && Math.abs(value[1]) <= eps && Math.abs(value[2]) <= eps;

/** Return true when a 3D Euler rotation vector is zero within `eps`. */
export const isIdentityRotation = isIdentityPosition;

/** Return true when a 3D scale vector is `[1, 1, 1]` within `eps`. */
export const isIdentityScale = (value: Vec3, eps = IDENTITY_EPSILON): boolean =>
  Math.abs(value[0] - 1) <= eps && Math.abs(value[1] - 1) <= eps && Math.abs(value[2] - 1) <= eps;

interface CleanZeroOptions {
  readonly epsilon?: number;
  readonly decimals?: number;
  readonly scale?: number;
  readonly freeze?: boolean;
}

/** Snap values smaller in magnitude than `epsilon` to `0`, optionally rounding. */
export const cleanZero = (value: number, options?: CleanZeroOptions): number => {
  const epsilon = options?.epsilon ?? 1e-12;
  if (Math.abs(value) < epsilon) return 0;
  if (options?.decimals !== undefined) return Number(value.toFixed(options.decimals));
  if (options?.scale !== undefined) return Math.round(value * options.scale) / options.scale;
  return value;
};

/** Apply `cleanZero` component-wise to a 3D vector, optionally freezing the result. */
export const cleanVec3 = (v: Vec3, options?: CleanZeroOptions): Vec3 => {
  const out: Vec3 = [cleanZero(v[0], options), cleanZero(v[1], options), cleanZero(v[2], options)];
  return options?.freeze ? Object.freeze(out) : out;
};
