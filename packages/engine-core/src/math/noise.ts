import { lerp } from '@ashfox/internal-contracts';
import { smoothstep01 } from './scalar';

/** Deterministic 2D integer lattice hash returning `[0, 1)`. */
export const hash2d = (ix: number, iy: number, seed: number): number => {
  let h =
    (Math.imul(ix | 0, 374761393) +
      Math.imul(iy | 0, 668265263) +
      Math.imul(seed | 0, 1442695041)) |
    0;
  h = Math.imul(h ^ (h >>> 13), 1274126177);
  return ((h ^ (h >>> 16)) >>> 0) / 4294967296;
};

/** Deterministic 3D integer lattice hash returning `[0, 1]`. */
export const hash3d = (x: number, y: number, z: number, seed: number): number => {
  let h = (seed ^ Math.imul(x, 374761393) ^ Math.imul(y, 668265263) ^ Math.imul(z, 2147483647)) | 0;
  h = Math.imul(h ^ (h >>> 13), 1274126177);
  return ((h ^ (h >>> 16)) >>> 0) / 4294967295;
};

/** Smooth 2D value noise in `[0, 1]`. */
export const valueNoise2d = (x: number, y: number, seed: number): number => {
  const ix = Math.floor(x);
  const iy = Math.floor(y);
  const fx = smoothstep01(x - ix);
  const fy = smoothstep01(y - iy);
  const n00 = hash3d(ix, iy, 0, seed);
  const n10 = hash3d(ix + 1, iy, 0, seed);
  const n01 = hash3d(ix, iy + 1, 0, seed);
  const n11 = hash3d(ix + 1, iy + 1, 0, seed);
  return lerp(lerp(n00, n10, fx), lerp(n01, n11, fx), fy);
};

/** 2D fractal Brownian motion value noise in `[0, 1]`. */
export const fbm2d = (x: number, y: number, seed: number, octaves = 3): number => {
  let sum = 0;
  let amp = 0.5;
  let norm = 0;
  let freq = 1;
  for (let i = 0; i < octaves; i += 1) {
    sum += valueNoise2d(x * freq, y * freq, seed + i * 101) * amp;
    norm += amp;
    amp *= 0.5;
    freq *= 2.03;
  }
  return norm > 0 ? sum / norm : 0;
};
