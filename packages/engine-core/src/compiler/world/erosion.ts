import type { WorldErosionSpec } from '../../project/world/contract';
import { createRng } from './noise';

interface DropletBrush {
  readonly offsets: Int32Array;
  readonly weights: Float64Array;
}

const GRAD_SCRATCH = new Float64Array(3);

const buildErosionBrush = (gridSize: number, radius = 2): DropletBrush => {
  const maxEntries = (radius * 2 + 1) * (radius * 2 + 1);
  const tmpOff = new Int32Array(maxEntries);
  const tmpW = new Float64Array(maxEntries);
  let count = 0;
  let sum = 0;
  for (let dz = -radius; dz <= radius; dz += 1) {
    for (let dx = -radius; dx <= radius; dx += 1) {
      const d = Math.hypot(dx, dz);
      if (d > radius) continue;
      const w = Math.max(0, radius - d);
      tmpOff[count] = dz * gridSize + dx;
      tmpW[count] = w;
      sum += w;
      count += 1;
    }
  }
  const offsets = tmpOff.slice(0, count);
  const weights = tmpW.slice(0, count);
  if (sum > 0) {
    for (let i = 0; i < count; i += 1) weights[i] = weights[i]! / sum;
  }
  return { offsets, weights };
};

const sampleHeightAndGrad = (
  heights: Float32Array,
  gridSize: number,
  x: number,
  z: number,
): void => {
  const ix = Math.floor(x);
  const iz = Math.floor(z);
  const u = x - ix;
  const v = z - iz;
  const row0 = iz * gridSize;
  const row1 = row0 + gridSize;
  const h00 = heights[row0 + ix]!;
  const h10 = heights[row0 + ix + 1]!;
  const h01 = heights[row1 + ix]!;
  const h11 = heights[row1 + ix + 1]!;
  GRAD_SCRATCH[0] = h00 * (1 - u) * (1 - v) + h10 * u * (1 - v) + h01 * (1 - u) * v + h11 * u * v;
  GRAD_SCRATCH[1] = (h10 - h00) * (1 - v) + (h11 - h01) * v;
  GRAD_SCRATCH[2] = (h01 - h00) * (1 - u) + (h11 - h10) * u;
};

const sampleHeightOnly = (
  heights: Float32Array,
  gridSize: number,
  x: number,
  z: number,
): number => {
  const ix = Math.floor(x);
  const iz = Math.floor(z);
  const u = x - ix;
  const v = z - iz;
  const row0 = iz * gridSize;
  const row1 = row0 + gridSize;
  const h00 = heights[row0 + ix]!;
  const h10 = heights[row0 + ix + 1]!;
  const h01 = heights[row1 + ix]!;
  const h11 = heights[row1 + ix + 1]!;
  return h00 * (1 - u) * (1 - v) + h10 * u * (1 - v) + h01 * (1 - u) * v + h11 * u * v;
};

const applyBrushDelta = (
  heights: Float32Array,
  sedimentAcc: Float32Array,
  cx: number,
  cz: number,
  gridSize: number,
  delta: number,
  brush: DropletBrush,
): void => {
  if (cx < 2 || cz < 2 || cx >= gridSize - 2 || cz >= gridSize - 2) return;
  const centerIdx = cz * gridSize + cx;
  const { offsets, weights } = brush;
  for (let i = 0; i < offsets.length; i += 1) {
    const d = delta * weights[i]!;
    heights[centerIdx + offsets[i]!]! += d;
    sedimentAcc[centerIdx + offsets[i]!]! += d;
  }
};

