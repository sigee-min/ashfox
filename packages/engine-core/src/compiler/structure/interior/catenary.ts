import type { Vec3 } from '../../../model/identity';

const DRAPERY_STIFFNESS = 1.6;
const DRAPERY_SAG_DENOM = Math.cosh(DRAPERY_STIFFNESS) - 1;

/** Computes a true hyperbolic catenary sag displacement at t in [0, 1]. */
export const catenarySagFactor = (t: number): number => {
  const u = Math.max(0, Math.min(1, t));
  return (
    (Math.cosh(DRAPERY_STIFFNESS) - Math.cosh(DRAPERY_STIFFNESS * (2 * u - 1))) / DRAPERY_SAG_DENOM
  );
};

/** Samples a 3D point in 1/16 coordinates along a catenary curve sagging downward in -Y. */
export const sampleCatenaryPoint = (from16: Vec3, to16: Vec3, sag16: number, t: number): Vec3 => {
  const u = Math.max(0, Math.min(1, t));
  const drop = Math.max(0, sag16) * catenarySagFactor(u);
  return [
    from16[0] + (to16[0] - from16[0]) * u,
    from16[1] + (to16[1] - from16[1]) * u - drop,
    from16[2] + (to16[2] - from16[2]) * u,
  ];
};
