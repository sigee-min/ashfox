import { lerp, smoothstep01 } from '@ashfox/internal-contracts';
import type { Vec3 } from '../model/identity';

const UINT32_MAX = 4294967295;
const UINT32_RANGE = 4294967296;

type Hash2dMode = 'lattice' | 'decimeter';
type ValueNoiseLattice = 'hash2d' | 'hash3d';

interface ValueNoiseOptions {
  readonly lattice?: ValueNoiseLattice;
  readonly signed?: boolean;
}

interface Fbm2dOptions extends ValueNoiseOptions {
  readonly seedStep?: number;
  /** Octaves above it are left out; the others keep their weight. */
  readonly maxFrequency?: number;
}

/**
 * Deterministic 2D hash.
 * - `'lattice'` (default): integer lattice hash returning `[0, 1)`.
 * - `'decimeter'`: decimeter-quantized (`Math.round(v * 10)`) XOR hash returning `[0, 1]`.
 */
export const hash2d = (x: number, y: number, seed = 17, mode: Hash2dMode = 'lattice'): number => {
  if (mode === 'decimeter') {
    const h =
      Math.imul(Math.round(x * 10) ^ Math.imul(Math.round(y * 10), 374761393), 668265263) ^ seed;
    return ((h ^ (h >>> 13)) >>> 0) / UINT32_MAX;
  }
  let h =
    (Math.imul(x | 0, 374761393) + Math.imul(y | 0, 668265263) + Math.imul(seed | 0, 1442695041)) |
    0;
  h = Math.imul(h ^ (h >>> 13), 1274126177);
  return ((h ^ (h >>> 16)) >>> 0) / UINT32_RANGE;
};

/**
 * Deterministic 3D integer lattice hash returning `[0, 1)` by default,
 * or `[0, 1]` when `inclusive` is true.
 */
export const hash3d = (
  x: number,
  y: number,
  z: number,
  seed: number,
  inclusive = false,
): number => {
  let h = (seed ^ Math.imul(x, 374761393) ^ Math.imul(y, 668265263) ^ Math.imul(z, 2147483647)) | 0;
  h = Math.imul(h ^ (h >>> 13), 1274126177);
  return ((h ^ (h >>> 16)) >>> 0) / (inclusive ? UINT32_MAX : UINT32_RANGE);
};

const latticeCorner = (ix: number, iy: number, seed: number, useHash3d: boolean): number =>
  useHash3d ? hash3d(ix, iy, 0, seed, true) : hash2d(ix, iy, seed);

/**
 * Smooth 2D value noise in `[0, 1)` by default, `[0, 1]` for `'hash3d'` lattice,
 * or `[-1, 1]` when `signed` is true.
 */
export const valueNoise2d = (
  x: number,
  y: number,
  seed: number,
  options?: ValueNoiseOptions,
): number => {
  const ix = Math.floor(x);
  const iy = Math.floor(y);
  const ux = smoothstep01(x - ix);
  const uy = smoothstep01(y - iy);
  const useHash3d = options?.lattice === 'hash3d';
  const a = latticeCorner(ix, iy, seed, useHash3d);
  const b = latticeCorner(ix + 1, iy, seed, useHash3d);
  const c = latticeCorner(ix, iy + 1, seed, useHash3d);
  const d = latticeCorner(ix + 1, iy + 1, seed, useHash3d);
  const value = useHash3d
    ? lerp(lerp(a, b, ux), lerp(c, d, ux), uy)
    : a + (b - a) * ux + (c - a) * uy + (a - b - c + d) * ux * uy;
  return options?.signed ? value * 2 - 1 : value;
};

/** 2D fractal Brownian motion value noise. Defaults to signed world fBm in `[-1, 1]`. */
export const fbm2d = (
  x: number,
  y: number,
  seed: number,
  octaves = 4,
  lacunarity = 2.02,
  gain = 0.5,
  options?: Fbm2dOptions,
): number => {
  const seedStep = options?.seedStep ?? 1013;
  const maxFrequency = options?.maxFrequency ?? Infinity;
  const noiseOpts: ValueNoiseOptions = {
    lattice: options?.lattice ?? 'hash2d',
    signed: options?.signed ?? true,
  };
  let sum = 0;
  let amp = 0.5;
  let freq = 1;
  let norm = 0;
  for (let i = 0; i < octaves; i += 1) {
    if (freq <= maxFrequency) {
      sum += amp * valueNoise2d(x * freq, y * freq, seed + i * seedStep, noiseOpts);
    }
    norm += amp;
    amp *= gain;
    freq *= lacunarity;
  }
  return norm > 0 ? sum / norm : 0;
};

/** Smooth 3D signed value noise in `[-1, 1]` over the inclusive `hash3d` lattice. */
export const valueNoise3d = (x: number, y: number, z: number, seed: number): number => {
  const ix = Math.floor(x);
  const iy = Math.floor(y);
  const iz = Math.floor(z);
  const fx = smoothstep01(x - ix);
  const fy = smoothstep01(y - iy);
  const fz = smoothstep01(z - iz);
  const x00 = lerp(hash3d(ix, iy, iz, seed, true), hash3d(ix + 1, iy, iz, seed, true), fx);
  const x10 = lerp(hash3d(ix, iy + 1, iz, seed, true), hash3d(ix + 1, iy + 1, iz, seed, true), fx);
  const x01 = lerp(hash3d(ix, iy, iz + 1, seed, true), hash3d(ix + 1, iy, iz + 1, seed, true), fx);
  const x11 = lerp(
    hash3d(ix, iy + 1, iz + 1, seed, true),
    hash3d(ix + 1, iy + 1, iz + 1, seed, true),
    fx,
  );
  return lerp(lerp(x00, x10, fy), lerp(x01, x11, fy), fz) * 2 - 1;
};

const potential3d = (x: number, y: number, z: number, seed: number): Vec3 => [
  valueNoise3d(x, y, z, seed),
  valueNoise3d(x + 19.3, y + 7.1, z + 31.7, seed + 131),
  valueNoise3d(x + 41.9, y + 53.2, z + 11.4, seed + 263),
];

/** Divergence-free 3D curl-noise turbulence field via central finite differences. */
export const curlNoise3d = (x: number, y: number, z: number, seed: number): Vec3 => {
  const eps = 0.02;
  const inv2Eps = 1 / (2 * eps);
  const px1 = potential3d(x + eps, y, z, seed);
  const px0 = potential3d(x - eps, y, z, seed);
  const py1 = potential3d(x, y + eps, z, seed);
  const py0 = potential3d(x, y - eps, z, seed);
  const pz1 = potential3d(x, y, z + eps, seed);
  const pz0 = potential3d(x, y, z - eps, seed);
  return [
    (py1[2] - py0[2]) * inv2Eps - (pz1[1] - pz0[1]) * inv2Eps,
    (pz1[0] - pz0[0]) * inv2Eps - (px1[2] - px0[2]) * inv2Eps,
    (px1[1] - px0[1]) * inv2Eps - (py1[0] - py0[0]) * inv2Eps,
  ];
};
