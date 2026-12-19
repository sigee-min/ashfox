import { clamp, clamp01, lerp, modInt } from '@ashfox/internal-contracts';
import { hash2d } from '../../math/noise';
import { linearChannelToSrgb } from '../colorSpace';
import type {
  LinearTriple,
  ProceduralSurface,
  ProceduralTileFn,
  ProceduralTileSize,
  TexelSample,
} from './contract';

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

const CAVITY_REF_SIZE = 128;
const CAVITY_REF_RADII = [1, 4, 8] as const;
const CAVITY_AO_FLOOR = 0.35;

/** Distinct integer sample radii scaled from 128 px `[1, 4, 8]`, deduplicated to prevent double counting. */
const scaledCavityRadii = (size: number): number[] => {
  const radii: number[] = [];
  for (const ref of CAVITY_REF_RADII) {
    const r = Math.max(1, Math.round((ref * size) / CAVITY_REF_SIZE));
    if (radii[radii.length - 1] !== r) radii.push(r);
  }
  return radii;
};

/** Symmetric-pair horizon elevation (`sin(theta)`) in `[0, 1)`: neutral on flat planes, slopes, and ridges. */
const pairHorizon = (
  c: number,
  a: number,
  b: number,
  distSq: number,
  reliefDepthM: number,
): number => {
  const dz = ((a + b) * 0.5 - c) * reliefDepthM;
  return dz <= 0 ? 0 : dz / Math.sqrt(distSq + dz * dz);
};

/**
 * Periodic, isotropic, relief-aware multiscale cavity AO from a binary32 `[0, 1]` height field.
 * Running max horizon per symmetric axis pair avoids double-counting one wall across scales,
 * while zero relief and flat or linearly sloped surfaces stay identically neutral at 1.
 */
const bakeMultiscaleCavityAo = (
  height: Float32Array,
  size: number,
  reliefDepthM: number,
  aoStrength: number,
): Float32Array => {
  const ao = new Float32Array(size * size);
  if (
    size <= 0 ||
    !Number.isFinite(reliefDepthM) ||
    reliefDepthM <= 0 ||
    !Number.isFinite(aoStrength) ||
    aoStrength <= 0
  ) {
    ao.fill(1);
    return ao;
  }
  const invSize = 1 / size;
  const bands = scaledCavityRadii(size).map((r) => {
    const d = Math.max(1, Math.round(r * Math.SQRT1_2));
    const axial = r * invSize;
    const diag = d * Math.SQRT2 * invSize;
    return { r, d, axialSq: axial * axial, diagSq: diag * diag };
  });
  for (let y = 0; y < size; y += 1) {
    const rowC = y * size;
    for (let x = 0; x < size; x += 1) {
      const c = height[rowC + x]!;
      let hE = 0;
      let hN = 0;
      let hNE = 0;
      let hNW = 0;
      for (let b = 0; b < bands.length; b += 1) {
        const { r, d, axialSq, diagSq } = bands[b]!;
        const xPR = modInt(x + r, size);
        const xMR = modInt(x - r, size);
        const yPR = modInt(y + r, size) * size;
        const yMR = modInt(y - r, size) * size;
        const xPD = modInt(x + d, size);
        const xMD = modInt(x - d, size);
        const yPD = modInt(y + d, size) * size;
        const yMD = modInt(y - d, size) * size;
        hE = Math.max(
          hE,
          pairHorizon(c, height[rowC + xPR]!, height[rowC + xMR]!, axialSq, reliefDepthM),
        );
        hN = Math.max(
          hN,
          pairHorizon(c, height[yPR + x]!, height[yMR + x]!, axialSq, reliefDepthM),
        );
        hNE = Math.max(
          hNE,
          pairHorizon(c, height[yPD + xPD]!, height[yMD + xMD]!, diagSq, reliefDepthM),
        );
        hNW = Math.max(
          hNW,
          pairHorizon(c, height[yPD + xMD]!, height[yMD + xPD]!, diagSq, reliefDepthM),
        );
      }
      const occ = (hE + hN + hNE + hNW) * 0.25;
      ao[rowC + x] = clamp(1 - occ * aoStrength, CAVITY_AO_FLOOR, 1);
    }
  }
  return ao;
};

const BASIN_REF_RADII = [2, 6, 12] as const;

/**
 * Periodic, scale-normalized static basin potential in [0, 1] derived strictly from concavity.
 * Flat planes, uniform slopes, and convex ridges evaluate to exactly 0.
 */
const bakeBasinPotential = (
  heightNorm: Float32Array,
  ao: Float32Array,
  size: number,
  reliefDepthM: number,
): Float32Array => {
  const out = new Float32Array(size * size);
  if (size <= 0 || !Number.isFinite(reliefDepthM) || reliefDepthM <= 0) return out;
  const radii: number[] = [];
  for (const ref of BASIN_REF_RADII) {
    const r = Math.max(1, Math.round((ref * size) / CAVITY_REF_SIZE));
    if (radii[radii.length - 1] !== r) radii.push(r);
  }
  const depthNorm = Math.max(0.004, reliefDepthM * 0.25);
  for (let y = 0; y < size; y += 1) {
    const rowC = y * size;
    for (let x = 0; x < size; x += 1) {
      const c = heightNorm[rowC + x]!;
      let concavity = 0;
      for (let b = 0; b < radii.length; b += 1) {
        const r = radii[b]!;
        const xP = modInt(x + r, size);
        const xM = modInt(x - r, size);
        const yP = modInt(y + r, size) * size;
        const yM = modInt(y - r, size) * size;
        const avg =
          (heightNorm[rowC + xP]! +
            heightNorm[rowC + xM]! +
            heightNorm[yP + x]! +
            heightNorm[yM + x]!) *
          0.25;
        const diff = (avg - c) * reliefDepthM;
        if (diff > concavity) concavity = diff;
      }
      if (concavity <= 1e-5) continue;
      const aoCavity = clamp01((1 - ao[rowC + x]!) / (1 - CAVITY_AO_FLOOR));
      const hBasin = clamp01(concavity / depthNorm);
      // Dead-zone suppresses flat/micro-rippled dry surfaces while preserving recessed seams & basins.
      const combined = hBasin * 0.65 + aoCavity * 0.35;
      const t = clamp01((combined - 0.14) / 0.66);
      out[rowC + x] = t * t * (3 - 2 * t);
    }
  }
  return out;
};

/** Bakes a continuous procedural texel sampler into RGBA8 sRGB, height, cavity AO, basin potential, and roughness. */
export const bakeProceduralSurface = (
  size: ProceduralTileSize,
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
      height[i] = clamp01(px.height);
      roughness[i] = clamp01(px.roughness);
      regions[i] = px.region ?? defaultRegion;
    }
  }
  const ao = bakeMultiscaleCavityAo(height, size, reliefDepthM, aoStrength);
  const basinPotential = bakeBasinPotential(height, ao, size, reliefDepthM);
  for (let i = 0; i < count; i += 1) height[i] = height[i]! * reliefDepthM;
  return {
    size,
    rgba,
    height,
    ao,
    basinPotential,
    roughness,
    metallic,
    reliefDepthM,
    regions,
    authored: { height: true, roughness: true },
  };
};
