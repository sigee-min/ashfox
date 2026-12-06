import { smoothstep } from '@ashfox/internal-contracts';
import type { WorldSourceUnit, WorldTerrainEdge } from '../../project/world/contract';
import {
  LANDFORM_BIASES,
  clampSigned,
  compileRegionField,
  warpedRegionDist,
  type CompiledRegionField,
} from './landformBias';
import { fbm2d, gridWorldCoord, ridgedMultifractal2d, warpedRidged2d } from './noise';
import { foldPeaksValleys } from './splines';

interface WorldPhysicalFields {
  readonly gridSize: number;
  readonly cellSize: number;
  readonly continentalness: Float32Array;
  readonly erosion: Float32Array;
  readonly peaksValleys: Float32Array;
  readonly pvGain: Float32Array;
  readonly strataMask: Float32Array;
  readonly elevScale: Float32Array;
  readonly temperatureBase: Float32Array;
  readonly moistureBase: Float32Array;
  readonly climates: Uint8Array;
}

const evalRimLift = (
  wx: number,
  wz: number,
  half: number,
  dwX: number,
  dwZ: number,
  seed: number,
  highRelief: boolean,
) => {
  const nx = (wx + dwX * 0.65) / half;
  const nz = (wz + dwZ * 0.65) / half;
  const boxD = Math.max(Math.abs(nx), Math.abs(nz));
  const radD = Math.hypot(nx, nz) * 0.78;
  const edgeNoise = fbm2d(wx * 0.011, wz * 0.011, seed + 211, 3) * 0.1;
  const rawLift = smoothstep(0.56, 0.96, 0.6 * boxD + 0.4 * radD + edgeNoise);
  const ridgeBoost =
    highRelief && rawLift > 0.2
      ? ridgedMultifractal2d(wx * 0.013, wz * 0.013, seed + 307, 4) * 0.22 * rawLift
      : 0;
  const passGap = nz > 0.2 ? smoothstep(0.14, 0.36, Math.abs(nx)) : 1;
  return Math.min(1, rawLift + ridgeBoost) * passGap;
};

const sampleClimate = (
  wx: number,
  wz: number,
  regions: readonly CompiledRegionField[],
  seed: number,
): {
  readonly climateIdx: number;
  readonly temp: number;
  readonly moist: number;
} => {
  let bestWeight = -1;
  let bestClimateIdx = regions[0]?.climateIdx ?? 1;
  let [weightSum, tempSum, moistSum] = [0, 0, 0];
  const jitter = fbm2d(wx * 0.018, wz * 0.018, seed + 433, 3);
  for (let i = 0; i < regions.length; i += 1) {
    const r = regions[i]!;
    const dist = Math.max(0, Math.hypot(wx - r.ax, wz - r.az) + jitter * r.radius * 0.22);
    const scaled = dist / r.climateScale;
    const w = Math.exp(-(scaled * scaled));
    tempSum += r.baseTemp * w;
    moistSum += r.baseMoist * w;
    weightSum += w;
    const localW = w * (1 + r.elevBias * smoothstep(r.rOuterW, r.rInnerW, dist));
    if (localW > bestWeight) {
      bestWeight = localW;
      bestClimateIdx = r.climateIdx;
    }
  }
  return {
    climateIdx: bestClimateIdx,
    temp: weightSum > 1e-6 ? tempSum / weightSum : 0.52,
    moist: weightSum > 1e-6 ? moistSum / weightSum : 0.55,
  };
};

const accumulateRegionBias = (
  wx: number,
  wz: number,
  baseC: number,
  baseE: number,
  regions: readonly CompiledRegionField[],
  acc: Float64Array,
): void => {
  let [maxW, sumPW, sumC, sumE, sumPvG, sumStrata, sumElev] = [0, 0, 0, 0, 0, 0, 0];
  for (let i = 0; i < regions.length; i += 1) {
    const r = regions[i]!;
    const dx = wx - r.ax;
    const dz = wz - r.az;
    const wDist = warpedRegionDist(dx, dz, r.radius, r.regionSeed, r.coastWarp);
    const w = smoothstep(1.36 + r.blendNorm, 0.82, wDist);
    if (w <= 1e-4) continue;
    const core = smoothstep(1.12, 0.28, wDist);
    const pW = w * (0.25 + core * 1.2 + (r.isMassif ? 1.4 * core : 0));
    const bias = LANDFORM_BIASES[r.landform](r, dx, dz, wDist, baseC, baseE);
    if (w > maxW) maxW = w;
    sumPW += pW;
    sumC += bias.targetC * pW;
    sumE += bias.targetE * pW;
    sumPvG += bias.pvGain * pW;
    sumStrata += bias.strata * pW;
    sumElev += r.aboveSea * pW;
  }
  acc[0] = maxW;
  acc[1] = sumPW;
  acc[2] = sumC;
  acc[3] = sumE;
  acc[4] = sumPvG;
  acc[5] = sumStrata;
  acc[6] = sumElev;
};

