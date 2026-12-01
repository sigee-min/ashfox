export const clamp01 = (v: number): number => (v < 0 ? 0 : v > 1 ? 1 : v);

export const smoothstep = (edge0: number, edge1: number, x: number): number => {
  if (edge0 === edge1) return x < edge0 ? 0 : 1;
  const t = clamp01((x - edge0) / (edge1 - edge0));
  return t * t * (3 - 2 * t);
};

export const smin = (a: number, b: number, k: number): number => {
  if (k <= 1e-5) return Math.min(a, b);
  const h = clamp01(0.5 + (0.5 * (b - a)) / k);
  return b * (1 - h) + a * h - k * h * (1 - h);
};

export const smax = (a: number, b: number, k: number): number => -smin(-a, -b, k);

export const createRng = (seed: number): (() => number) => {
  let state = (seed | 0) ^ 0x9e3779b9;
  if (state === 0) state = 0x6d2b79f5;
  return () => {
    state = (state + 0x6d2b79f5) | 0;
    let t = Math.imul(state ^ (state >>> 15), 1 | state);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
};

export const hash2d = (ix: number, iz: number, seed: number): number => {
  let h = (Math.imul(ix, 374761393) + Math.imul(iz, 668265263) + Math.imul(seed, 1442695041)) | 0;
  h = Math.imul(h ^ (h >>> 13), 1274126177);
  return ((h ^ (h >>> 16)) >>> 0) / 4294967296;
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
    const sx = x * freq;
    const sz = z * freq;
    const ix = Math.floor(sx);
    const iz = Math.floor(sz);
    const fx = sx - ix;
    const fz = sz - iz;
    const ux = fx * fx * (3 - 2 * fx);
    const uz = fz * fz * (3 - 2 * fz);
    const oSeed = seed + i * 1013;
    const a = hash2d(ix, iz, oSeed);
    const b = hash2d(ix + 1, iz, oSeed);
    const c = hash2d(ix, iz + 1, oSeed);
    const d = hash2d(ix + 1, iz + 1, oSeed);
    const v = (a + (b - a) * ux + (c - a) * uz + (a - b - c + d) * ux * uz) * 2 - 1;
    sum += amp * v;
    norm += amp;
    amp *= gain;
    freq *= lacunarity;
  }
  return norm > 0 ? sum / norm : 0;
};

export const ridgedFbm2d = (x: number, z: number, seed: number, octaves = 4): number => {
  let sum = 0;
  let amp = 0.5;
  let freq = 1;
  let norm = 0;
  for (let i = 0; i < octaves; i += 1) {
    const sx = x * freq;
    const sz = z * freq;
    const ix = Math.floor(sx);
    const iz = Math.floor(sz);
    const fx = sx - ix;
    const fz = sz - iz;
    const ux = fx * fx * (3 - 2 * fx);
    const uz = fz * fz * (3 - 2 * fz);
    const oSeed = seed + i * 1973;
    const a = hash2d(ix, iz, oSeed);
    const b = hash2d(ix + 1, iz, oSeed);
    const c = hash2d(ix, iz + 1, oSeed);
    const d = hash2d(ix + 1, iz + 1, oSeed);
    const v = (a + (b - a) * ux + (c - a) * uz + (a - b - c + d) * ux * uz) * 2 - 1;
    const n = 1 - Math.abs(v);
    sum += amp * n * n;
    norm += amp;
    amp *= 0.5;
    freq *= 2.07;
  }
  return norm > 0 ? sum / norm : 0;
};

export const sampleGridBilinear = (
  grid: Float32Array,
  gridSize: number,
  size: number,
  wx: number,
  wz: number,
): number => {
  const half = size * 0.5;
  const cellSize = size / (gridSize - 1);
  const gx = Math.max(0, Math.min(gridSize - 1.0001, (wx + half) / cellSize));
  const gz = Math.max(0, Math.min(gridSize - 1.0001, (wz + half) / cellSize));
  const x0 = Math.floor(gx);
  const z0 = Math.floor(gz);
  const fx = gx - x0;
  const fz = gz - z0;
  const row0 = z0 * gridSize;
  const row1 = (z0 + 1) * gridSize;
  const h00 = grid[row0 + x0]!;
  const h10 = grid[row0 + x0 + 1]!;
  const h01 = grid[row1 + x0]!;
  const h11 = grid[row1 + x0 + 1]!;
  return h00 * (1 - fx) * (1 - fz) + h10 * fx * (1 - fz) + h01 * (1 - fx) * fz + h11 * fx * fz;
};

export const gridWorldCoord = (index: number, gridSize: number, size: number): number =>
  -size * 0.5 + (index / (gridSize - 1)) * size;

export const computeWorldBaseStep = (size: number, chunkSize: number, gridSize: number): number => {
  const cellSize = size / Math.max(1, gridSize - 1);
  return chunkSize <= 64 || cellSize === 1 ? 1 : Math.max(1, Math.round(cellSize));
};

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
  return Math.round(sampleGridBilinear(heights, gridSize, size, colX, colZ));
};

const sampleOverlandArc = (
  points: readonly (readonly [number, number, number])[],
  heights: Float32Array,
  riverMask: Float32Array,
  gridSize: number,
  size: number,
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
    if (sampleGridBilinear(riverMask, gridSize, size, p[0], p[2]) >= 0.12) continue;
    arc.push(totalArc);
    elev.push(sampleGridBilinear(heights, gridSize, size, p[0], p[2]));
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
): number => {
  if (points.length < 2) return 0;
  const { arc, elev } = sampleOverlandArc(points, heights, riverMask, gridSize, size);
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
