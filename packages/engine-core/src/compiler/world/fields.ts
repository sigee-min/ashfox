import {
  WORLD_CLIMATES,
  type WorldClimate,
  type WorldLandform,
  type WorldRegionSpec,
  type WorldSourceUnit,
  type WorldTerrainEdge,
} from '../../project/world/contract';
import { clamp01, createRng, fbm2d, gridWorldCoord, hash2d, smax, smoothstep } from './noise';
import { foldPeaksValleys } from './splines';

export const ARCHIPELAGO_ISLANDS = 7;

const CLIMATE_BASE_TEMP = new Float64Array([0.18, 0.52, 0.85, 0.88, 0.72]);
const CLIMATE_BASE_MOIST = new Float64Array([0.42, 0.58, 0.16, 0.88, 0.28]);

export interface WorldPhysicalFields {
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

interface CompiledRegionField {
  readonly landform: WorldLandform;
  readonly ax: number;
  readonly az: number;
  readonly radius: number;
  readonly aboveSea: number;
  readonly blendNorm: number;
  readonly coastWarp: number;
  readonly coastalPlain: number;
  readonly ruggedness: number;
  readonly climateScale: number;
  readonly elevBias: number;
  readonly rOuterW: number;
  readonly rInnerW: number;
  readonly climateIdx: number;
  readonly baseTemp: number;
  readonly baseMoist: number;
  readonly regionSeed: number;
  readonly isMassif: boolean;
  readonly islands?: Float64Array;
}

interface RegionBias {
  readonly targetC: number;
  readonly targetE: number;
  readonly pvGain: number;
  readonly strata: number;
}

const clampSigned = (v: number): number => (v < -1 ? -1 : v > 1 ? 1 : v);

const precomputeArchipelago = (radius: number, seed: number): Float64Array => {
  const rng = createRng(seed + 109);
  const data = new Float64Array(ARCHIPELAGO_ISLANDS * 3);
  for (let i = 0; i < ARCHIPELAGO_ISLANDS; i += 1) {
    const angle = (i / ARCHIPELAGO_ISLANDS) * Math.PI * 2 + rng() * 0.7;
    const offR = (0.14 + rng() * 0.54) * radius;
    const subR = (0.24 + rng() * 0.22) * radius;
    data[i * 3] = Math.cos(angle) * offR;
    data[i * 3 + 1] = Math.sin(angle) * offR;
    data[i * 3 + 2] = subR;
  }
  return data;
};

const compileRegionField = (
  spec: WorldRegionSpec,
  seaLevel: number,
  seed: number,
  ri: number,
): CompiledRegionField => {
  const regionSeed = seed + ri * 7919;
  const climateIdx = Math.max(0, WORLD_CLIMATES.indexOf(spec.climate as WorldClimate));
  return {
    landform: spec.landform,
    ax: spec.at[0],
    az: spec.at[1],
    radius: spec.radius,
    aboveSea: Math.max(1, spec.elevation - seaLevel),
    blendNorm: spec.blend / Math.max(1, spec.radius),
    coastWarp: spec.coastWarp,
    coastalPlain: spec.coastalPlain,
    ruggedness: spec.ruggedness,
    climateScale: Math.max(1, spec.radius + spec.blend * 0.5),
    elevBias: Math.max(0, spec.elevation) * 0.004,
    rOuterW: spec.radius + spec.blend * 0.4,
    rInnerW: spec.radius * 0.3,
    climateIdx,
    baseTemp: CLIMATE_BASE_TEMP[climateIdx] ?? 0.52,
    baseMoist: CLIMATE_BASE_MOIST[climateIdx] ?? 0.58,
    regionSeed,
    isMassif: spec.landform === 'ridged_spire' || spec.landform === 'caldera',
    ...(spec.landform === 'archipelago'
      ? { islands: precomputeArchipelago(spec.radius, regionSeed) }
      : {}),
  };
};

const warpedRegionDist = (
  dx: number,
  dz: number,
  radius: number,
  seed: number,
  coastWarp: number,
): number => {
  const safeR = Math.max(16, radius);
  const rawDist = Math.hypot(dx, dz) / safeR;
  if (coastWarp <= 1e-4) return rawDist;
  const warpScale = coastWarp / 0.3;
  const coastFade = smoothstep(0.54, 0.9, rawDist);
  const interiorFade = smoothstep(0.25, 0.65, rawDist);
  const f1 = 1.45 / safeR;
  const f2 = 3.2 / safeR;
  const warpX =
    fbm2d(dx * f1, dz * f1, seed + 17, 3) * (safeR * 0.25 * warpScale * interiorFade) +
    fbm2d(dx * f2, dz * f2, seed + 59, 2) * (safeR * 0.09 * warpScale * coastFade);
  const warpZ =
    fbm2d(dx * f1, dz * f1, seed + 37, 3) * (safeR * 0.25 * warpScale * interiorFade) +
    fbm2d(dx * f2, dz * f2, seed + 83, 2) * (safeR * 0.09 * warpScale * coastFade);
  const theta = Math.atan2(dz, dx);
  const macroLobe =
    0.13 *
    Math.sin(theta * 2 + hash2d(seed, 13, 101) * Math.PI * 2) *
    smoothstep(0.2, 0.58, rawDist);
  const bayLobe =
    (0.1 * Math.sin(theta * 3 + hash2d(seed, 29, 211) * Math.PI * 2) +
      0.07 * Math.sin(theta * 5 + hash2d(seed, 47, 307) * Math.PI * 2) +
      0.04 * Math.cos(theta * 7 + hash2d(seed, 71, 409) * Math.PI * 2)) *
    coastFade;
  const radialScale = Math.max(0.55, 1 + (macroLobe + bayLobe) * warpScale);
  return Math.hypot(dx + warpX, dz + warpZ) / (safeR * radialScale);
};

type LandformBiasFn = (
  r: CompiledRegionField,
  dx: number,
  dz: number,
  wDist: number,
  baseC: number,
  baseE: number,
) => RegionBias;

const biasContinent: LandformBiasFn = (r, _dx, _dz, wDist, baseC, baseE) => {
  const cp = clamp01(r.coastalPlain);
  const shelf = smoothstep(1.2, 0.72, wDist);
  const inland = smoothstep(0.95 - cp * 0.52, 0.16, wDist);
  const warpScale = Math.min(1.4, r.coastWarp / 0.3);
  const noiseMod = (baseC + 0.5) * 0.2 * warpScale;
  const plainE = 0.46 * cp * shelf * (1 - inland * 0.75);
  return {
    targetC: clampSigned(-0.14 + shelf * 0.38 + inland * 0.64 + noiseMod * shelf),
    targetE: clampSigned(baseE * 0.62 + plainE - 0.22 * inland),
    pvGain: (0.35 + 0.75 * r.ruggedness) * smoothstep(1.06, 0.32, wDist),
    strata: 0,
  };
};

const biasIsland: LandformBiasFn = (r, _dx, _dz, wDist, baseC, baseE) => {
  const shore = smoothstep(1.14, 0.52, wDist);
  const crest = smoothstep(0.68, 0.1, wDist);
  const warpScale = Math.min(1.4, r.coastWarp / 0.3);
  return {
    targetC: clampSigned(-0.18 + shore * 0.42 + crest * 0.54 + (baseC + 0.5) * 0.16 * warpScale),
    targetE: clampSigned(baseE * 0.55 + 0.24 * shore * (1 - crest) - 0.36 * crest),
    pvGain: (0.4 + 0.95 * r.ruggedness) * shore,
    strata: 0,
  };
};

const biasArchipelago: LandformBiasFn = (r, dx, dz, wDist, _baseC, baseE) => {
  const islands = r.islands!;
  let subLand = 0;
  for (let i = 0; i < ARCHIPELAGO_ISLANDS; i += 1) {
    const base = i * 3;
    const sx = dx - islands[base]!;
    const sz = dz - islands[base + 1]!;
    const d = warpedRegionDist(sx, sz, islands[base + 2]!, r.regionSeed + i * 29, r.coastWarp);
    subLand = smax(subLand, smoothstep(1.12, 0.2, d), 0.16);
  }
  const reef = smoothstep(1.22, 0.68, wDist) * 0.28;
  const land = Math.min(1, subLand + reef * 0.35);
  return {
    targetC: clampSigned(-0.18 + land * 0.96),
    targetE: clampSigned(baseE * 0.5 + 0.22 * (1 - subLand) - 0.44 * subLand),
    pvGain: (0.45 + 0.9 * r.ruggedness) * (0.3 + 0.7 * subLand),
    strata: 0,
  };
};

const biasBasin: LandformBiasFn = (r, dx, dz, wDist, _baseC, baseE) => {
  const safeR = Math.max(16, r.radius);
  const outer = smoothstep(1.26, 0.62, wDist);
  const floor = smoothstep(0.84, 0.25, wDist);
  const rimBand = smoothstep(0.58, 0.88, wDist) * smoothstep(1.22, 0.92, wDist);
  const inOutlet = dz > 0 ? 1 - smoothstep(0.14, 0.42, Math.abs(dx / safeR)) : 0;
  const rim = rimBand * (1 - inOutlet);
  const drain = dz > 0 ? smoothstep(0, 0.95, dz / safeR) * inOutlet * 0.14 : 0;
  return {
    targetC: clampSigned(0.16 + outer * 0.18 + rim * 0.44 - drain),
    targetE: clampSigned(0.54 * floor + baseE * 0.28 * (1 - floor * 0.6) - 0.52 * rim),
    pvGain: (0.28 + 0.7 * r.ruggedness) * (0.25 + 0.75 * rim),
    strata: 0,
  };
};

const biasAlpineValley: LandformBiasFn = (r, dx, dz, wDist, _baseC, baseE) => {
  const safeR = Math.max(16, r.radius);
  const outer = smoothstep(1.22, 0.62, wDist);
  const bend = fbm2d(0, dz * 0.006, r.regionSeed + 131, 2) * safeR * 0.22;
  const trough = smoothstep(0.18, 1.0, Math.abs(dx - bend) / (safeR * 0.34));
  return {
    targetC: clampSigned(0.14 + outer * (0.06 + trough * 0.66)),
    targetE: clampSigned(0.56 * (1 - trough) + (baseE * 0.35 - 0.62) * trough),
    pvGain: (0.3 + 1.0 * r.ruggedness) * (0.2 + 0.8 * trough),
    strata: 0,
  };
};

const biasCanyon: LandformBiasFn = (r, dx, dz, wDist, _baseC, _baseE) => {
  const safeR = Math.max(16, r.radius);
  const mesa = smoothstep(1.08, 0.46, wDist);
  const wave = Math.sin((dz / safeR) * 3.4) * safeR * 0.16;
  const meander = fbm2d(dz * 0.006, dx * 0.003, r.regionSeed + 181, 3) * safeR * 0.34 + wave;
  const gorgeCut = smoothstep(0.28, 1.08, Math.abs(dx - meander) / (safeR * 0.18));
  return {
    targetC: clampSigned(0.08 + mesa * (0.06 + 0.58 * gorgeCut)),
    targetE: clampSigned(0.52 * (1 - gorgeCut) - 0.42 * mesa * gorgeCut),
    pvGain: (0.35 + 0.75 * r.ruggedness) * mesa * gorgeCut,
    strata: mesa * gorgeCut * 0.88,
  };
};

const biasCaldera: LandformBiasFn = (r, _dx, _dz, wDist, _baseC, baseE) => {
  const outer = smoothstep(1.18, 0.56, wDist);
  const rimArg = (wDist - 0.46) / 0.18;
  const rim = Math.exp(-(rimArg * rimArg));
  const crater = smoothstep(0.4, 0.14, wDist);
  return {
    targetC: clampSigned(0.14 + outer * 0.26 + rim * 0.72 - crater * 0.3),
    targetE: clampSigned(baseE * 0.4 - 0.56 * rim + 0.44 * crater),
    pvGain: (0.28 + 0.55 * r.ruggedness) * (0.2 + 0.8 * outer),
    strata: 0,
  };
};

const biasRidgedSpire: LandformBiasFn = (r, _dx, _dz, wDist, _baseC, baseE) => {
  const core = smoothstep(0.82, 0.16, wDist);
  const apron = smoothstep(0.96, 0.4, wDist);
  return {
    targetC: clampSigned(0.14 + apron * 0.18 + core * 0.58),
    targetE: clampSigned(-0.88 * core + baseE * 0.24 * (1 - core)),
    pvGain: 0.45 + (0.65 + 0.75 * r.ruggedness) * core,
    strata: 0,
  };
};

const LANDFORM_BIASES: Readonly<Record<WorldLandform, LandformBiasFn>> = {
  continent: biasContinent,
  island: biasIsland,
  archipelago: biasArchipelago,
  basin: biasBasin,
  alpine_valley: biasAlpineValley,
  canyon: biasCanyon,
  caldera: biasCaldera,
  ridged_spire: biasRidgedSpire,
};

const evalRimLift = (
  wx: number,
  wz: number,
  half: number,
  dwX: number,
  dwZ: number,
  seed: number,
) => {
  const nx = (wx + dwX * 0.65) / half;
  const nz = (wz + dwZ * 0.65) / half;
  const boxD = Math.max(Math.abs(nx), Math.abs(nz));
  const radD = Math.hypot(nx, nz) * 0.78;
  const edgeNoise = fbm2d(wx * 0.011, wz * 0.011, seed + 211, 3) * 0.1;
  const rawLift = smoothstep(0.56, 0.96, 0.6 * boxD + 0.4 * radD + edgeNoise);
  // Carve one organic river-outlet pass on the south perimeter so landlocked basins drain naturally instead of flooding.
  const passGap = nz > 0.2 ? smoothstep(0.14, 0.36, Math.abs(nx)) : 1;
  return rawLift * passGap;
};

const sampleClimate = (
  wx: number,
  wz: number,
  regions: readonly CompiledRegionField[],
  seed: number,
): { readonly climateIdx: number; readonly temp: number; readonly moist: number } => {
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

const evalCellFields = (
  wx: number,
  wz: number,
  half: number,
  edge: WorldTerrainEdge,
  seed: number,
  regions: readonly CompiledRegionField[],
  out: Float64Array,
  acc: Float64Array,
): void => {
  const dwX = fbm2d(wx * 0.0055, wz * 0.0055, seed + 101, 3) * 26;
  const dwZ = fbm2d(wx * 0.0055, wz * 0.0055, seed + 131, 3) * 26;
  const rimLift = edge === 'landlocked' ? evalRimLift(wx, wz, half, dwX, dwZ, seed) : 0;
  const valleyC = 0.16 + fbm2d((wx + dwX) * 0.0065, (wz + dwZ) * 0.0065, seed + 17, 4) * 0.13;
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
  const w0 = fbm2d((wx + dwX * 1.15) * 0.011, (wz + dwZ * 1.15) * 0.011, seed + 271, 4);
  const w1 =
    fbm2d((wx * 0.866 - wz * 0.5) * 0.024, (wx * 0.5 + wz * 0.866) * 0.024, seed + 353, 3) *
    (pvG > 1 ? 0.36 : 0.26);
  out[0] = clampSigned(c);
  out[1] = clampSigned(e);
  out[2] = foldPeaksValleys(clampSigned((w0 * 0.92 + w1) * 1.85));
  out[3] = pvG;
  out[4] = hasReg ? (sumStrata / sumPW) * maxW : 0;
  out[5] = elev;
};

/** Evaluates independent Continentalness, Erosion, and folded Peaks & Valleys fields across the terrain grid. */
export const generatePhysicalFields = (source: WorldSourceUnit): WorldPhysicalFields => {
  const { size, chunkSize, chunkQuads, seaLevel, seed, edge } = source.terrain;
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
  const regions = source.regions.map((r, ri) => compileRegionField(r, seaLevel, seed, ri));
  const half = size * 0.5;
  const scratch = new Float64Array(6);
  const acc = new Float64Array(7);

  for (let gz = 0; gz < gridSize; gz += 1) {
    const wz = gridWorldCoord(gz, gridSize, size);
    const rowBase = gz * gridSize;
    for (let gx = 0; gx < gridSize; gx += 1) {
      const wx = gridWorldCoord(gx, gridSize, size);
      const idx = rowBase + gx;
      evalCellFields(wx, wz, half, edge, seed, regions, scratch, acc);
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
