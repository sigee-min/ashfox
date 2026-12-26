import { lerp, smoothstep01 } from '@ashfox/internal-contracts';
import { hash3d } from '../math/noise';
import type { Vec3 } from '../model/identity';

/** Smooth 3D value noise in [-1, 1]. */
export const noise3D = (x: number, y: number, z: number, seed: number): number => {
  const ix = Math.floor(x);
  const iy = Math.floor(y);
  const iz = Math.floor(z);
  const fx = smoothstep01(x - ix);
  const fy = smoothstep01(y - iy);
  const fz = smoothstep01(z - iz);
  const c000 = hash3d(ix, iy, iz, seed, true);
  const c100 = hash3d(ix + 1, iy, iz, seed, true);
  const c010 = hash3d(ix, iy + 1, iz, seed, true);
  const c110 = hash3d(ix + 1, iy + 1, iz, seed, true);
  const c001 = hash3d(ix, iy, iz + 1, seed, true);
  const c101 = hash3d(ix + 1, iy, iz + 1, seed, true);
  const c011 = hash3d(ix, iy + 1, iz + 1, seed, true);
  const c111 = hash3d(ix + 1, iy + 1, iz + 1, seed, true);
  const x00 = lerp(c000, c100, fx);
  const x10 = lerp(c010, c110, fx);
  const x01 = lerp(c001, c101, fx);
  const x11 = lerp(c011, c111, fx);
  return lerp(lerp(x00, x10, fy), lerp(x01, x11, fy), fz) * 2 - 1;
};

const potential3D = (x: number, y: number, z: number, seed: number): Vec3 => [
  noise3D(x, y, z, seed),
  noise3D(x + 19.3, y + 7.1, z + 31.7, seed + 131),
  noise3D(x + 41.9, y + 53.2, z + 11.4, seed + 263),
];

/** Divergence-free 3D Curl-Noise turbulence field using central finite differences. */
export const curlNoise3D = (x: number, y: number, z: number, seed: number): Vec3 => {
  const eps = 0.02;
  const inv2Eps = 1 / (2 * eps);
  const px1 = potential3D(x + eps, y, z, seed);
  const px0 = potential3D(x - eps, y, z, seed);
  const py1 = potential3D(x, y + eps, z, seed);
  const py0 = potential3D(x, y - eps, z, seed);
  const pz1 = potential3D(x, y, z + eps, seed);
  const pz0 = potential3D(x, y, z - eps, seed);
  const dPzDy = (py1[2] - py0[2]) * inv2Eps;
  const dPyDz = (pz1[1] - pz0[1]) * inv2Eps;
  const dPxDz = (pz1[0] - pz0[0]) * inv2Eps;
  const dPzDx = (px1[2] - px0[2]) * inv2Eps;
  const dPyDx = (px1[1] - px0[1]) * inv2Eps;
  const dPxDy = (py1[0] - py0[0]) * inv2Eps;
  return [dPzDy - dPyDz, dPxDz - dPzDx, dPyDx - dPxDy];
};
