import type { Vec3 } from '../model/identity';

interface SquashResult {
  readonly scale: Vec3;
  readonly yCompensation: number;
  readonly volume: number;
}

/**
 * Compute volume-preserving squash/stretch `(1/sqrt(s), s, 1/sqrt(s))`
 * plus ground-contact Y compensation when compressing along Y.
 */
export const computeVolumePreservingSquash = (
  axis: 'x' | 'y' | 'z',
  amount: number,
  pivotHeight = 0,
): SquashResult => {
  const s = Math.max(0.25, 1 + amount);
  const invSqrt = 1 / Math.sqrt(s);
  const scale: Vec3 =
    axis === 'x'
      ? [s, invSqrt, invSqrt]
      : axis === 'y'
        ? [invSqrt, s, invSqrt]
        : [invSqrt, invSqrt, s];
  const yCompensation = axis === 'y' ? (s - 1) * pivotHeight : 0;
  return {
    scale,
    yCompensation,
    volume: scale[0] * scale[1] * scale[2],
  };
};
