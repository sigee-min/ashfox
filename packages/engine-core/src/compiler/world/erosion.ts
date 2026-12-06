import type { WorldErosionSpec } from '../../project/world/contract';
import { createMulberry32 } from '../../math/rng';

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

interface ErosionProfile {
  readonly strength: number;
  readonly capFactor: number;
  readonly maxSteps: number;
  readonly inertia: number;
  readonly gradWeight: number;
  readonly depositRate: number;
  readonly erodeMax: number;
  readonly erodeRate: number;
  readonly dhFactor: number;
  readonly speedGain: number;
  readonly maxSpeed: number;
  readonly evap: number;
  readonly diagonalThermal: boolean;
}

const terrainRelief = (heights: Float32Array): number => {
  let minH = Infinity;
  let maxH = -Infinity;
  for (let i = 0; i < heights.length; i += 1) {
    const h = heights[i]!;
    if (h < minH) minH = h;
    if (h > maxH) maxH = h;
  }
  return maxH - minH;
};

const stepSingleDroplet = (
  heights: Float32Array,
  sedimentAcc: Float32Array,
  gridSize: number,
  startX: number,
  startZ: number,
  brush: DropletBrush,
  cfg: ErosionProfile,
): void => {
  let x = startX;
  let z = startZ;
  let dirX = 0;
  let dirZ = 0;
  let speed = 1;
  let water = 1;
  let sediment = 0;
  const limit = gridSize - 3;
  for (let step = 0; step < cfg.maxSteps; step += 1) {
    const ix = Math.floor(x);
    const iz = Math.floor(z);
    if (ix < 2 || iz < 2 || ix >= limit || iz >= limit) break;
    sampleHeightAndGrad(heights, gridSize, x, z);
    const oldH = GRAD_SCRATCH[0]!;
    dirX = dirX * cfg.inertia - GRAD_SCRATCH[1]! * cfg.gradWeight;
    dirZ = dirZ * cfg.inertia - GRAD_SCRATCH[2]! * cfg.gradWeight;
    const len = Math.hypot(dirX, dirZ);
    if (len < 1e-6) break;
    dirX /= len;
    dirZ /= len;
    const nx = x + dirX;
    const nz = z + dirZ;
    if (nx < 2 || nz < 2 || nx >= limit || nz >= limit) break;
    const dh = sampleHeightOnly(heights, gridSize, nx, nz) - oldH;
    const cap = Math.max(-dh, 0.02) * speed * water * cfg.capFactor;
    const delta =
      sediment > cap || dh > 0
        ? dh > 0
          ? Math.min(dh, sediment)
          : (sediment - cap) * cfg.depositRate
        : -Math.min(cfg.erodeMax, (cap - sediment) * cfg.erodeRate, -dh * cfg.dhFactor);
    sediment -= delta;
    applyBrushDelta(heights, sedimentAcc, ix, iz, gridSize, delta, brush);
    speed = Math.min(
      cfg.maxSpeed,
      Math.sqrt(Math.max(0.05, speed * speed + Math.max(-dh, 0) * cfg.speedGain)),
    );
    water *= cfg.evap;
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
  diagonal: boolean,
): { readonly targetIdx: number; readonly maxDiff: number } => {
  let maxDiff = 0;
  let targetIdx = -1;
  for (let d = 0; d < 8; d += 1) {
    if (!diagonal && HBAO_DIAG[d]) continue;
    const nIdx = idx + HBAO_DZ[d]! * gridSize + HBAO_DX[d]!;
    const dist = HBAO_DIAG[d] ? Math.SQRT2 : 1;
    const diff = (h - heights[nIdx]!) / dist;
    if (diff > maxDiff) {
      maxDiff = diff;
      targetIdx = nIdx;
    }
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
  diagonal = true,
): void => {
  delta.fill(0);
  for (let z = 1; z < gridSize - 1; z += 1) {
    const rowBase = z * gridSize;
    for (let x = 1; x < gridSize - 1; x += 1) {
      const idx = rowBase + x;
      const h = heights[idx]!;
      const localTalus = strataTalusAt(talus, h);
      const { targetIdx, maxDiff } = steepestThermalTarget(heights, gridSize, idx, h, diagonal);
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

const HORIZON_RADII_M = [1, 2, 4, 7, 11, 16, 24, 34, 48] as const;

const buildHorizonStepRadii = (cellSize: number): number[] => {
  const inv = 1 / Math.max(1, cellSize);
  const steps: number[] = [];
  for (const distM of HORIZON_RADII_M) {
    const s = Math.max(1, Math.round(distM * inv));
    if (steps.length === 0 || s > steps[steps.length - 1]!) steps.push(s);
  }
  return steps;
};

const rayHorizonOcc = (
  heights: Float32Array,
  gridSize: number,
  cellSize: number,
  x: number,
  z: number,
  dx: number,
  dz: number,
  diag: number,
  steps: readonly number[],
): number => {
  const h0 = heights[z * gridSize + x]!;
  const dirScale = diag ? cellSize * Math.SQRT2 : cellSize;
  const maxIdx = gridSize - 1;
  let maxTan = 0;
  for (let i = 0; i < steps.length; i += 1) {
    const s = steps[i]!;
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
  steps: readonly number[],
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
  const vis = 1 - (occSum / 8) * 0.88;
  return vis < 0.22 ? 0.22 : vis > 1 ? 1 : vis;
};

/** Computes multi-scale 8-direction baked heightfield horizon sky-visibility (`[0.22..1.0]`). */
export const computeHorizonSkylight = (
  heights: Float32Array,
  gridSize: number,
  cellSize: number,
): Float32Array => {
  const sky = new Float32Array(heights.length);
  const steps = buildHorizonStepRadii(cellSize);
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
      const s =
        heights[idx - 1]! + heights[idx + 1]! + heights[idx - gridSize]! + heights[idx + gridSize]!;
      const avg = s * 0.25;
      const diff = heights[idx]! - avg;
      if (Math.abs(diff) > maxStepDiff) heights[idx] = avg + Math.sign(diff) * maxStepDiff;
    }
  }
};

const buildErosionProfile = (
  hydraulic: number,
  gridSize: number,
  highRelief: boolean,
): ErosionProfile => {
  const strength = hydraulic > 2 ? (highRelief ? 0.68 : 0.65) : hydraulic;
  if (!highRelief) {
    return {
      strength,
      capFactor: 3.2 * Math.min(2, strength),
      maxSteps: 36,
      inertia: 0.2,
      gradWeight: 0.8,
      depositRate: 0.28,
      erodeMax: 3.5,
      erodeRate: 0.25,
      dhFactor: 0.65,
      speedGain: 3,
      maxSpeed: 6,
      evap: 0.96,
      diagonalThermal: false,
    };
  }
  return {
    strength,
    capFactor: 4.0 * Math.min(2.2, strength),
    maxSteps: Math.max(40, Math.min(84, Math.round(gridSize * 0.35))),
    inertia: 0.32,
    gradWeight: 0.68,
    depositRate: 0.3,
    erodeMax: 3.8,
    erodeRate: 0.28,
    dhFactor: 0.68,
    speedGain: 3.4,
    maxSpeed: 6.5,
    evap: 0.965,
    diagonalThermal: true,
  };
};

const computeDropletCount = (hydraulic: number, gridSize: number, highRelief: boolean): number => {
  if (hydraulic > 2) return Math.min(highRelief ? 48_000 : 36_000, Math.round(hydraulic));
  const cap = highRelief ? 42_000 : 28_000;
  const scale = highRelief ? 1.35 : 1.15;
  return Math.min(cap, Math.round(gridSize * gridSize * scale * Math.min(2, hydraulic)));
};

const runHydraulicStage = (
  heights: Float32Array,
  sedimentAcc: Float32Array,
  gridSize: number,
  hydraulic: number,
  seed: number,
  profile: ErosionProfile,
  highRelief: boolean,
): void => {
  if (hydraulic <= 0 || gridSize < 8) return;
  const droplets = computeDropletCount(hydraulic, gridSize, highRelief);
  const brush = buildErosionBrush(gridSize, 2);
  const rng = createMulberry32(seed + 9001, true);
  const span = gridSize - 6;
  for (let i = 0; i < droplets; i += 1) {
    const [sx, sz] = [3 + rng() * span, 3 + rng() * span];
    stepSingleDroplet(heights, sedimentAcc, gridSize, sx, sz, brush, profile);
  }
};

const runThermalStage = (
  heights: Float32Array,
  sedimentAcc: Float32Array,
  gridSize: number,
  cellSize: number,
  thermal: number,
  diagonal: boolean,
  highRelief: boolean,
): void => {
  if (thermal <= 0 || gridSize < 4) return;
  const passes = Math.max(
    1,
    Math.min(highRelief ? 22 : 18, Math.round(thermal * (highRelief ? 12 : 10))),
  );
  const talus = cellSize * (highRelief ? 0.68 : 0.72);
  const rate = Math.min(1, thermal);
  const delta = new Float32Array(heights.length);
  for (let p = 0; p < passes; p += 1) {
    runThermalPass(heights, sedimentAcc, delta, gridSize, talus, rate, diagonal);
  }
};

/** Runs deterministic hydraulic droplet erosion and thermal talus relaxation in place. */
export const applyTerrainErosion = (
  heights: Float32Array,
  gridSize: number,
  cellSize: number,
  spec: WorldErosionSpec,
  seed: number,
  highReliefOverride?: boolean,
): Float32Array => {
  const sedimentAcc = new Float32Array(heights.length);
  const highRelief = highReliefOverride ?? terrainRelief(heights) >= 88;
  const profile = buildErosionProfile(spec.hydraulic, gridSize, highRelief);
  runHydraulicStage(heights, sedimentAcc, gridSize, spec.hydraulic, seed, profile, highRelief);
  const { thermal } = spec;
  runThermalStage(
    heights,
    sedimentAcc,
    gridSize,
    cellSize,
    thermal,
    profile.diagonalThermal,
    highRelief,
  );
  clampErosionSpikes(heights, gridSize, cellSize);
  return sedimentAcc;
};
