import { clamp01 } from '@ashfox/internal-contracts';
import { hash2d } from '../../../math/noise';
import type { LinearTriple } from '../../procedural/contract';
import { fract, mixRgb } from '../../procedural/noise';

/** Full correlated per-texel PBR sample emitted by structured material generators. */
export interface MaterialSample {
  readonly height: number;
  readonly rgb: LinearTriple;
  readonly roughness: number;
}

export interface MaterialContext {
  readonly colors: readonly LinearTriple[];
  readonly seed: number;
  readonly size: number;
  readonly quantizeSteps: number;
  readonly noiseScale: number;
}

/** Neutral micro-roughness reference shared across structured material generators. */
export const ROUGHNESS_REF = 0.9;

/** Precomputed tile-invariant properties of a linear color ramp. */
interface RampMeta {
  readonly isNeutralMultiplier: boolean;
  readonly isNaturalStone: boolean;
  readonly isWarmClay: boolean;
  readonly mossTint: LinearTriple;
}

const rampMetaCache = new WeakMap<readonly LinearTriple[], RampMeta>();

export const wrapIdx = (value: number, mod: number): number => {
  if (value >= 0) {
    if (value < mod) return value + 0;
    const r = value - mod;
    return r < mod ? r : value % mod;
  }
  if (value >= -mod) {
    const r = value + mod;
    return r === mod ? 0 : r;
  }
  return ((value % mod) + mod) % mod;
};

export const edgeDist = (x: number): number => Math.abs(fract(x + 0.5) - 0.5);

export const signedHash = (x: number, y: number, seed: number): number =>
  hash2d(x, y, seed) * 2 - 1;

const clampRgb = (r: number, g: number, b: number): LinearTriple => [
  clamp01(r),
  clamp01(g),
  clamp01(b),
];

export const scaleRgb = (c: LinearTriple, s: number): LinearTriple =>
  clampRgb(c[0] * s, c[1] * s, c[2] * s);

export const shiftRgbWarmth = (c: LinearTriple, warm: number, value: number): LinearTriple =>
  clampRgb(
    c[0] * value * (1 + warm * 0.16),
    c[1] * value * (1 + warm * 0.03),
    c[2] * value * (1 - warm * 0.14),
  );

export const rgbLuma = (c: LinearTriple): number => 0.2126 * c[0] + 0.7152 * c[1] + 0.0722 * c[2];

/** Detects neutral high-value multiplier ramps used by vertex-tinted props. */
const isNeutralMultiplierRamp = (colors: readonly LinearTriple[]): boolean => {
  let lumaSum = 0;
  for (const c of colors) {
    const hi = Math.max(c[0], c[1], c[2]);
    const lo = Math.min(c[0], c[1], c[2]);
    if (hi - lo > 0.012) return false;
    lumaSum += rgbLuma(c);
  }
  return lumaSum / Math.max(1, colors.length) > 0.45;
};

/** Returns cached tile-invariant metadata for a linear color ramp. */
export const getRampMeta = (colors: readonly LinearTriple[]): RampMeta => {
  let meta = rampMetaCache.get(colors);
  if (!meta) {
    const isNeutralMultiplier = isNeutralMultiplierRamp(colors);
    const mid = colors[Math.floor(colors.length / 2)]!;
    const hi = Math.max(mid[0], mid[1], mid[2]);
    const lo = Math.min(mid[0], mid[1], mid[2]);
    const sat = hi <= 1e-5 ? 1 : (hi - lo) / hi;
    const isNaturalStone = !isNeutralMultiplier && hi > 1e-5 && sat < 0.34 && rgbLuma(mid) < 0.55;
    const isWarmClay = mid[0] > mid[1] * 1.4 && mid[0] > mid[2] * 1.65;
    const dark = colors[0]!;
    const base = Math.max(0.025, rgbLuma(dark) * 0.9);
    const mossTint = clampRgb(base * 0.72, base * 1.18, base * 0.56);
    meta = { isNeutralMultiplier, isNaturalStone, isWarmClay, mossTint };
    rampMetaCache.set(colors, meta);
  }
  return meta;
};

/**
 * Calibrates linear diffuse reflectance into a plausible physical envelope while
 * preserving chromaticity/saturation ratios and leaving neutral prop multipliers untouched.
 */
