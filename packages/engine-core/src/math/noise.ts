import { lerp, smoothstep01 } from '@ashfox/internal-contracts';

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
