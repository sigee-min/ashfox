import { clamp01 } from '@ashfox/internal-contracts';
import type { BlockTilePx } from '../../settings';
import { linearChannelToSrgb, srgbChannelToLinear } from '../colorSpace';
import type { LinearTriple, ProceduralSurface, ProceduralTileFn, TexelSample } from './contract';

export const clamp = (v: number, lo: number, hi: number): number => (v < lo ? lo : v > hi ? hi : v);

export const lerp = (a: number, b: number, t: number): number => a + (b - a) * t;

export const smoothstep = (e0: number, e1: number, x: number): number => {
  const t = clamp01((x - e0) / Math.max(1e-6, e1 - e0));
  return t * t * (3 - 2 * t);
};

const modInt = (v: number, n: number): number => ((v % n) + n) % n;

export const fract = (x: number): number => x - Math.floor(x);

/** Converts `#rrggbb` sRGB hex into linear `[0, 1]` triple. */
export const hexToLinear = (hex: string): LinearTriple => {
  const clean = hex.startsWith('#') ? hex.slice(1) : hex;
  const r = parseInt(clean.slice(0, 2), 16) / 255;
  const g = parseInt(clean.slice(2, 4), 16) / 255;
  const b = parseInt(clean.slice(4, 6), 16) / 255;
  return [srgbChannelToLinear(r), srgbChannelToLinear(g), srgbChannelToLinear(b)];
};

export const mixRgb = (a: LinearTriple, b: LinearTriple, t: number): LinearTriple => [
  lerp(a[0], b[0], t),
  lerp(a[1], b[1], t),
  lerp(a[2], b[2], t),
];

export const scaleRgb = (c: LinearTriple, k: number): LinearTriple => [
  clamp01(c[0] * k),
  clamp01(c[1] * k),
  clamp01(c[2] * k),
];

/** Deterministic 2D integer lattice hash returning `[0, 1)`. */
const hash2i = (ix: number, iy: number, seed: number): number => {
  let h =
    (Math.imul(ix | 0, 374761393) +
      Math.imul(iy | 0, 668265263) +
      Math.imul(seed | 0, 1442695041)) |
    0;
  h = Math.imul(h ^ (h >>> 13), 1274126177);
  return ((h ^ (h >>> 16)) >>> 0) / 4294967296;
};

/** Seamless periodic 2D value noise over `[0, 1)^2` with integer lattice periods `(px, py)`. */
const periodicValue2 = (u: number, v: number, px: number, py: number, seed: number): number => {
  const fx = fract(u) * px;
  const fy = fract(v) * py;
  const x0 = Math.floor(fx);
  const y0 = Math.floor(fy);
  const tx = fx - x0;
  const ty = fy - y0;
  const sx = tx * tx * tx * (tx * (tx * 6 - 15) + 10);
  const sy = ty * ty * ty * (ty * (ty * 6 - 15) + 10);
  const ix0 = modInt(x0, px);
  const ix1 = modInt(x0 + 1, px);
  const iy0 = modInt(y0, py);
  const iy1 = modInt(y0 + 1, py);
  const a = hash2i(ix0, iy0, seed);
  const b = hash2i(ix1, iy0, seed);
  const c = hash2i(ix0, iy1, seed);
  const d = hash2i(ix1, iy1, seed);
  return lerp(lerp(a, b, sx), lerp(c, d, sx), sy);
};

/** Seamless periodic multi-octave fBM in `[0, 1]`. */
export const periodicFbm2 = (
  u: number,
  v: number,
  basePeriodX: number,
  basePeriodY: number,
  octaves: number,
  seed: number,
): number => {
  let sum = 0;
  let amp = 0.5;
  let norm = 0;
  let px = basePeriodX;
  let py = basePeriodY;
  for (let o = 0; o < octaves; o += 1) {
    sum += periodicValue2(u, v, px, py, seed + o * 101) * amp;
    norm += amp;
    amp *= 0.5;
    px *= 2;
    py *= 2;
  }
  return sum / norm;
};

