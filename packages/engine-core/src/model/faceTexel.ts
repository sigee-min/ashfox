import { addScaled3, dot3, sub3 } from '../math/vec3';
import type { Vec2, Vec3 } from './identity';
import { CUBE_FACE_FRAMES, type CubeFaceDirection } from './scene';

type FaceCorners = readonly [Vec3, Vec3, Vec3, Vec3];

/**
 * The single face-texel <-> geometry authority for box-shaped surfaces. Corner `i` of
 * {@link cubeFaceCorners} carries face-rect weight {@link FACE_UV_WEIGHTS}[i], where a
 * weight `(s, t)` runs `s` left-to-right and `t` top-to-bottom across the face rect as seen
 * from outside the face. glTF export, primitive UVs and the texture painter all derive from it.
 */
export const FACE_UV_WEIGHTS: readonly Vec2[] = Object.freeze([
  Object.freeze([0, 1]) as Vec2,
  Object.freeze([1, 1]) as Vec2,
  Object.freeze([1, 0]) as Vec2,
  Object.freeze([0, 0]) as Vec2,
]);

/** Outward corners of the `direction` face of the box `[from, to]`, in glTF vertex order. */
export const cubeFaceCorners = (
  direction: CubeFaceDirection,
  from: Vec3,
  to: Vec3,
): FaceCorners => {
  const sel = CUBE_FACE_FRAMES[direction].corners;
  const corner = (i: number): Vec3 => [
    sel[i]! ? to[0] : from[0],
    sel[i + 1]! ? to[1] : from[1],
    sel[i + 2]! ? to[2] : from[2],
  ];
  return [corner(0), corner(3), corner(6), corner(9)];
};

/** Face frame: the `(s, t) = (0, 0)` corner plus the `s` and `t` edge vectors. */
const faceFrame = (
  direction: CubeFaceDirection,
  from: Vec3,
  to: Vec3,
): Readonly<{ origin: Vec3; sEdge: Vec3; tEdge: Vec3 }> => {
  const c = cubeFaceCorners(direction, from, to);
  const origin = c[3];
  return { origin, sEdge: sub3(c[2], origin), tEdge: sub3(c[0], origin) };
};

/** Map a normalized face-rect weight `(s, t)` to its point on the box face `[from, to]`. */
export const faceTexelToLocal = (
  direction: CubeFaceDirection,
  from: Vec3,
  to: Vec3,
  s: number,
  t: number,
): Vec3 => {
  const { origin, sEdge, tEdge } = faceFrame(direction, from, to);
  return addScaled3(addScaled3(origin, sEdge, s), tEdge, t);
};

const projectOnEdge = (relative: Vec3, edge: Vec3): number => {
  const lengthSquared = dot3(edge, edge);
  if (lengthSquared <= 0) return 0;
  const value = dot3(relative, edge) / lengthSquared;
  return value === 0 ? 0 : value;
};

/** Inverse of {@link faceTexelToLocal}: project a point onto the face rect weight `(s, t)`. */
export const faceLocalToWeight = (
  direction: CubeFaceDirection,
  from: Vec3,
  to: Vec3,
  point: Vec3,
): Vec2 => {
  const { origin, sEdge, tEdge } = faceFrame(direction, from, to);
  const relative = sub3(point, origin);
  return [projectOnEdge(relative, sEdge), projectOnEdge(relative, tEdge)];
};