export const calibrateDiffuse = (
  rgb: LinearTriple,
  colors: readonly LinearTriple[],
  maxLuma = 0.82,
  minLuma = 0.018,
): LinearTriple => {
  if (getRampMeta(colors).isNeutralMultiplier) return rgb;
  const luma = rgbLuma(rgb);
  if (luma <= 1e-6) return [minLuma, minLuma, minLuma];
  if (luma < minLuma) {
    const s = minLuma / luma;
    return clampRgb(rgb[0] * s, rgb[1] * s, rgb[2] * s);
  }
  if (luma > maxLuma) {
    const s = maxLuma / luma;
    return clampRgb(rgb[0] * s, rgb[1] * s, rgb[2] * s);
  }
  return rgb;
};

/** Scalar quantize + diffuse calibration emitting a single allocated LinearTriple. */
export const finalizeRgb = (
  r: number,
  g: number,
  b: number,
  isNeutralMultiplier: boolean,
  quantizeSteps: number,
  maxLuma = 0.82,
  minLuma = 0.018,
): LinearTriple => {
  let qr = r;
  let qg = g;
  let qb = b;
  if (quantizeSteps > 0) {
    qr = Math.round(clamp01(qr) * quantizeSteps) / quantizeSteps;
    qg = Math.round(clamp01(qg) * quantizeSteps) / quantizeSteps;
    qb = Math.round(clamp01(qb) * quantizeSteps) / quantizeSteps;
  }
  if (isNeutralMultiplier) return [qr, qg, qb];
  const luma = 0.2126 * qr + 0.7152 * qg + 0.0722 * qb;
  if (luma <= 1e-6) return [minLuma, minLuma, minLuma];
  if (luma < minLuma) {
    const s = minLuma / luma;
    return clampRgb(qr * s, qg * s, qb * s);
  }
  if (luma > maxLuma) {
    const s = maxLuma / luma;
    return clampRgb(qr * s, qg * s, qb * s);
  }
  return [qr, qg, qb];
};

/** Clamps a noise frequency safely below the tile's Nyquist limit to prevent aliasing (scales natively to 512px). */
export const nyquistFreq = (freq: number, size: number, maxRatio = 0.36): number =>
  Math.max(4, Math.min(Math.round(freq), Math.max(4, Math.floor(size * maxRatio))));

/** High-frequency native-resolution wear and pitting signal in [-1, 1] scaled cleanly up to 512px. */
export const microWear = (u: number, v: number, seed: number, size = 256): number => {
  const baseScale = size >= 512 ? 2 : 1;
  const fPit = nyquistFreq(68 * baseScale, size, 0.32);
  const fFine = nyquistFreq(136 * baseScale, size, 0.36);
  const pit = sampleNoiseRow(wearPitRow, u, v, fPit, fPit, seed + 409) - 0.5;
  const scratch =
    sampleNoiseRow(wearFineRow, u, v, fFine, Math.max(4, Math.floor(fFine * 0.35)), seed + 467) -
    0.5;
  return (pit * 0.65 + scratch * 0.35) * 2;
};

/** Crisp multi-octave mineral aggregate relief in [-1, 1] for stone/brick/plaster faces. */
export const mineralAggregate = (
  u: number,
  v: number,
  seed: number,
  size = 256,
  baseFreq = 28,
): number => {
  const res = size >= 512 ? 2 : 1;
  const f1 = nyquistFreq(baseFreq * res, size, 0.24);
  const f2 = nyquistFreq(baseFreq * 2.1 * res, size, 0.32);
  const f3 = nyquistFreq(baseFreq * 3.8 * res, size, 0.36);
  const n1 = sampleNoiseRow(aggRow1, u, v, f1, f1, seed + 17) - 0.5;
  const n2 = sampleNoiseRow(aggRow2, u, v, f2, f2, seed + 83) - 0.5;
  const n3 = sampleNoiseRow(aggRow3, u, v, f3, f3, seed + 193) - 0.5;
  return (n1 * 0.5 + n2 * 0.32 + n3 * 0.18) * 2;
};

export const sampleRamp = (
  colors: readonly LinearTriple[],
  t: number,
  quantizeSteps: number,
): LinearTriple => {
  const clamped = clamp01(t);
  const q = quantizeSteps > 0 ? Math.round(clamped * quantizeSteps) / quantizeSteps : clamped;
  const scaled = q * (colors.length - 1);
  const lo = Math.min(Math.floor(scaled), colors.length - 2);
  return mixRgb(colors[lo]!, colors[lo + 1]!, scaled - lo);
};

