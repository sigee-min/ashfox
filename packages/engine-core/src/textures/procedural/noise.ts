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
  const fu = u - Math.floor(u);
  const fv = v - Math.floor(v);
  for (let o = 0; o < octaves; o += 1) {
    const fx = fu * px;
    const fy = fv * py;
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
    const s = seed + o * 101;
    sum +=
      lerp(
        lerp(hash2d(ix0, iy0, s), hash2d(ix1, iy0, s), sx),
        lerp(hash2d(ix0, iy1, s), hash2d(ix1, iy1, s), sx),
        sy,
      ) * amp;
    norm += amp;
    amp *= 0.5;
    px *= 2;
    py *= 2;
  }
  return sum / norm;
};

interface VoronoiSample {
  readonly f1: number;
  readonly f2: number;
  readonly edge: number;
  readonly cellHash: number;
  readonly cellHash2: number;
}

const axisSign = (i: number, n: number, borderSafe: boolean): number =>
  !borderSafe ? 1 : i === 0 ? 0 : i === n - 1 ? -1 : 1;

const jitterCoord = (sign: number, mx: number, my: number, jitter: number, seed: number): number =>
  sign === 0 ? 0.5 : 0.5 + (hash2d(mx, my, seed) - 0.5) * jitter * sign;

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
  let [f1Sq, f2Sq, f1Dx, f1Dy, f2Dx, f2Dy, cellHash, cellHash2] = [81, 81, 9, 0, 9, 0, 0, 0];
  for (let oy = -1; oy <= 1; oy += 1) {
    const ry = cy + oy;
    const iy = ry < 0 ? ry + cellsY : ry >= cellsY ? ry - cellsY : ry;
    const signY = axisSign(iy, cellsY, borderSafe);
    const my = signY === -1 ? 1 : iy;
    for (let ox = -1; ox <= 1; ox += 1) {
      const rx = cx + ox;
      const ix = rx < 0 ? rx + cellsX : rx >= cellsX ? rx - cellsX : rx;
      const signX = axisSign(ix, cellsX, borderSafe);
      const mx = signX === -1 ? 1 : ix;
      const dx = rx + jitterCoord(signX, mx, my, jitter, seed) - gx;
      const dy = ry + jitterCoord(signY, mx, my, jitter, seed + 79) - gy;
      const d2 = dx * dx + dy * dy;
      if (d2 < f1Sq) {
        [f2Sq, f2Dx, f2Dy, f1Sq, f1Dx, f1Dy] = [f1Sq, f1Dx, f1Dy, d2, dx, dy];
        cellHash = hash2d(ix, iy, seed + 193);
        cellHash2 = hash2d(ix, iy, seed + 311);
      } else if (d2 < f2Sq) {
        [f2Sq, f2Dx, f2Dy] = [d2, dx, dy];
      }
    }
  }
  const f1 = Math.hypot(f1Dx, f1Dy);
  const f2 = Math.hypot(f2Dx, f2Dy);
  return { f1, f2, edge: f2 - f1, cellHash, cellHash2 };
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
  const nx = (-(hUR + 2 * hR + hDR - hUL - 2 * hL - hDL) / 8) * scale;
  const ny = ((hDL + 2 * hD + hDR - hUL - 2 * hU - hUR) / 8) * scale;
  const len = Math.hypot(nx, ny, 1);
  out[idx * 3] = nx / len;
  out[idx * 3 + 1] = ny / len;
  out[idx * 3 + 2] = 1 / len;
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
      const px: TexelSample = sample((x + 0.5) / size, v, size);
      const i = y * size + x;
      rgba[i * 4] = Math.round(linearChannelToSrgb(px.rgb[0]) * 255);
      rgba[i * 4 + 1] = Math.round(linearChannelToSrgb(px.rgb[1]) * 255);
      rgba[i * 4 + 2] = Math.round(linearChannelToSrgb(px.rgb[2]) * 255);
      rgba[i * 4 + 3] = Math.round(clamp01(px.alpha ?? 1) * 255);
      // Narrow once explicitly: wear must consume the same binary32 height as the AO field.
      const h = Math.fround(clamp01(px.height));
      height[i] = h;
      const worn = clamp(0.72 + 0.26 * px.roughness - 0.52 * h, 0.35, 0.98);
      roughness[i] =
        metallic > 0
          ? px.roughness
          : px.roughness >= 0.5
            ? worn
            : lerp(px.roughness, worn, smoothstep(0.2, 0.5, px.roughness));
      regions[i] = px.region ?? defaultRegion;
    }
  }
  const ao = new Float32Array(count);
  const step = Math.max(1, Math.round(size / 64));
  const at = (x: number, y: number) => height[modInt(y, size) * size + modInt(x, size)]!;
  for (let y = 0; y < size; y += 1) {
    for (let x = 0; x < size; x += 1) {
      const idx = y * size + x;
      const c = height[idx]!;
      const avgNear = (at(x - 1, y) + at(x + 1, y) + at(x, y - 1) + at(x, y + 1)) * 0.25;
      const avgWide =
        (at(x - step, y - step) +
          at(x + step, y - step) +
          at(x - step, y + step) +
          at(x + step, y + step)) *
        0.25;
      const dip = Math.max(0, avgNear - c) * 1.4 + Math.max(0, avgWide - c) * 0.9;
      ao[idx] = clamp(1 - dip * 1.85 * aoStrength, 0.44, 1);
    }
  }
  for (let i = 0; i < count; i += 1) height[i] = height[i]! * reliefDepthM;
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
