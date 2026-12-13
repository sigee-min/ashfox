import { clamp01 } from '@ashfox/internal-contracts';
import { computeWorldBaseStep } from '../../project/world/limits';

const smin = (a: number, b: number, k: number): number => {
  if (k <= 1e-5) return Math.min(a, b);
  const h = clamp01(0.5 + (0.5 * (b - a)) / k);
  return b * (1 - h) + a * h - k * h * (1 - h);
};

export const smax = (a: number, b: number, k: number): number => -smin(-a, -b, k);

export const hash2d = (ix: number, iz: number, seed: number): number => {
  let h = (Math.imul(ix, 374761393) + Math.imul(iz, 668265263) + Math.imul(seed, 1442695041)) | 0;
  h = Math.imul(h ^ (h >>> 13), 1274126177);
  return ((h ^ (h >>> 16)) >>> 0) / 4294967296;
};

const valueNoise2d = (sx: number, sz: number, oSeed: number): number => {
  const ix = Math.floor(sx);
  const iz = Math.floor(sz);
  const fx = sx - ix;
  const fz = sz - iz;
  const ux = fx * fx * (3 - 2 * fx);
  const uz = fz * fz * (3 - 2 * fz);
  const a = hash2d(ix, iz, oSeed);
  const b = hash2d(ix + 1, iz, oSeed);
  const c = hash2d(ix, iz + 1, oSeed);
  const d = hash2d(ix + 1, iz + 1, oSeed);
  return (a + (b - a) * ux + (c - a) * uz + (a - b - c + d) * ux * uz) * 2 - 1;
};

export const fbm2d = (
  x: number,
  z: number,
  seed: number,
  octaves = 4,
  lacunarity = 2.02,
  gain = 0.5,
): number => {
  let sum = 0;
  let amp = 0.5;
  let freq = 1;
  let norm = 0;
  for (let i = 0; i < octaves; i += 1) {
    sum += amp * valueNoise2d(x * freq, z * freq, seed + i * 1013);
    norm += amp;
    amp *= gain;
    freq *= lacunarity;
  }
  return norm > 0 ? sum / norm : 0;
};

/** Musgrave ridged multifractal noise in [0, 1] for sharp alpine arêtes and drainage divides. */
export const ridgedMultifractal2d = (
  x: number,
  z: number,
  seed: number,
  octaves = 5,
  lacunarity = 2.08,
  gain = 0.52,
): number => {
  let sum = 0;
  let amp = 0.5;
  let freq = 1;
  let weight = 1;
  let norm = 0;
  for (let i = 0; i < octaves; i += 1) {
    const n = valueNoise2d(x * freq, z * freq, seed + i * 1619);
    let signal = 1 - Math.abs(n);
    signal = signal * signal * weight;
    weight = clamp01(signal * 1.9);
    sum += amp * signal;
    norm += amp;
    amp *= gain;
    freq *= lacunarity;
  }
  return norm > 0 ? clamp01(sum / norm) : 0;
};

/** Domain-warped ridged multifractal returning [0, 1] for tectonic ridges and spurs. */
export const warpedRidged2d = (
  wx: number,
  wz: number,
  freq: number,
  seed: number,
  warpAmpM = 18,
  octaves = 5,
): number => {
  const dx = fbm2d(wx * freq * 0.55, wz * freq * 0.55, seed + 313, 3) * warpAmpM;
  const dz = fbm2d(wx * freq * 0.55, wz * freq * 0.55, seed + 617, 3) * warpAmpM;
  return ridgedMultifractal2d((wx + dx) * freq, (wz + dz) * freq, seed + 911, octaves);
};

export type HeightGrid = Float32Array | ((index: number) => number);

const readGridCell = (grid: HeightGrid, index: number): number =>
  typeof grid === 'function' ? grid(index) : grid[index]!;

/** Grid coordinates in [0, gridSize - 1], with at least two samples per axis. */
export const sampleCellBilinear = (
  heights: HeightGrid,
  gridSize: number,
  x: number,
  z: number,
  gradient?: Float64Array,
): number => {
  const ix = Math.min(gridSize - 2, Math.floor(x));
  const iz = Math.min(gridSize - 2, Math.floor(z));
  const u = x - ix;
  const v = z - iz;
  const row0 = iz * gridSize;
  const row1 = row0 + gridSize;
  const h00 = readGridCell(heights, row0 + ix);
  const h10 = readGridCell(heights, row0 + ix + 1);
  const h01 = readGridCell(heights, row1 + ix);
  const h11 = readGridCell(heights, row1 + ix + 1);
  if (gradient) {
    gradient[0] = (h10 - h00) * (1 - v) + (h11 - h01) * v;
    gradient[1] = (h01 - h00) * (1 - u) + (h11 - h10) * u;
  }
  return h00 * (1 - u) * (1 - v) + h10 * u * (1 - v) + h01 * (1 - u) * v + h11 * u * v;
};