export const quantizeRgb = (rgb: LinearTriple, steps: number): LinearTriple => {
  if (steps <= 0) return rgb;
  return [
    Math.round(clamp01(rgb[0]) * steps) / steps,
    Math.round(clamp01(rgb[1]) * steps) / steps,
    Math.round(clamp01(rgb[2]) * steps) / steps,
  ];
};

interface NoiseRowSlot {
  px: number;
  py: number;
  seed: number;
  v: number;
  row: Float64Array;
}

const makeNoiseRowSlot = (maxPeriod: number): NoiseRowSlot => ({
  px: -1,
  py: -1,
  seed: 0,
  v: NaN,
  row: new Float64Array(maxPeriod + 1),
});

const fillNoiseRow = (
  slot: NoiseRowSlot,
  v: number,
  px: number,
  py: number,
  seed: number,
): void => {
  const fy = (v - Math.floor(v)) * py;
  const y0 = Math.floor(fy);
  const ty = fy - y0;
  const sy = ty * ty * ty * (ty * (ty * 6 - 15) + 10);
  const iy0 = y0 >= py ? 0 : y0;
  const iy1 = iy0 + 1 >= py ? 0 : iy0 + 1;
  if (slot.row.length <= px) slot.row = new Float64Array(px + 1);
  const row = slot.row;
  for (let ix = 0; ix < px; ix += 1) {
    const a = hash2d(ix, iy0, seed);
    row[ix] = a + (hash2d(ix, iy1, seed) - a) * sy;
  }
  row[px] = row[0]!;
  slot.px = px;
  slot.py = py;
  slot.seed = seed;
  slot.v = v;
};

const sampleNoiseRow = (
  slot: NoiseRowSlot,
  u: number,
  v: number,
  px: number,
  py: number,
  seed: number,
): number => {
  if (slot.px !== px || slot.py !== py || slot.seed !== seed || slot.v !== v) {
    fillNoiseRow(slot, v, px, py, seed);
  }
  const fx = (u >= 0 && u < 1 ? u : u - Math.floor(u)) * px;
  const x0 = fx | 0;
  const tx = fx - x0;
  const sx = tx * tx * tx * (tx * (tx * 6 - 15) + 10);
  const ix0 = x0 >= px ? 0 : x0;
  const a = slot.row[ix0]!;
  return a + (slot.row[ix0 + 1]! - a) * sx;
};

const wearPitRow = makeNoiseRowSlot(256);
const wearFineRow = makeNoiseRowSlot(256);
const aggRow1 = makeNoiseRowSlot(256);
const aggRow2 = makeNoiseRowSlot(256);
const aggRow3 = makeNoiseRowSlot(256);
const gritRow1 = makeNoiseRowSlot(256);
const gritRow2 = makeNoiseRowSlot(256);

interface TileNoiseRowSlot {
  px: number;
  py: number;
  seed: number;
  v: number;
  sy: number;
  row0: Float64Array;
  row1: Float64Array;
}

const TILE_NOISE_SLOTS = 64;
const tileNoisePool: TileNoiseRowSlot[] = Array.from({ length: TILE_NOISE_SLOTS }, () => ({
  px: -1,
  py: -1,
  seed: 0,
  v: NaN,
  sy: 0,
  row0: new Float64Array(65),
  row1: new Float64Array(65),
}));

const tileNoiseBucket = (px: number, py: number, seed: number): number =>
  (Math.imul(px ^ (py << 9), 0x9e3779b1) ^ Math.imul(seed, 0x85ebca6b)) >>> 26;

const fillTileNoiseRows = (
  slot: TileNoiseRowSlot,
  v: number,
  px: number,
  py: number,
  seed: number,
): void => {
  const fy = (v - Math.floor(v)) * py;
  const y0 = Math.floor(fy);
  const ty = fy - y0;
  slot.sy = ty * ty * ty * (ty * (ty * 6 - 15) + 10);
  const iy0 = y0 >= py ? 0 : y0;
  const iy1 = iy0 + 1 >= py ? 0 : iy0 + 1;
  if (slot.row0.length <= px) {
    slot.row0 = new Float64Array(px + 1);
    slot.row1 = new Float64Array(px + 1);
  }
  const r0 = slot.row0;
  const r1 = slot.row1;
  for (let ix = 0; ix < px; ix += 1) {
    r0[ix] = hash2d(ix, iy0, seed);
    r1[ix] = hash2d(ix, iy1, seed);
  }
  r0[px] = r0[0]!;
  r1[px] = r1[0]!;
  slot.px = px;
  slot.py = py;
  slot.seed = seed;
  slot.v = v;
};

