import type { WorldErosionSpec } from '../../project/world/contract';
import { createRng } from './noise';

interface DropletBrush {
  readonly offsets: readonly number[];
  readonly weights: readonly number[];
}

const buildErosionBrush = (gridSize: number, radius = 2): DropletBrush => {
  const offsets: number[] = [];
  const rawWeights: number[] = [];
  let sum = 0;
  for (let dz = -radius; dz <= radius; dz += 1) {
    for (let dx = -radius; dx <= radius; dx += 1) {
      const d = Math.hypot(dx, dz);
      if (d > radius) continue;
      const w = Math.max(0, radius - d);
      offsets.push(dz * gridSize + dx);
      rawWeights.push(w);
      sum += w;
    }
  }
  return { offsets, weights: rawWeights.map((w) => (sum > 0 ? w / sum : 0)) };
};

const sampleHeightAndGrad = (heights: Float32Array, gridSize: number, x: number, z: number) => {
  const ix = Math.floor(x);
  const iz = Math.floor(z);
  const u = x - ix;
  const v = z - iz;
  const row0 = iz * gridSize;
  const row1 = (iz + 1) * gridSize;
  const h00 = heights[row0 + ix]!;
  const h10 = heights[row0 + ix + 1]!;
  const h01 = heights[row1 + ix]!;
  const h11 = heights[row1 + ix + 1]!;
  return {
    h: h00 * (1 - u) * (1 - v) + h10 * u * (1 - v) + h01 * (1 - u) * v + h11 * u * v,
    gx: (h10 - h00) * (1 - v) + (h11 - h01) * v,
    gz: (h01 - h00) * (1 - u) + (h11 - h10) * u,
  };
};

const applyBrushDelta = (
  heights: Float32Array,
  gridSize: number,
  cx: number,
  cz: number,
  delta: number,
  brush: DropletBrush,
): void => {
  if (cx < 2 || cz < 2 || cx >= gridSize - 2 || cz >= gridSize - 2) return;
  const centerIdx = cz * gridSize + cx;
  for (let i = 0; i < brush.offsets.length; i += 1) {
    heights[centerIdx + brush.offsets[i]!]! += delta * brush.weights[i]!;
  }
};

const stepSingleDroplet = (
  heights: Float32Array,
  gridSize: number,
  startX: number,
  startZ: number,
  brush: DropletBrush,
  strength: number,
): void => {
  let [x, z, dirX, dirZ, speed, water, sediment] = [startX, startZ, 0, 0, 1, 1, 0];
  const capFactor = 3.2 * Math.min(2, strength);
  for (let step = 0; step < 36; step += 1) {
    const ix = Math.floor(x);
    const iz = Math.floor(z);
    if (ix < 2 || iz < 2 || ix >= gridSize - 3 || iz >= gridSize - 3) break;
    const oldSample = sampleHeightAndGrad(heights, gridSize, x, z);
    dirX = dirX * 0.2 - oldSample.gx * 0.8;
    dirZ = dirZ * 0.2 - oldSample.gz * 0.8;
    const len = Math.hypot(dirX, dirZ);
    if (len < 1e-6) break;
    dirX /= len;
    dirZ /= len;
    const [nx, nz] = [x + dirX, z + dirZ];
    if (nx < 2 || nz < 2 || nx >= gridSize - 3 || nz >= gridSize - 3) break;
    const dh = sampleHeightAndGrad(heights, gridSize, nx, nz).h - oldSample.h;
    const cap = Math.max(-dh, 0.02) * speed * water * capFactor;
    const delta =
      sediment > cap || dh > 0
        ? dh > 0
          ? Math.min(dh, sediment)
          : (sediment - cap) * 0.28
        : -Math.min(3.5, (cap - sediment) * 0.25, -dh * 0.65);
    sediment -= delta;
    applyBrushDelta(heights, gridSize, ix, iz, delta, brush);
    speed = Math.min(6, Math.sqrt(Math.max(0.05, speed * speed + Math.max(-dh, 0) * 3)));
    water *= 0.96;
    x = nx;
    z = nz;
  }
};

const strataTalusAt = (baseTalus: number, h: number): number => {
  const wave = 0.5 + 0.5 * (Math.sin(h * 0.34) * 0.65 + Math.cos(h * 0.14) * 0.35);
  return baseTalus * (0.72 + 0.62 * wave);
};