/** Seamless domain-warped fBM in `[0, 1]`. */
export const warpedFbm2 = (
  u: number,
  v: number,
  basePeriodX: number,
  basePeriodY: number,
  warpAmp: number,
  octaves: number,
  seed: number,
): number => {
  const wu = periodicFbm2(u + 0.17, v + 0.31, basePeriodX, basePeriodY, 2, seed + 17) - 0.5;
  const wv = periodicFbm2(u + 0.61, v + 0.13, basePeriodX, basePeriodY, 2, seed + 53) - 0.5;
  return periodicFbm2(u + wu * warpAmp, v + wv * warpAmp, basePeriodX, basePeriodY, octaves, seed);
};

interface VoronoiSample {
  readonly f1: number;
  readonly f2: number;
  readonly edge: number;
  readonly cellHash: number;
  readonly cellHash2: number;
}

const mirrorCoord = (i: number, n: number): readonly [number, number] => {
  if (i === 0) return [0, 0];
  if (i === n - 1) return [1, -1];
  return [i, 1];
};

const voronoiOffset = (
  ix: number,
  iy: number,
  cellsX: number,
  cellsY: number,
  jitter: number,
  seed: number,
  borderSafe: boolean,
): readonly [number, number] => {
  if (!borderSafe) {
    return [
      0.5 + (hash2i(ix, iy, seed) - 0.5) * jitter,
      0.5 + (hash2i(ix, iy, seed + 79) - 0.5) * jitter,
    ];
  }
  const [rx, sx] = mirrorCoord(ix, cellsX);
  const [ry, sy] = mirrorCoord(iy, cellsY);
  const dx = sx === 0 ? 0 : (hash2i(rx, ry, seed) - 0.5) * jitter * sx;
  const dy = sy === 0 ? 0 : (hash2i(rx, ry, seed + 79) - 0.5) * jitter * sy;
  return [0.5 + dx, 0.5 + dy];
};

/** Seamless toroidal Voronoi cellular field over `[0, 1)^2`. */
export const periodicVoronoi2 = (
  u: number,
  v: number,
  cellsX: number,
  cellsY: number,
  jitter: number,
  seed: number,
  borderSafe = false,
): VoronoiSample => {
  const gx = fract(borderSafe ? u + 0.5 / cellsX : u) * cellsX;
  const gy = fract(borderSafe ? v + 0.5 / cellsY : v) * cellsY;
  const cx = Math.floor(gx);
  const cy = Math.floor(gy);
  let [f1, f2, cellHash, cellHash2] = [9, 9, 0, 0];
  for (let oy = -1; oy <= 1; oy += 1) {
    const iy = modInt(cy + oy, cellsY);
    for (let ox = -1; ox <= 1; ox += 1) {
      const ix = modInt(cx + ox, cellsX);
      const [jx, jy] = voronoiOffset(ix, iy, cellsX, cellsY, jitter, seed, borderSafe);
      const d = Math.hypot(cx + ox + jx - gx, cy + oy + jy - gy);
      if (d < f1) {
        [f2, f1] = [f1, d];
        cellHash = hash2i(ix, iy, seed + 193);
        cellHash2 = hash2i(ix, iy, seed + 311);
      } else if (d < f2) {
        f2 = d;
      }
    }
  }
  return { f1, f2, edge: f2 - f1, cellHash, cellHash2 };
};

/** Maps a 4-window sheared terrain family tile `(w, u, v)` into continuous periodic `(X, Y)`. */
export const shearedFieldUv = (
  windowIdx: number,
  u: number,
  v: number,
): readonly [number, number] => [fract((windowIdx + u) * 0.25 - 0.5 * v), fract(v)];

const sampleHeightWrap = (h: Float32Array, n: number, x: number, y: number): number =>
  h[modInt(y, n) * n + modInt(x, n)]!;