export const sampleGridBilinear = (
  grid: HeightGrid,
  gridSize: number,
  size: number,
  wx: number,
  wz: number,
): number => {
  if (gridSize === 1) return readGridCell(grid, 0);
  const half = size * 0.5;
  const last = gridSize - 1;
  const cellSize = size / last;
  const gx = wx >= half ? last : Math.max(0, (wx + half) / cellSize);
  const gz = wz >= half ? last : Math.max(0, (wz + half) / cellSize);
  return sampleCellBilinear(grid, gridSize, gx, gz);
};

export const gridWorldCoord = (index: number, gridSize: number, size: number): number =>
  -size * 0.5 + (index / (gridSize - 1)) * size;

export const sampleVoxelColumnElevation = (
  heights: Float32Array,
  gridSize: number,
  size: number,
  chunkSize: number,
  wx: number,
  wz: number,
): number => {
  const half = size * 0.5;
  const baseStep = computeWorldBaseStep(size, chunkSize, gridSize);
  const n = Math.max(1, Math.round(chunkSize / baseStep));
  const actualStep = chunkSize / n;
  const maxChunk = Math.max(0, Math.round(size / chunkSize) - 1);
  const cx = Math.max(0, Math.min(maxChunk, Math.floor((wx + half) / chunkSize)));
  const cz = Math.max(0, Math.min(maxChunk, Math.floor((wz + half) / chunkSize)));
  const originX = -half + cx * chunkSize;
  const originZ = -half + cz * chunkSize;
  const lx = Math.max(0, Math.min(n - 1, Math.floor((wx - originX) / actualStep)));
  const lz = Math.max(0, Math.min(n - 1, Math.floor((wz - originZ) / actualStep)));
  const colX = originX + (lx + 0.5) * actualStep;
  const colZ = originZ + (lz + 0.5) * actualStep;
  return Math.round(sampleGridBilinear(heights, gridSize, size, colX, colZ)) || 0;
};

const sampleOverlandArc = (
  points: readonly (readonly [number, number, number])[],
  heights: Float32Array,
  riverMask: Float32Array,
  gridSize: number,
  size: number,
  skipDeck?: (x: number, z: number) => boolean,
  sampleTunnelY?: (x: number, z: number) => number | null,
): { readonly arc: number[]; readonly elev: number[] } => {
  const arc: number[] = [];
  const elev: number[] = [];
  let totalArc = 0;
  for (let i = 0; i < points.length; i += 1) {
    const p = points[i]!;
    if (i > 0) {
      const prev = points[i - 1]!;
      totalArc += Math.hypot(p[0] - prev[0], p[2] - prev[2]);
    }
    if (sampleGridBilinear(riverMask, gridSize, size, p[0], p[2]) >= 0.02) continue;
    if (skipDeck?.(p[0], p[2])) continue;
    const tunY = sampleTunnelY?.(p[0], p[2]);
    arc.push(totalArc);
    elev.push(tunY ?? sampleGridBilinear(heights, gridSize, size, p[0], p[2]));
  }
  return { arc, elev };
};

export const measureRoadTerrainSlope = (
  points: readonly (readonly [number, number, number])[],
  maxSlopeLimit: number,
  heights: Float32Array,
  riverMask: Float32Array,
  gridSize: number,
  size: number,
  skipDeck?: (x: number, z: number) => boolean,
  sampleTunnelY?: (x: number, z: number) => number | null,
): number => {
  if (points.length < 2) return 0;
  const { arc, elev } = sampleOverlandArc(
    points,
    heights,
    riverMask,
    gridSize,
    size,
    skipDeck,
    sampleTunnelY,
  );
  if (arc.length < 2) return 0;
  const totalLen = arc[arc.length - 1]! - arc[0]!;
  if (totalLen <= 1e-4) return 0;
  const minSpan = Math.max(
    8,
    Math.min(totalLen, Math.ceil(1.0 / Math.max(0.04, maxSlopeLimit * 0.22))),
  );
  let maxSlope = 0;
  let j = 1;
  for (let i = 0; i < arc.length - 1; i += 1) {
    while (j < arc.length - 1 && arc[j]! - arc[i]! < minSpan - 1e-4) j += 1;
    const ds = arc[j]! - arc[i]!;
    if (ds >= minSpan - 1e-4 || (i === 0 && j === arc.length - 1)) {
      maxSlope = Math.max(maxSlope, Math.abs(elev[j]! - elev[i]!) / ds);
    }
  }
  return maxSlope;
};
