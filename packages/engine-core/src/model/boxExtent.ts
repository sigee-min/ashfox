import type { Vec3 } from './identity';

const BOX_EXTENT_EPSILON = 0.000001;

/** Return `[from - inflate, to + inflate]` for an axis-aligned box primitive. */
export const inflatedBoxBounds = (from: Vec3, to: Vec3, inflate: Vec3): readonly [Vec3, Vec3] => [
  [from[0] - inflate[0], from[1] - inflate[1], from[2] - inflate[2]],
  [to[0] + inflate[0], to[1] + inflate[1], to[2] + inflate[2]],
];

/**
 * Single authority for inflated box extents (cube, taper, wedge). Inflate grows
 * both faces of an axis outward by that axis' amount, so it spans `extent + 2 * inflate`.
 * A box is valid only when no axis is reversed (inside-out faces) and at least
 * two axes keep a positive extent (one flat axis is a legal plane-like box).
 */
export const isInflatedBoxValid = (extent: readonly number[], inflate: Vec3): boolean => {
  let positive = 0;
  for (const [i, axis] of extent.entries()) {
    const span = axis + 2 * inflate[i]!;
    if (span < -BOX_EXTENT_EPSILON) return false;
    if (span > BOX_EXTENT_EPSILON) positive += 1;
  }
  return positive >= 2;
};

export const INFLATED_BOX_MESSAGE =
  'Negative inflate may not reverse any axis or collapse more than one axis; keep -inflate at most half of each size component, and below half on at least two.';