const applyBasinAndTalusPolish = (
  wx: number,
  wz: number,
  dwX: number,
  dwZ: number,
  edge: WorldTerrainEdge,
  rimLift: number,
  seed: number,
  cep: Float64Array,
): void => {
  let c = cep[0]!;
  let e = cep[1]!;
  let pvG = cep[2]!;
  if (edge === 'landlocked') {
    const floorW = smoothstep(0.42, 0.04, rimLift);
    if (floorW > 1e-3) {
      const moraine = fbm2d((wx + dwX * 0.4) * 0.014, (wz - dwZ * 0.4) * 0.014, seed + 521, 3);
      const drumlin = fbm2d(wx * 0.022, wz * 0.022, seed + 641, 2);
      c += (moraine * 0.024 + drumlin * 0.01) * floorW;
      e += (-Math.abs(moraine) * 0.04 + drumlin * 0.06) * floorW;
      pvG += Math.max(0, moraine) * 0.05 * floorW;
    }
  }
  const cliffToe = smoothstep(-0.62, -0.34, e) * smoothstep(0.02, -0.22, e);
  const rimToe =
    edge === 'landlocked' ? smoothstep(0.06, 0.24, rimLift) * smoothstep(0.62, 0.28, rimLift) : 0;
  const talusW = Math.max(cliffToe * 0.65, rimToe);
  if (talusW > 1e-3) {
    const scree = fbm2d((wx + dwX * 0.5) * 0.028, (wz + dwZ * 0.5) * 0.028, seed + 709, 3);
    const fan = 1 - Math.abs(fbm2d(wx * 0.042, wz * 0.042, seed + 823, 2));
    c += scree * 0.036 * talusW;
    e += (0.045 + scree * 0.07 + fan * 0.05) * talusW;
    pvG += fan * 0.14 * talusW;
  }
  cep[0] = c;
  cep[1] = e;
  cep[2] = pvG;
};

const blendRegionAndRim = (
  baseC: number,
  baseE: number,
  rimLift: number,
  acc: Float64Array,
  out: Float64Array,
): { readonly elev: number; readonly strata: number } => {
  const [maxW, sumPW, sumC, sumE, sumPvG, sumStrata, sumElev] = [
    acc[0]!,
    acc[1]!,
    acc[2]!,
    acc[3]!,
    acc[4]!,
    acc[5]!,
    acc[6]!,
  ];
  const hasReg = sumPW > 1e-5;
  let c = hasReg ? baseC * (1 - maxW) + (sumC / sumPW) * maxW : baseC;
  let e = hasReg ? baseE * (1 - maxW) + (sumE / sumPW) * maxW : baseE;
  let pvG = hasReg ? 1 - maxW + (sumPvG / sumPW) * maxW : 1;
  let elev = hasReg ? 72 * (1 - maxW) + (sumElev / sumPW) * maxW : 72;
  if (rimLift > 0) {
    c = Math.max(c, c * (1 - rimLift) + 0.86 * rimLift);
    e = e * (1 - rimLift * 0.75) - 0.68 * (rimLift * 0.75);
    pvG = Math.max(pvG, pvG * (1 - rimLift) + 0.95 * rimLift);
    elev = Math.max(elev, elev * (1 - rimLift) + 84 * rimLift);
  }
  out[0] = c;
  out[1] = e;
  out[2] = pvG;
  return { elev, strata: hasReg ? (sumStrata / sumPW) * maxW : 0 };
};