const runThermalPass = (
  heights: Float32Array,
  gridSize: number,
  talus: number,
  rate: number,
): void => {
  const delta = new Float32Array(heights.length);
  const dirs = [
    [-1, 0],
    [1, 0],
    [0, -1],
    [0, 1],
  ] as const;
  for (let z = 1; z < gridSize - 1; z += 1) {
    for (let x = 1; x < gridSize - 1; x += 1) {
      const idx = z * gridSize + x;
      const h = heights[idx]!;
      const localTalus = strataTalusAt(talus, h);
      let maxDiff = 0;
      let targetIdx = -1;
      for (const [dx, dz] of dirs) {
        const nIdx = (z + dz) * gridSize + (x + dx);
        const diff = h - heights[nIdx]!;
        if (diff > maxDiff) {
          maxDiff = diff;
          targetIdx = nIdx;
        }
      }
      if (targetIdx >= 0 && maxDiff > localTalus) {
        const move = (maxDiff - localTalus) * 0.35 * rate;
        delta[idx]! -= move;
        delta[targetIdx]! += move;
      }
    }
  }
  for (let i = 0; i < heights.length; i += 1) heights[i]! += delta[i]!;
};

const HBAO_DIRS = [
  [1, 0],
  [-1, 0],
  [0, 1],
  [0, -1],
  [1, 1],
  [-1, 1],
  [1, -1],
  [-1, -1],
] as const;

const rayHorizonOcc = (
  heights: Float32Array,
  gridSize: number,
  cellSize: number,
  x: number,
  z: number,
  dx: number,
  dz: number,
  steps: number,
): number => {
  const h0 = heights[z * gridSize + x]!;
  const dirScale = dx !== 0 && dz !== 0 ? cellSize * Math.SQRT2 : cellSize;
  let maxTan = 0;
  for (let s = 1; s <= steps; s += 1) {
    const nx = Math.max(0, Math.min(gridSize - 1, x + dx * s));
    const nz = Math.max(0, Math.min(gridSize - 1, z + dz * s));
    const slope = (heights[nz * gridSize + nx]! - h0) / (s * dirScale);
    if (slope > maxTan) maxTan = slope;
  }
  return Math.atan(maxTan) / (Math.PI * 0.5);
};

const cellHorizonSky = (
  heights: Float32Array,
  gridSize: number,
  cellSize: number,
  x: number,
  z: number,
  steps: number,
): number => {
  let occSum = 0;
  for (const [dx, dz] of HBAO_DIRS) {
    occSum += rayHorizonOcc(heights, gridSize, cellSize, x, z, dx, dz, steps);
  }
  return Math.max(0.25, Math.min(1, 1 - (occSum / HBAO_DIRS.length) * 0.85));
};

/** Computes 8-direction baked heightfield horizon sky-visibility (`[0.25..1.0]`). */
export const computeHorizonSkylight = (
  heights: Float32Array,
  gridSize: number,
  cellSize: number,
): Float32Array => {
  const sky = new Float32Array(heights.length);
  const steps = Math.max(4, Math.min(10, Math.round(16 / Math.max(1, cellSize))));
  for (let z = 0; z < gridSize; z += 1) {
    for (let x = 0; x < gridSize; x += 1) {
      sky[z * gridSize + x] = cellHorizonSky(heights, gridSize, cellSize, x, z, steps);
    }
  }
  return sky;
};

const clampErosionSpikes = (heights: Float32Array, gridSize: number, cellSize: number): void => {
  const maxStepDiff = Math.max(18, cellSize * 8);
  for (let z = 1; z < gridSize - 1; z += 1) {
    for (let x = 1; x < gridSize - 1; x += 1) {
      const idx = z * gridSize + x;
      const avg =
        (heights[idx - 1]! +
          heights[idx + 1]! +
          heights[idx - gridSize]! +
          heights[idx + gridSize]!) *
        0.25;
      const diff = heights[idx]! - avg;
      if (Math.abs(diff) > maxStepDiff) heights[idx] = avg + Math.sign(diff) * maxStepDiff;
    }
  }
};

/** Runs deterministic hydraulic droplet erosion and thermal talus relaxation in place. */
export const applyTerrainErosion = (
  heights: Float32Array,
  gridSize: number,
  cellSize: number,
  spec: WorldErosionSpec,
  seed: number,
): void => {
  if (spec.hydraulic > 0 && gridSize >= 8) {
    const droplets =
      spec.hydraulic > 2
        ? Math.min(36_000, Math.round(spec.hydraulic))
        : Math.min(28_000, Math.round(gridSize * gridSize * 1.15 * Math.min(2, spec.hydraulic)));
    const strength = spec.hydraulic > 2 ? 0.65 : spec.hydraulic;
    const brush = buildErosionBrush(gridSize, 2);
    const rng = createRng(seed + 9001);
    const span = gridSize - 6;
    for (let i = 0; i < droplets; i += 1) {
      stepSingleDroplet(heights, gridSize, 3 + rng() * span, 3 + rng() * span, brush, strength);
    }
  }
  if (spec.thermal > 0 && gridSize >= 4) {
    const passes = Math.max(1, Math.min(18, Math.round(spec.thermal * 10)));
    const talus = cellSize * 0.72;
    const rate = Math.min(1, spec.thermal);
    for (let p = 0; p < passes; p += 1) runThermalPass(heights, gridSize, talus, rate);
  }
  clampErosionSpikes(heights, gridSize, cellSize);
};
