import { clamp, clamp01, lerp, modInt, smoothstep } from '@ashfox/internal-contracts';
import { hash2d } from '../../math/noise';
import type { BlockTilePx } from '../../settings';
import { linearChannelToSrgb } from '../colorSpace';
import type { LinearTriple, ProceduralSurface, ProceduralTileFn, TexelSample } from './contract';

export const fract = (x: number): number => x - Math.floor(x);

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

/** Seamless periodic 2D value noise over `[0, 1)^2` with integer lattice periods `(px, py)`. */
const periodicValue2 = (u: number, v: number, px: number, py: number, seed: number): number => {
  const fx = (u - Math.floor(u)) * px;
  const fy = (v - Math.floor(v)) * py;
  const x0 = Math.floor(fx);
  const y0 = Math.floor(fy);
  const tx = fx - x0;
  const ty = fy - y0;
  const sx = tx * tx * tx * (tx * (tx * 6 - 15) + 10);
  const sy = ty * ty * ty * (ty * (ty * 6 - 15) + 10);
  const ix0 = x0 >= px ? 0 : x0;
  const ix1 = ix0 + 1 >= px ? 0 : ix0 + 1;
  const iy0 = y0 >= py ? 0 : y0;
  const iy1 = iy0 + 1 >= py ? 0 : iy0 + 1;
  const a = hash2d(ix0, iy0, seed);
  const b = hash2d(ix1, iy0, seed);
  const c = hash2d(ix0, iy1, seed);
  const d = hash2d(ix1, iy1, seed);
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

const wrapCell = (v: number, n: number): number => {
  if (v < 0) return v + n;
  return v >= n ? v - n : v;
};

const mirrorIndex = (i: number, n: number): number => (i === 0 ? 0 : i === n - 1 ? 1 : i);
const mirrorSign = (i: number, n: number): number => (i === 0 ? 0 : i === n - 1 ? -1 : 1);

const voronoiAxisJitter = (
  ix: number,
  iy: number,
  cellsX: number,
  cellsY: number,
  jitter: number,
  seed: number,
  borderSafe: boolean,
  axis: 0 | 1,
): number => {
  if (!borderSafe) return 0.5 + (hash2d(ix, iy, seed) - 0.5) * jitter;
  const sign = axis === 0 ? mirrorSign(ix, cellsX) : mirrorSign(iy, cellsY);
  if (sign === 0) return 0.5;
  return (
    0.5 + (hash2d(mirrorIndex(ix, cellsX), mirrorIndex(iy, cellsY), seed) - 0.5) * jitter * sign
  );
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
  const su = borderSafe ? u + 0.5 / cellsX : u;
  const sv = borderSafe ? v + 0.5 / cellsY : v;
  const gx = (su - Math.floor(su)) * cellsX;
  const gy = (sv - Math.floor(sv)) * cellsY;
  const cx = Math.floor(gx);
  const cy = Math.floor(gy);
  let f1Sq = 81;
  let f2Sq = 81;
  let f1Dx = 9;
  let f1Dy = 0;
  let f2Dx = 9;
  let f2Dy = 0;
  let cellHash = 0;
  let cellHash2 = 0;
  for (let oy = -1; oy <= 1; oy += 1) {
    const iy = wrapCell(cy + oy, cellsY);
    for (let ox = -1; ox <= 1; ox += 1) {
      const ix = wrapCell(cx + ox, cellsX);
      const jx = voronoiAxisJitter(ix, iy, cellsX, cellsY, jitter, seed, borderSafe, 0);
      const jy = voronoiAxisJitter(ix, iy, cellsX, cellsY, jitter, seed + 79, borderSafe, 1);
      const dx = cx + ox + jx - gx;
      const dy = cy + oy + jy - gy;
      const d2 = dx * dx + dy * dy;
      if (d2 < f1Sq) {
        f2Sq = f1Sq;
        f2Dx = f1Dx;
        f2Dy = f1Dy;
        f1Sq = d2;
        f1Dx = dx;
        f1Dy = dy;
        cellHash = hash2d(ix, iy, seed + 193);
        cellHash2 = hash2d(ix, iy, seed + 311);
      } else if (d2 < f2Sq) {
        f2Sq = d2;
        f2Dx = dx;
        f2Dy = dy;
      }
    }
  }
  const f1 = Math.hypot(f1Dx, f1Dy);
  const f2 = Math.hypot(f2Dx, f2Dy);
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
export const computeHeightCavityAo = (
  height: Float32Array,
  n: number,
  strength = 1.0,
): Float32Array => {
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

/** Height wear shapes rough materials without turning polished dielectric texels matte. */
export const wornRoughness = (roughness: number, height: number): number => {
  const worn = clamp(0.72 + 0.26 * roughness - 0.52 * height, 0.35, 0.98);
  return roughness >= 0.5 ? worn : lerp(roughness, worn, smoothstep(0.2, 0.5, roughness));
};

/** Bakes a continuous procedural texel sampler into RGBA8 sRGB, height, cavity AO, and roughness. */
export const bakeProceduralSurface = (
  size: BlockTilePx,
  metallic: number,
  defaultRegion: string,
  reliefDepthM: number,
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
      rgba[i * 4 + 3] = Math.round(clamp01(px.alpha ?? 1) * 255);
      // Narrow once explicitly: wear must consume the same binary32 height as the AO field.
      const normalizedHeight = Math.fround(clamp01(px.height));
      height[i] = normalizedHeight;
      roughness[i] = metallic > 0 ? px.roughness : wornRoughness(px.roughness, normalizedHeight);
      regions[i] = px.region ?? defaultRegion;
    }
  }
  const ao = computeHeightCavityAo(height, size, aoStrength);
  for (let i = 0; i < count; i++) height[i] = height[i]! * reliefDepthM;
  return {
    size,
    rgba,
    height,
    ao,
    roughness,
    metallic,
    reliefDepthM,
    regions,
    authored: { height: true, roughness: true },
  };
};