const stepSingleDroplet = (
  heights: Float32Array,
  sedimentAcc: Float32Array,
  gridSize: number,
  startX: number,
  startZ: number,
  brush: DropletBrush,
  strength: number,
): void => {
  let x = startX;
  let z = startZ;
  let dirX = 0;
  let dirZ = 0;
  let speed = 1;
  let water = 1;
  let sediment = 0;
  const capFactor = 3.2 * Math.min(2, strength);
  const limit = gridSize - 3;
  for (let step = 0; step < 36; step += 1) {
    const ix = Math.floor(x);
    const iz = Math.floor(z);
    if (ix < 2 || iz < 2 || ix >= limit || iz >= limit) break;
    sampleHeightAndGrad(heights, gridSize, x, z);
    const oldH = GRAD_SCRATCH[0]!;
    dirX = dirX * 0.2 - GRAD_SCRATCH[1]! * 0.8;
    dirZ = dirZ * 0.2 - GRAD_SCRATCH[2]! * 0.8;
    const len = Math.hypot(dirX, dirZ);
    if (len < 1e-6) break;
    dirX /= len;
    dirZ /= len;
    const nx = x + dirX;
    const nz = z + dirZ;
    if (nx < 2 || nz < 2 || nx >= limit || nz >= limit) break;
    const dh = sampleHeightOnly(heights, gridSize, nx, nz) - oldH;
    const cap = Math.max(-dh, 0.02) * speed * water * capFactor;
    const delta =
      sediment > cap || dh > 0
        ? dh > 0
          ? Math.min(dh, sediment)
          : (sediment - cap) * 0.28
        : -Math.min(3.5, (cap - sediment) * 0.25, -dh * 0.65);
    sediment -= delta;
    applyBrushDelta(heights, sedimentAcc, ix, iz, gridSize, delta, brush);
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

const steepestThermalTarget = (
  heights: Float32Array,
  gridSize: number,
  idx: number,
  h: number,
): { readonly targetIdx: number; readonly maxDiff: number } => {
  let maxDiff = 0;
  let targetIdx = -1;
  const dL = h - heights[idx - 1]!;
  if (dL > maxDiff) {
    maxDiff = dL;
    targetIdx = idx - 1;
  }
  const dR = h - heights[idx + 1]!;
  if (dR > maxDiff) {
    maxDiff = dR;
    targetIdx = idx + 1;
  }
  const dU = h - heights[idx - gridSize]!;
  if (dU > maxDiff) {
    maxDiff = dU;
    targetIdx = idx - gridSize;
  }
  const dD = h - heights[idx + gridSize]!;
  if (dD > maxDiff) {
    maxDiff = dD;
    targetIdx = idx + gridSize;
  }
  return { targetIdx, maxDiff };
};

const runThermalPass = (
  heights: Float32Array,
  sedimentAcc: Float32Array,
  delta: Float32Array,
  gridSize: number,
  talus: number,
  rate: number,
): void => {
  delta.fill(0);
  for (let z = 1; z < gridSize - 1; z += 1) {
    const rowBase = z * gridSize;
    for (let x = 1; x < gridSize - 1; x += 1) {
      const idx = rowBase + x;
      const h = heights[idx]!;
      const localTalus = strataTalusAt(talus, h);
      const { targetIdx, maxDiff } = steepestThermalTarget(heights, gridSize, idx, h);
      if (targetIdx >= 0 && maxDiff > localTalus) {
        const move = (maxDiff - localTalus) * 0.35 * rate;
        delta[idx]! -= move;
        delta[targetIdx]! += move;
      }
    }
  }
  for (let i = 0; i < heights.length; i += 1) {
    heights[i]! += delta[i]!;
    sedimentAcc[i]! += delta[i]!;
  }
};

const HBAO_DX = new Int8Array([1, -1, 0, 0, 1, -1, 1, -1]);
const HBAO_DZ = new Int8Array([0, 0, 1, -1, 1, 1, -1, -1]);
const HBAO_DIAG = new Uint8Array([0, 0, 0, 0, 1, 1, 1, 1]);

const rayHorizonOcc = (
  heights: Float32Array,
  gridSize: number,
  cellSize: number,
  x: number,
  z: number,
  dx: number,
  dz: number,
  diag: number,
  steps: number,
): number => {
  const h0 = heights[z * gridSize + x]!;
  const dirScale = diag ? cellSize * Math.SQRT2 : cellSize;
  const maxIdx = gridSize - 1;
  let maxTan = 0;
  for (let s = 1; s <= steps; s += 1) {
    let nx = x + dx * s;
    let nz = z + dz * s;
    if (nx < 0) nx = 0;
    else if (nx > maxIdx) nx = maxIdx;
    if (nz < 0) nz = 0;
    else if (nz > maxIdx) nz = maxIdx;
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
  for (let d = 0; d < 8; d += 1) {
    occSum += rayHorizonOcc(
      heights,
      gridSize,
      cellSize,
      x,
      z,
      HBAO_DX[d]!,
      HBAO_DZ[d]!,
      HBAO_DIAG[d]!,
      steps,
    );
  }
  const vis = 1 - (occSum / 8) * 0.85;
  return vis < 0.25 ? 0.25 : vis > 1 ? 1 : vis;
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
    const rowBase = z * gridSize;
    for (let x = 0; x < gridSize; x += 1) {
      sky[rowBase + x] = cellHorizonSky(heights, gridSize, cellSize, x, z, steps);
    }
  }
  return sky;
};

const clampErosionSpikes = (heights: Float32Array, gridSize: number, cellSize: number): void => {
  const maxStepDiff = Math.max(18, cellSize * 8);
  for (let z = 1; z < gridSize - 1; z += 1) {
    const rowBase = z * gridSize;
    for (let x = 1; x < gridSize - 1; x += 1) {
      const idx = rowBase + x;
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

/** Runs deterministic hydraulic droplet erosion and thermal talus relaxation in place, returning net sediment delta. */
export const applyTerrainErosion = (
  heights: Float32Array,
  gridSize: number,
  cellSize: number,
  spec: WorldErosionSpec,
  seed: number,
): Float32Array => {
  const sedimentAcc = new Float32Array(heights.length);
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
      stepSingleDroplet(
        heights,
        sedimentAcc,
        gridSize,
        3 + rng() * span,
        3 + rng() * span,
        brush,
        strength,
      );
    }
  }
  if (spec.thermal > 0 && gridSize >= 4) {
    const passes = Math.max(1, Math.min(18, Math.round(spec.thermal * 10)));
    const talus = cellSize * 0.72;
    const rate = Math.min(1, spec.thermal);
    const delta = new Float32Array(heights.length);
    for (let p = 0; p < passes; p += 1)
      runThermalPass(heights, sedimentAcc, delta, gridSize, talus, rate);
  }
  clampErosionSpikes(heights, gridSize, cellSize);
  return sedimentAcc;
};