/** Fast toroidal value noise in [0, 1] using pre-rounded positive integer periods. */
export const tileNoiseInt = (
  u: number,
  v: number,
  px: number,
  py: number,
  seed: number,
): number => {
  const bucket = tileNoiseBucket(px, py, seed);
  let slot = tileNoisePool[bucket]!;
  if (slot.px !== px || slot.py !== py || slot.seed !== seed || slot.v !== v) {
    const alt = tileNoisePool[bucket ^ 1]!;
    if (alt.px === px && alt.py === py && alt.seed === seed && alt.v === v) {
      slot = alt;
    } else {
      if (slot.v === v) slot = alt;
      fillTileNoiseRows(slot, v, px, py, seed);
    }
  }
  const fx = (u >= 0 && u < 1 ? u : u - Math.floor(u)) * px;
  const x0 = fx | 0;
  const tx = fx - x0;
  const sx = tx * tx * tx * (tx * (tx * 6 - 15) + 10);
  const ix0 = x0 >= px ? 0 : x0;
  const r0 = slot.row0;
  const r1 = slot.row1;
  const a = r0[ix0]!;
  const ab = a + (r0[ix0 + 1]! - a) * sx;
  const c = r1[ix0]!;
  const cd = c + (r1[ix0 + 1]! - c) * sx;
  return ab + (cd - ab) * slot.sy;
};

/** Nyquist-filtered high-frequency secondary mineral grit in [-1, 1] without cloud blobs. */
export const microGrit = (u: number, v: number, freq: number, seed: number, size = 256): number => {
  const f1 = nyquistFreq(freq, size, 0.32);
  const f2 = nyquistFreq(freq * 2, size, 0.44);
  const n1 = sampleNoiseRow(gritRow1, u, v, f1, f1, seed);
  if (f2 <= f1) return (n1 - 0.5) * 2;
  const n2 = sampleNoiseRow(gritRow2, u, v, f2, f2, seed + 73);
  return (n1 * 0.62 + n2 * 0.38 - 0.5) * 2;
};

/** Precomputed toroidal Voronoi cell grid (bounded cache) matching `periodicVoronoi2` bit-for-bit. */
interface VoronoiGrid {
  readonly cellsX: number;
  readonly cellsY: number;
  readonly jitter: number;
  readonly seed: number;
  readonly dxOff: Float64Array;
  readonly dyOff: Float64Array;
  readonly h1: Float64Array;
  readonly h2: Float64Array;
}

export interface VoronoiOut {
  f1Sq: number;
  f2Sq: number;
  f1: number;
  edge: number;
  cellHash: number;
  cellHash2: number;
}

const MAX_VORONOI_CACHE = 4;
const voronoiCache: VoronoiGrid[] = [];
let lastVoronoiGrid: VoronoiGrid | undefined;

export const getVoronoiGrid = (
  cellsX: number,
  cellsY: number,
  jitter: number,
  seed: number,
): VoronoiGrid => {
  const last = lastVoronoiGrid;
  if (
    last &&
    last.cellsX === cellsX &&
    last.cellsY === cellsY &&
    last.jitter === jitter &&
    last.seed === seed
  ) {
    return last;
  }
  for (let i = 0; i < voronoiCache.length; i += 1) {
    const entry = voronoiCache[i]!;
    if (
      entry.cellsX === cellsX &&
      entry.cellsY === cellsY &&
      entry.jitter === jitter &&
      entry.seed === seed
    ) {
      lastVoronoiGrid = entry;
      return entry;
    }
  }
  const total = cellsX * cellsY;
  const dxOff = new Float64Array(total);
  const dyOff = new Float64Array(total);
  const h1 = new Float64Array(total);
  const h2 = new Float64Array(total);
  const seedY = seed + 79;
  const seedH1 = seed + 193;
  const seedH2 = seed + 311;
  for (let iy = 0; iy < cellsY; iy += 1) {
    const row = iy * cellsX;
    for (let ix = 0; ix < cellsX; ix += 1) {
      const idx = row + ix;
      dxOff[idx] = 0.5 + (hash2d(ix, iy, seed) - 0.5) * jitter;
      dyOff[idx] = 0.5 + (hash2d(ix, iy, seedY) - 0.5) * jitter;
      h1[idx] = hash2d(ix, iy, seedH1);
      h2[idx] = hash2d(ix, iy, seedH2);
    }
  }
  const grid: VoronoiGrid = { cellsX, cellsY, jitter, seed, dxOff, dyOff, h1, h2 };
  if (total <= 4096) {
    if (voronoiCache.length >= MAX_VORONOI_CACHE) voronoiCache.shift();
    voronoiCache.push(grid);
  }
  lastVoronoiGrid = grid;
  return grid;
};

