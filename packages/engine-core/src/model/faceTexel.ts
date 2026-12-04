import type { Vec2, Vec3 } from './identity';
import type { CubeFaceDirection } from './scene';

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
  if (direction === 'north') {
    return [
      [to[0], from[1], from[2]],
      [from[0], from[1], from[2]],
      [from[0], to[1], from[2]],
      [to[0], to[1], from[2]],
    ];
  }
  if (direction === 'south') {
    return [
      [from[0], from[1], to[2]],
      [to[0], from[1], to[2]],
      [to[0], to[1], to[2]],
      [from[0], to[1], to[2]],
    ];
  }
  if (direction === 'east') {
    return [
      [to[0], from[1], to[2]],
      [to[0], from[1], from[2]],
      [to[0], to[1], from[2]],
      [to[0], to[1], to[2]],
    ];
  }
  if (direction === 'west') {
    return [
      [from[0], from[1], from[2]],
      [from[0], from[1], to[2]],
      [from[0], to[1], to[2]],
      [from[0], to[1], from[2]],
    ];
  }
  if (direction === 'up') {
    return [
      [from[0], to[1], to[2]],
      [to[0], to[1], to[2]],
      [to[0], to[1], from[2]],
      [from[0], to[1], from[2]],
    ];
  }
  return [
    [from[0], from[1], from[2]],
    [to[0], from[1], from[2]],
    [to[0], from[1], to[2]],
    [from[0], from[1], to[2]],
  ];
};

/** Face frame: the `(s, t) = (0, 0)` corner plus the `s` and `t` edge vectors. */
const faceFrame = (
  direction: CubeFaceDirection,
  from: Vec3,
  to: Vec3,
): Readonly<{ origin: Vec3; sEdge: Vec3; tEdge: Vec3 }> => {
  const c = cubeFaceCorners(direction, from, to);
  const origin = c[3];
  return {
    origin,
    sEdge: [c[2][0] - origin[0], c[2][1] - origin[1], c[2][2] - origin[2]],
    tEdge: [c[0][0] - origin[0], c[0][1] - origin[1], c[0][2] - origin[2]],
  };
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
  return [
    origin[0] + sEdge[0] * s + tEdge[0] * t,
    origin[1] + sEdge[1] * s + tEdge[1] * t,
    origin[2] + sEdge[2] * s + tEdge[2] * t,
  ];
};

const projectOnEdge = (relative: Vec3, edge: Vec3): number => {
  const lengthSquared = edge[0] * edge[0] + edge[1] * edge[1] + edge[2] * edge[2];
  if (lengthSquared <= 0) return 0;
  const value =
    (relative[0] * edge[0] + relative[1] * edge[1] + relative[2] * edge[2]) / lengthSquared;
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
  const relative: Vec3 = [point[0] - origin[0], point[1] - origin[1], point[2] - origin[2]];
  return [projectOnEdge(relative, sEdge), projectOnEdge(relative, tEdge)];
};