const evalCellFields = (
  wx: number,
  wz: number,
  half: number,
  edge: WorldTerrainEdge,
  seed: number,
  highRelief: boolean,
  regions: readonly CompiledRegionField[],
  out: Float64Array,
  acc: Float64Array,
): void => {
  const dwX = fbm2d(wx * 0.0055, wz * 0.0055, seed + 101, 3) * 26;
  const dwZ = fbm2d(wx * 0.0055, wz * 0.0055, seed + 131, 3) * 26;
  const rimLift = edge === 'landlocked' ? evalRimLift(wx, wz, half, dwX, dwZ, seed, highRelief) : 0;
  const southChannel =
    edge === 'landlocked' && wz > half * 0.62
      ? smoothstep(half * 0.62, half * 0.96, wz) *
        (1 - smoothstep(half * 0.14, half * 0.36, Math.abs(wx + dwX * 0.65)))
      : 0;
  const valleyC =
    0.16 +
    fbm2d((wx + dwX) * 0.0065, (wz + dwZ) * 0.0065, seed + 17, 4) * 0.13 -
    southChannel * 0.14;
  const baseC =
    edge === 'landlocked'
      ? valleyC * (1 - rimLift) + 0.88 * rimLift
      : -0.82 + fbm2d((wx + dwX) * 0.006, (wz + dwZ) * 0.006, seed + 17, 4) * 0.18;
  const rawE = fbm2d((wx - dwZ * 0.6) * 0.0085, (wz + dwX * 0.6) * 0.0085, seed + 137, 4) * 0.82;
  const baseE =
    edge === 'landlocked'
      ? (rawE + 0.18 * (1 - rimLift)) * (1 - rimLift * 0.85) - 0.68 * (rimLift * 0.85)
      : rawE;
  accumulateRegionBias(wx, wz, baseC, baseE, regions, acc);
  const { elev, strata } = blendRegionAndRim(baseC, baseE, rimLift, acc, out);
  applyBasinAndTalusPolish(wx, wz, dwX, dwZ, edge, rimLift, seed, out);
  const finalPvG = out[2]!;
  const w0 = fbm2d((wx + dwX * 1.15) * 0.011, (wz + dwZ * 1.15) * 0.011, seed + 271, 4);
  const w1 =
    fbm2d((wx * 0.866 - wz * 0.5) * 0.024, (wx * 0.5 + wz * 0.866) * 0.024, seed + 353, 3) *
    (finalPvG > 1 ? 0.36 : 0.26);
  const ridgeMix = highRelief ? smoothstep(0.85, 1.45, finalPvG) * 0.55 : 0;
  const foldedPv = foldPeaksValleys(clampSigned((w0 * 0.92 + w1) * 1.85));
  const arete = ridgeMix > 0.01 ? warpedRidged2d(wx, wz, 0.012, seed + 757, 22, 5) * 2 - 1 : 0;
  out[0] = clampSigned(out[0]!);
  out[1] = clampSigned(out[1]!);
  out[2] = clampSigned(foldedPv * (1 - ridgeMix) + arete * ridgeMix);
  out[3] = finalPvG;
  out[4] = strata;
  out[5] = elev;
};

/** Evaluates independent Continentalness, Erosion, and folded Peaks & Valleys fields across the terrain grid. */
export const generatePhysicalFields = (source: WorldSourceUnit): WorldPhysicalFields => {
  const { size, chunkSize, chunkQuads, seaLevel, seed, edge } = source.terrain;
  const highRelief = source.regions.some((r) => r.elevation >= 76);
  const chunksPerAxis = Math.round(size / chunkSize);
  const gridSize = chunksPerAxis * chunkQuads + 1;
  const cellSize = size / (gridSize - 1);
  const count = gridSize * gridSize;
  const continentalness = new Float32Array(count);
  const erosion = new Float32Array(count);
  const peaksValleys = new Float32Array(count);
  const pvGain = new Float32Array(count);
  const strataMask = new Float32Array(count);
  const elevScale = new Float32Array(count);
  const temperatureBase = new Float32Array(count);
  const moistureBase = new Float32Array(count);
  const climates = new Uint8Array(count);
  const regions = source.regions.map((r, ri) =>
    compileRegionField(r, seaLevel, seed, ri, highRelief),
  );
  const half = size * 0.5;
  const scratch = new Float64Array(6);
  const acc = new Float64Array(7);

  for (let gz = 0; gz < gridSize; gz += 1) {
    const wz = gridWorldCoord(gz, gridSize, size);
    const rowBase = gz * gridSize;
    for (let gx = 0; gx < gridSize; gx += 1) {
      const wx = gridWorldCoord(gx, gridSize, size);
      const idx = rowBase + gx;
      evalCellFields(wx, wz, half, edge, seed, highRelief, regions, scratch, acc);
      continentalness[idx] = scratch[0]!;
      erosion[idx] = scratch[1]!;
      peaksValleys[idx] = scratch[2]!;
      pvGain[idx] = scratch[3]!;
      strataMask[idx] = scratch[4]!;
      elevScale[idx] = scratch[5]!;
      const cl = sampleClimate(wx, wz, regions, seed);
      climates[idx] = cl.climateIdx;
      temperatureBase[idx] = cl.temp;
      moistureBase[idx] = cl.moist;
    }
  }

  return {
    gridSize,
    cellSize,
    continentalness,
    erosion,
    peaksValleys,
    pvGain,
    strataMask,
    elevScale,
    temperatureBase,
    moistureBase,
    climates,
  };
};
