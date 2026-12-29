import type { Vec3 } from './identity';

const BOX_EXTENT_EPSILON = 0.000001;

/** Return `[from - inflate, to + inflate]` for an axis-aligned box primitive. */
export const inflatedBoxBounds = (from: Vec3, to: Vec3, inflate: number): readonly [Vec3, Vec3] => [
  [from[0] - inflate, from[1] - inflate, from[2] - inflate],
  [to[0] + inflate, to[1] + inflate, to[2] + inflate],
];

/**
 * Single authority for inflated box extents (cube, taper, wedge). Inflate grows
 * every face outward by the same amount, so each axis spans `extent + 2 * inflate`.
 * A box is valid only when no axis is reversed (inside-out faces) and at least
 * two axes keep a positive extent (one flat axis is a legal plane-like box).
 */
export const isInflatedBoxValid = (extent: readonly number[], inflate: number): boolean => {
  let positive = 0;
  for (const axis of extent) {
    const span = axis + 2 * inflate;
    if (span < -BOX_EXTENT_EPSILON) return false;
    if (span > BOX_EXTENT_EPSILON) positive += 1;
  }
  return positive >= 2;
};

export const INFLATED_BOX_MESSAGE =
  'Negative inflate may not reverse any axis or collapse more than one axis; keep -inflate at most half of each size component, and below half on at least two.';