/** Computes one texel's cavity AO `[0.44, 1]` from immediate and wide heightfield concavity. */
export const computePixelCavityAo = (
  c: number,
  avgNear: number,
  avgWide: number,
  strength = 1.0,
): number => {
  const dip = Math.max(0, avgNear - c) * 1.4 + Math.max(0, avgWide - c) * 0.9;
  return clamp(1 - dip * 1.85 * strength, 0.44, 1);
};

/** Writes one OpenGL +Y tangent-space Sobel normal from a 3x3 height neighborhood. */
export const writeSobelNormal = (
  out: Float32Array,
  idx: number,
  hUL: number,
  hU: number,
  hUR: number,
  hL: number,
  hR: number,
  hDL: number,
  hD: number,
  hDR: number,
  scale: number,
): void => {
  const gx = (hUR + 2 * hR + hDR - hUL - 2 * hL - hDL) / 8;
  const gyDown = (hDL + 2 * hD + hDR - hUL - 2 * hU - hUR) / 8;
  const nx = -gx * scale;
  const ny = gyDown * scale;
  const len = Math.hypot(nx, ny, 1);
  out[idx * 3] = nx / len;
  out[idx * 3 + 1] = ny / len;
  out[idx * 3 + 2] = 1 / len;
};

/** Derives micro-cavity ambient occlusion `[0.44, 1]` from local heightfield concavity. */
const computeHeightCavityAo = (height: Float32Array, n: number, strength = 1.0): Float32Array => {
  const ao = new Float32Array(n * n);
  const step = Math.max(1, Math.round(n / 64));
  for (let y = 0; y < n; y += 1) {
    for (let x = 0; x < n; x += 1) {
      const c = height[y * n + x]!;
      const avgNear =
        (sampleHeightWrap(height, n, x - 1, y) +
          sampleHeightWrap(height, n, x + 1, y) +
          sampleHeightWrap(height, n, x, y - 1) +
          sampleHeightWrap(height, n, x, y + 1)) *
        0.25;
      const avgWide =
        (sampleHeightWrap(height, n, x - step, y - step) +
          sampleHeightWrap(height, n, x + step, y - step) +
          sampleHeightWrap(height, n, x - step, y + step) +
          sampleHeightWrap(height, n, x + step, y + step)) *
        0.25;
      ao[y * n + x] = computePixelCavityAo(c, avgNear, avgWide, strength);
    }
  }
  return ao;
};

/** Bakes a continuous procedural texel sampler into RGBA8 sRGB, height, cavity AO, and roughness. */
export const bakeProceduralSurface = (
  size: BlockTilePx,
  metallic: number,
  defaultRegion: string,
  sample: ProceduralTileFn,
  aoStrength = 1.0,
): ProceduralSurface => {
  const count = size * size;
  const rgba = new Uint8Array(count * 4);
  const height = new Float32Array(count);
  const roughness = new Float32Array(count);
  const regions = new Array<string>(count);
  for (let y = 0; y < size; y += 1) {
    const v = (y + 0.5) / size;
    for (let x = 0; x < size; x += 1) {
      const u = (x + 0.5) / size;
      const px: TexelSample = sample(u, v, size);
      const i = y * size + x;
      rgba[i * 4] = Math.round(linearChannelToSrgb(px.rgb[0]) * 255);
      rgba[i * 4 + 1] = Math.round(linearChannelToSrgb(px.rgb[1]) * 255);
      rgba[i * 4 + 2] = Math.round(linearChannelToSrgb(px.rgb[2]) * 255);
      rgba[i * 4 + 3] = 255;
      height[i] = clamp01(px.height);
      roughness[i] = clamp(px.roughness, 0.04, 1);
      regions[i] = px.region ?? defaultRegion;
    }
  }
  const ao = computeHeightCavityAo(height, size, aoStrength);
  return {
    size,
    rgba,
    height,
    ao,
    roughness,
    metallic,
    regions,
    authored: { height: true, roughness: true },
  };
};
