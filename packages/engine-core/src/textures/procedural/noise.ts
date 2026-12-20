import { clamp01 } from '@ashfox/internal-contracts';
import { linearChannelToSrgb } from '../colorSpace';
import type {
  LinearTriple,
  ProceduralSurface,
  ProceduralTileFn,
  ProceduralTileSize,
  TexelSample,
} from './contract';

export const fract = (x: number): number => x - Math.floor(x);

const UINT32_RANGE = 4294967296;

const latticeHash = (x: number, y: number, seed: number): number => {
  let h =
    (Math.imul(x | 0, 374761393) + Math.imul(y | 0, 668265263) + Math.imul(seed | 0, 1442695041)) |
    0;
  h = Math.imul(h ^ (h >>> 13), 1274126177);
  return ((h ^ (h >>> 16)) >>> 0) / UINT32_RANGE;
};

export const mixRgb = (a: LinearTriple, b: LinearTriple, t: number): LinearTriple => [
  a[0] + (b[0] - a[0]) * t,
  a[1] + (b[1] - a[1]) * t,
  a[2] + (b[2] - a[2]) * t,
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
    const a = latticeHash(ix0, iy0, s);
    const b = latticeHash(ix1, iy0, s);
    const c = latticeHash(ix0, iy1, s);
    const d = latticeHash(ix1, iy1, s);
    const r0 = a + (b - a) * sx;
    const r1 = c + (d - c) * sx;
    sum += (r0 + (r1 - r0) * sy) * amp;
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
  sign === 0 ? 0.5 : 0.5 + (latticeHash(mx, my, seed) - 0.5) * jitter * sign;

const buildBandWraps = (radii: Int32Array, size: number) => {
  const count = radii.length;
  const plus = new Int32Array(count * size);
  const minus = new Int32Array(count * size);
  for (let b = 0; b < count; b += 1) {
    const rw = radii[b]!;
    const base = b * size;
    for (let i = 0; i < size; i += 1) {
      const ip = i + rw;
      const im = i - rw;
      plus[base + i] = ip >= size ? ip - size : ip;
      minus[base + i] = im < 0 ? im + size : im;
    }
  }
  return { plus, minus };
};

const clampRange = (v: number, lo: number, hi: number): number => (v < lo ? lo : v > hi ? hi : v);

const periodicVoronoiBorderSafe = (
  u: number,
  v: number,
  cellsX: number,
  cellsY: number,
  jitter: number,
  seed: number,
): VoronoiSample => {
  const su = u + 0.5 / cellsX;
  const sv = v + 0.5 / cellsY;
  const gx = (su - Math.floor(su)) * cellsX;
  const gy = (sv - Math.floor(sv)) * cellsY;
  const cx = Math.floor(gx);
  const cy = Math.floor(gy);
  const seedY = seed + 79;
  let f1Sq = 81;
  let f2Sq = 81;
  let bestIx = 0;
  let bestIy = 0;
  for (let oy = -1; oy <= 1; oy += 1) {
    const ry = cy + oy;
    const iy = ry < 0 ? ry + cellsY : ry >= cellsY ? ry - cellsY : ry;
    const signY = axisSign(iy, cellsY, true);
    const my = signY === -1 ? 1 : iy;
    const dyBase = ry - gy;
    for (let ox = -1; ox <= 1; ox += 1) {
      const rx = cx + ox;
      const ix = rx < 0 ? rx + cellsX : rx >= cellsX ? rx - cellsX : rx;
      const signX = axisSign(ix, cellsX, true);
      const mx = signX === -1 ? 1 : ix;
      const dx = rx + jitterCoord(signX, mx, my, jitter, seed) - gx;
      const dy = dyBase + jitterCoord(signY, mx, my, jitter, seedY);
      const d2 = dx * dx + dy * dy;
      if (d2 < f1Sq) {
        f2Sq = f1Sq;
        f1Sq = d2;
        bestIx = ix;
        bestIy = iy;
      } else if (d2 < f2Sq) {
        f2Sq = d2;
      }
    }
  }
  const f1 = Math.sqrt(f1Sq);
  const f2 = Math.sqrt(f2Sq);
  return {
    f1,
    f2,
    edge: f2 - f1,
    cellHash: latticeHash(bestIx, bestIy, seed + 193),
    cellHash2: latticeHash(bestIx, bestIy, seed + 311),
  };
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
  if (borderSafe) return periodicVoronoiBorderSafe(u, v, cellsX, cellsY, jitter, seed);
  const gx = (u - Math.floor(u)) * cellsX;
  const gy = (v - Math.floor(v)) * cellsY;
  const cx = Math.floor(gx);
  const cy = Math.floor(gy);
  const seedY = seed + 79;
  let f1Sq = 81;
  let f2Sq = 81;
  let bestIx = 0;
  let bestIy = 0;
  for (let oy = -1; oy <= 1; oy += 1) {
    const ry = cy + oy;
    const iy = ry < 0 ? ry + cellsY : ry >= cellsY ? ry - cellsY : ry;
    const dyBase = ry - gy;
    for (let ox = -1; ox <= 1; ox += 1) {
      const rx = cx + ox;
      const ix = rx < 0 ? rx + cellsX : rx >= cellsX ? rx - cellsX : rx;
      const dx = rx + 0.5 + (latticeHash(ix, iy, seed) - 0.5) * jitter - gx;
      const dy = dyBase + 0.5 + (latticeHash(ix, iy, seedY) - 0.5) * jitter;
      const d2 = dx * dx + dy * dy;
      if (d2 < f1Sq) {
        f2Sq = f1Sq;
        f1Sq = d2;
        bestIx = ix;
        bestIy = iy;
      } else if (d2 < f2Sq) {
        f2Sq = d2;
      }
    }
  }
  const f1 = Math.sqrt(f1Sq);
  const f2 = Math.sqrt(f2Sq);
  return {
    f1,
    f2,
    edge: f2 - f1,
    cellHash: latticeHash(bestIx, bestIy, seed + 193),
    cellHash2: latticeHash(bestIx, bestIy, seed + 311),
  };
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

const horizonSin = (dz: number, distSq: number): number =>
  dz > 0 ? dz / Math.sqrt(distSq + dz * dz) : 0;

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
  const radii = scaledCavityRadii(size);
  const bandCount = radii.length;
  const rWraps = new Int32Array(bandCount);
  const dWraps = new Int32Array(bandCount);
  const axialSqs = new Float64Array(bandCount);
  const diagSqs = new Float64Array(bandCount);
  const invAxials = new Float64Array(bandCount);
  const invDiags = new Float64Array(bandCount);
  for (let b = 0; b < bandCount; b += 1) {
    const r = radii[b]!;
    const d = Math.max(1, Math.round(r * Math.SQRT1_2));
    const axial = r * invSize;
    const diag = d * Math.SQRT2 * invSize;
    rWraps[b] = r % size;
    dWraps[b] = d % size;
    axialSqs[b] = axial * axial;
    diagSqs[b] = diag * diag;
    invAxials[b] = 1 / axial;
    invDiags[b] = 1 / diag;
  }
  const rTab = buildBandWraps(rWraps, size);
  const dTab = buildBandWraps(dWraps, size);
  const halfRelief = reliefDepthM * 0.5;
  const rowPRs = new Int32Array(bandCount);
  const rowMRs = new Int32Array(bandCount);
  const rowPDs = new Int32Array(bandCount);
  const rowMDs = new Int32Array(bandCount);
  for (let y = 0; y < size; y += 1) {
    const rowC = y * size;
    for (let b = 0; b < bandCount; b += 1) {
      const off = b * size + y;
      rowPRs[b] = rTab.plus[off]! * size;
      rowMRs[b] = rTab.minus[off]! * size;
      rowPDs[b] = dTab.plus[off]! * size;
      rowMDs[b] = dTab.minus[off]! * size;
    }
    for (let x = 0; x < size; x += 1) {
      const cScaled = height[rowC + x]! * reliefDepthM;
      let sE = 0;
      let dzE = 0;
      let sqE = 0;
      let sN = 0;
      let dzN = 0;
      let sqN = 0;
      let sNE = 0;
      let dzNE = 0;
      let sqNE = 0;
      let sNW = 0;
      let dzNW = 0;
      let sqNW = 0;
      for (let b = 0; b < bandCount; b += 1) {
        const off = b * size + x;
        const xPR = rTab.plus[off]!;
        const xMR = rTab.minus[off]!;
        const xPD = dTab.plus[off]!;
        const xMD = dTab.minus[off]!;
        const yPR = rowPRs[b]!;
        const yMR = rowMRs[b]!;
        const yPD = rowPDs[b]!;
        const yMD = rowMDs[b]!;
        const invAxial = invAxials[b]!;
        const invDiag = invDiags[b]!;
        const aSq = axialSqs[b]!;
        const dSq = diagSqs[b]!;
        let dz = (height[rowC + xPR]! + height[rowC + xMR]!) * halfRelief - cScaled;
        if (dz * invAxial > sE) {
          sE = dz * invAxial;
          dzE = dz;
          sqE = aSq;
        }
        dz = (height[yPR + x]! + height[yMR + x]!) * halfRelief - cScaled;
        if (dz * invAxial > sN) {
          sN = dz * invAxial;
          dzN = dz;
          sqN = aSq;
        }
        dz = (height[yPD + xPD]! + height[yMD + xMD]!) * halfRelief - cScaled;
        if (dz * invDiag > sNE) {
          sNE = dz * invDiag;
          dzNE = dz;
          sqNE = dSq;
        }
        dz = (height[yPD + xMD]! + height[yMD + xPD]!) * halfRelief - cScaled;
        if (dz * invDiag > sNW) {
          sNW = dz * invDiag;
          dzNW = dz;
          sqNW = dSq;
        }
      }
      const occ =
        (horizonSin(dzE, sqE) +
          horizonSin(dzN, sqN) +
          horizonSin(dzNE, sqNE) +
          horizonSin(dzNW, sqNW)) *
        0.25;
      ao[rowC + x] = clampRange(1 - occ * aoStrength, CAVITY_AO_FLOOR, 1);
    }
  }
  return ao;
};

const BASIN_REF_RADII = [2, 6, 12] as const;

const fillBasinRow3 = (
  heightNorm: Float32Array,
  ao: Float32Array,
  out: Float32Array,
  size: number,
  rowC: number,
  rPlus: Int32Array,
  rMinus: Int32Array,
  rowPs: Int32Array,
  rowMs: Int32Array,
  reliefDepthM: number,
  depthNorm: number,
  aoSpan: number,
): void => {
  const rP0 = rowPs[0]!;
  const rM0 = rowMs[0]!;
  const rP1 = rowPs[1]!;
  const rM1 = rowMs[1]!;
  const rP2 = rowPs[2]!;
  const rM2 = rowMs[2]!;
  const s2 = size * 2;
  for (let x = 0; x < size; x += 1) {
    const i = rowC + x;
    const c = heightNorm[i]!;
    let concavity = 0;
    const d0 =
      ((heightNorm[rowC + rPlus[x]!]! +
        heightNorm[rowC + rMinus[x]!]! +
        heightNorm[rP0 + x]! +
        heightNorm[rM0 + x]!) *
        0.25 -
        c) *
      reliefDepthM;
    if (d0 > concavity) concavity = d0;
    const x1 = x + size;
    const d1 =
      ((heightNorm[rowC + rPlus[x1]!]! +
        heightNorm[rowC + rMinus[x1]!]! +
        heightNorm[rP1 + x]! +
        heightNorm[rM1 + x]!) *
        0.25 -
        c) *
      reliefDepthM;
    if (d1 > concavity) concavity = d1;
    const x2 = x + s2;
    const d2 =
      ((heightNorm[rowC + rPlus[x2]!]! +
        heightNorm[rowC + rMinus[x2]!]! +
        heightNorm[rP2 + x]! +
        heightNorm[rM2 + x]!) *
        0.25 -
        c) *
      reliefDepthM;
    if (d2 > concavity) concavity = d2;
    if (concavity <= 1e-5) continue;
    const aoCavity = clampRange((1 - ao[i]!) / aoSpan, 0, 1);
    const hBasin = clampRange(concavity / depthNorm, 0, 1);
    const t = clampRange((hBasin * 0.65 + aoCavity * 0.35 - 0.14) / 0.66, 0, 1);
    out[i] = t * t * (3 - 2 * t);
  }
};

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
  const radCount = radii.length;
  const rWraps = new Int32Array(radCount);
  for (let b = 0; b < radCount; b += 1) rWraps[b] = radii[b]! % size;
  const rTab = buildBandWraps(rWraps, size);
  const rowPs = new Int32Array(radCount);
  const rowMs = new Int32Array(radCount);
  const depthNorm = Math.max(0.004, reliefDepthM * 0.25);
  const aoSpan = 1 - CAVITY_AO_FLOOR;
  const rPlus = rTab.plus;
  const rMinus = rTab.minus;
  for (let y = 0; y < size; y += 1) {
    const rowC = y * size;
    for (let b = 0; b < radCount; b += 1) {
      const off = b * size + y;
      rowPs[b] = rPlus[off]! * size;
      rowMs[b] = rMinus[off]! * size;
    }
    if (radCount === 3) {
      fillBasinRow3(
        heightNorm,
        ao,
        out,
        size,
        rowC,
        rPlus,
        rMinus,
        rowPs,
        rowMs,
        reliefDepthM,
        depthNorm,
        aoSpan,
      );
      continue;
    }
    for (let x = 0; x < size; x += 1) {
      const c = heightNorm[rowC + x]!;
      let concavity = 0;
      for (let b = 0; b < radCount; b += 1) {
        const off = b * size + x;
        const avg =
          (heightNorm[rowC + rPlus[off]!]! +
            heightNorm[rowC + rMinus[off]!]! +
            heightNorm[rowPs[b]! + x]! +
            heightNorm[rowMs[b]! + x]!) *
          0.25;
        const diff = (avg - c) * reliefDepthM;
        if (diff > concavity) concavity = diff;
      }
      if (concavity <= 1e-5) continue;
      const aoCavity = clampRange((1 - ao[rowC + x]!) / aoSpan, 0, 1);
      const hBasin = clampRange(concavity / depthNorm, 0, 1);
      // Dead-zone suppresses flat/micro-rippled dry surfaces while preserving recessed seams & basins.
      const t = clampRange((hBasin * 0.65 + aoCavity * 0.35 - 0.14) / 0.66, 0, 1);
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