const evalVoronoiWrap = (
  gx: number,
  gy: number,
  cx: number,
  cy: number,
  grid: VoronoiGrid,
  out: VoronoiOut,
  withF1: boolean,
): void => {
  const { cellsX, cellsY, dxOff, dyOff, h1, h2 } = grid;
  let f1Sq = 81;
  let f2Sq = 81;
  let bestIdx = 0;
  for (let oy = -1; oy <= 1; oy += 1) {
    const ry = cy + oy;
    const iy = ry < 0 ? ry + cellsY : ry >= cellsY ? ry - cellsY : ry;
    const row = iy * cellsX;
    const dyBase = ry - gy;
    for (let ox = -1; ox <= 1; ox += 1) {
      const rx = cx + ox;
      const ix = rx < 0 ? rx + cellsX : rx >= cellsX ? rx - cellsX : rx;
      const idx = row + ix;
      const dx = rx + dxOff[idx]! - gx;
      const dy = dyBase + dyOff[idx]!;
      const d2 = dx * dx + dy * dy;
      if (d2 < f1Sq) {
        f2Sq = f1Sq;
        f1Sq = d2;
        bestIdx = idx;
      } else if (d2 < f2Sq) {
        f2Sq = d2;
      }
    }
  }
  const f1 = Math.sqrt(f1Sq);
  const f2 = Math.sqrt(f2Sq);
  out.f1Sq = f1Sq;
  out.f2Sq = f2Sq;
  out.f1 = withF1 ? f1 : 0;
  out.edge = f2 - f1;
  out.cellHash = h1[bestIdx]!;
  out.cellHash2 = h2[bestIdx]!;
};

/** Zero-allocation toroidal Voronoi query using a precomputed `VoronoiGrid`. */
export const evalVoronoiGrid = (
  u: number,
  v: number,
  grid: VoronoiGrid,
  out: VoronoiOut,
  withF1 = false,
): void => {
  const { cellsX, cellsY, dxOff, dyOff, h1, h2 } = grid;
  const gx = (u >= 0 && u < 1 ? u : u - Math.floor(u)) * cellsX;
  const gy = (v >= 0 && v < 1 ? v : v - Math.floor(v)) * cellsY;
  const cx = gx | 0;
  const cy = gy | 0;
  if (cx <= 0 || cx + 1 >= cellsX || cy <= 0 || cy + 1 >= cellsY) {
    evalVoronoiWrap(gx, gy, cx, cy, grid, out, withF1);
    return;
  }
  let f1Sq = 81;
  let f2Sq = 81;
  let bestIdx = 0;
  for (let oy = -1; oy <= 1; oy += 1) {
    const ry = cy + oy;
    const row = ry * cellsX;
    const dyBase = ry - gy;
    for (let ox = -1; ox <= 1; ox += 1) {
      const rx = cx + ox;
      const idx = row + rx;
      const dx = rx + dxOff[idx]! - gx;
      const dy = dyBase + dyOff[idx]!;
      const d2 = dx * dx + dy * dy;
      if (d2 < f1Sq) {
        f2Sq = f1Sq;
        f1Sq = d2;
        bestIdx = idx;
      } else if (d2 < f2Sq) {
        f2Sq = d2;
      }
    }
  }
  const f1 = Math.sqrt(f1Sq);
  const f2 = Math.sqrt(f2Sq);
  out.f1Sq = f1Sq;
  out.f2Sq = f2Sq;
  out.f1 = withF1 ? f1 : 0;
  out.edge = f2 - f1;
  out.cellHash = h1[bestIdx]!;
  out.cellHash2 = h2[bestIdx]!;
};
