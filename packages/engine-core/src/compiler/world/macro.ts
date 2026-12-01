import {
  WORLD_CLIMATES,
  type WorldClimate,
  type WorldLandform,
  type WorldRegionSpec,
  type WorldSourceUnit,
} from '../../project/world/contract';
import { clamp01, createRng, fbm2d, gridWorldCoord, ridgedFbm2d, smax, smoothstep } from './noise';

export interface MacroTerrainField {
  readonly gridSize: number;
  readonly cellSize: number;
  readonly heights: Float32Array;
  readonly temperature: Float32Array;
  readonly moisture: Float32Array;
  readonly climates: Uint8Array;
}

const CLIMATE_BASE_TEMP = new Float64Array([0.18, 0.52, 0.85, 0.88, 0.72]);
const CLIMATE_BASE_MOIST = new Float64Array([0.42, 0.58, 0.16, 0.88, 0.28]);

const ARCHIPELAGO_ISLANDS = 7;

interface CompiledRegion {
  readonly spec: WorldRegionSpec;
  readonly landform: WorldLandform;
  readonly ax: number;
  readonly az: number;
  readonly radius: number;
  readonly elevDiff: number;
  readonly warpScale: number;
  readonly warpFreq: number;
  readonly outerDist: number;
  readonly innerDist: number;
  readonly blendK: number;
  readonly climateScale: number;
  readonly climateIdx: number;
  readonly baseTemp: number;
  readonly baseMoist: number;
  readonly regionSeed: number;
  readonly islands?: Float64Array;
}

const precomputeArchipelago = (radius: number, seed: number): Float64Array => {
  const rng = createRng(seed + 109);
  const data = new Float64Array(ARCHIPELAGO_ISLANDS * 3);
  for (let i = 0; i < ARCHIPELAGO_ISLANDS; i += 1) {
    const angle = (i / ARCHIPELAGO_ISLANDS) * Math.PI * 2 + rng() * 0.7;
    const offR = (0.12 + rng() * 0.58) * radius;
    const subR = (0.18 + rng() * 0.22) * radius;
    data[i * 3] = Math.cos(angle) * offR;
    data[i * 3 + 1] = Math.sin(angle) * offR;
    data[i * 3 + 2] = subR;
  }
  return data;
};

const compileRegion = (
  spec: WorldRegionSpec,
  oceanFloor: number,
  seed: number,
  ri: number,
): CompiledRegion => {
  const regionSeed = seed + ri * 7919;
  const climateIdx = Math.max(0, WORLD_CLIMATES.indexOf(spec.climate as WorldClimate));
  return {
    spec,
    landform: spec.landform,
    ax: spec.at[0],
    az: spec.at[1],
    radius: spec.radius,
    elevDiff: spec.elevation - oceanFloor,
    warpScale: Math.max(12, spec.radius * 0.28),
    warpFreq: Math.max(0.0025, 0.45 / spec.radius),
    outerDist: spec.radius * 1.35 + spec.blend,
    innerDist: spec.radius * 0.95,
    blendK: Math.max(2, spec.blend * 0.18),
    climateScale: Math.max(1, spec.radius + spec.blend),
    climateIdx,
    baseTemp: CLIMATE_BASE_TEMP[climateIdx] ?? 0.52,
    baseMoist: CLIMATE_BASE_MOIST[climateIdx] ?? 0.58,
    regionSeed,
    ...(spec.landform === 'archipelago'
      ? { islands: precomputeArchipelago(spec.radius, regionSeed) }
      : {}),
  };
};

const shapeContinent = (
  dx: number,
  dz: number,
  radius: number,
  elev: number,
  seed: number,
): number => {
  const dist = Math.hypot(dx, dz) / radius;
  const coast = smoothstep(1.12, 0.38, dist);
  const shelf = smoothstep(1.35, 0.82, dist) * 0.18;
  const ridge = ridgedFbm2d(dx * 0.0032, dz * 0.0032, seed + 17, 4);
  const detail = fbm2d(dx * 0.008, dz * 0.008, seed + 53, 4) * 0.18;
  return elev * (coast * (0.35 + 0.65 * ridge + detail) + shelf);
};

const shapeIsland = (
  dx: number,
  dz: number,
  radius: number,
  elev: number,
  seed: number,
): number => {
  const dist = Math.hypot(dx, dz) / radius;
  const shore = smoothstep(1.12, 0.62, dist) * 0.28;
  const dome = smoothstep(0.78, 0.12, dist);
  const ridge = ridgedFbm2d(dx * 0.0055, dz * 0.0055, seed + 31, 4);
  return elev * (shore + dome * (0.3 + 0.7 * ridge));
};

const shapeArchipelago = (
  dx: number,
  dz: number,
  radius: number,
  elev: number,
  seed: number,
  islands: Float64Array,
): number => {
  let best = 0;
  for (let i = 0; i < ARCHIPELAGO_ISLANDS; i += 1) {
    const base = i * 3;
    const sx = dx - islands[base]!;
    const sz = dz - islands[base + 1]!;
    const d = Math.hypot(sx, sz) / islands[base + 2]!;
    const h =
      smoothstep(1.05, 0.15, d) *
      (0.45 + 0.55 * ridgedFbm2d(sx * 0.007, sz * 0.007, seed + i * 29, 3));
    best = smax(best, h, 0.14);
  }
  const reef = smoothstep(1.18, 0.72, Math.hypot(dx, dz) / radius) * 0.1;
  return elev * (best + reef);
};

const shapeBasin = (dx: number, dz: number, radius: number, elev: number, seed: number): number => {
  const dist = Math.hypot(dx, dz) / radius;
  const outer = smoothstep(1.24, 0.58, dist);
  const notch = dz > 0 ? smoothstep(0.14, 0.42, Math.abs(dx / radius)) : 1;
  const rimArg = (dist - 0.78) / 0.21;
  const rim = Math.exp(-(rimArg * rimArg)) * notch;
  const floor = smoothstep(0.98, 0.05, dist);
  const ridge = ridgedFbm2d(dx * 0.0065, dz * 0.0065, seed + 71, 4);
  const hills = (fbm2d(dx * 0.014, dz * 0.014, seed + 97, 3) * 0.5 + 0.5) * 0.14;
  return elev * outer * (0.44 * floor + (0.44 + 0.56 * ridge) * rim + hills);
};

const shapeAlpineValley = (
  dx: number,
  dz: number,
  radius: number,
  elev: number,
  seed: number,
): number => {
  const dist = Math.hypot(dx, dz) / radius;
  const outer = smoothstep(1.12, 0.75, dist);
  const bend = fbm2d(0, dz * 0.003, seed + 131, 2) * radius * 0.22;
  const valleyDist = Math.abs(dx - bend) / (radius * 0.34);
  const trough = smoothstep(0.18, 1.0, valleyDist);
  const gentleSlope = clamp01(0.5 + dz / (radius * 2)) * 0.2;
  const ridge = ridgedFbm2d(dx * 0.0055, dz * 0.0055, seed + 157, 4);
  return elev * outer * (0.14 + gentleSlope + trough * (0.35 + 0.65 * ridge));
};

const shapeCanyon = (
  dx: number,
  dz: number,
  radius: number,
  elev: number,
  seed: number,
): number => {
  const dist = Math.hypot(dx, dz) / radius;
  const mesa = smoothstep(1.15, 0.52, dist);
  const wave = Math.sin((dz / radius) * 3.4) * radius * 0.16;
  const meander = fbm2d(dz * 0.006, dx * 0.003, seed + 181, 3) * radius * 0.36 + wave;
  const gorgeDist = Math.abs(dx - meander) / (radius * 0.17);
  const gorgeCut = smoothstep(0.32, 1.15, gorgeDist);
  const raw = 0.15 + 0.85 * mesa * gorgeCut;
  const scaled = raw * 6;
  const fl = Math.floor(scaled);
  const terraced = fl / 6 + ((scaled - fl) * 0.35) / 6;
  const grit = fbm2d(dx * 0.012, dz * 0.012, seed + 211, 3) * 0.06;
  return elev * (terraced + grit);
};

const shapeCaldera = (
  dx: number,
  dz: number,
  radius: number,
  elev: number,
  seed: number,
): number => {
  const dist = Math.hypot(dx, dz) / radius;
  const outer = smoothstep(1.08, 0.48, dist);
  const rimArg = (dist - 0.45) / 0.16;
  const rim = Math.exp(-(rimArg * rimArg));
  const crater = smoothstep(0.42, 0.16, dist) * 0.65;
  const ridge = ridgedFbm2d(dx * 0.006, dz * 0.006, seed + 239, 4);
  return elev * (outer * (0.28 + 0.45 * ridge) + rim * 0.65 - crater);
};

const shapeRidgedSpire = (
  dx: number,
  dz: number,
  radius: number,
  elev: number,
  seed: number,
): number => {
  const dist = Math.hypot(dx, dz) / radius;
  const basePlate = smoothstep(1.1, 0.4, dist) * 0.16;
  const spireCore = Math.exp(-Math.pow(dist / 0.34, 1.8));
  const sharpRidge = Math.pow(ridgedFbm2d(dx * 0.009, dz * 0.009, seed + 271, 4), 1.65);
  const flankArg = (dist - 0.48) / 0.18;
  const flankSpire = Math.exp(-(flankArg * flankArg)) * sharpRidge * 0.55;
  const strata = fbm2d(dx * 0.02, dz * 0.02, seed + 307, 3) * 0.08;
  return elev * (basePlate + spireCore * (0.42 + 0.68 * sharpRidge) + flankSpire + strata);
};

const evalLandform = (reg: CompiledRegion, dx: number, dz: number): number => {
  switch (reg.landform) {
    case 'continent':
      return shapeContinent(dx, dz, reg.radius, reg.elevDiff, reg.regionSeed);
    case 'island':
      return shapeIsland(dx, dz, reg.radius, reg.elevDiff, reg.regionSeed);
    case 'archipelago':
      return shapeArchipelago(dx, dz, reg.radius, reg.elevDiff, reg.regionSeed, reg.islands!);
    case 'basin':
      return shapeBasin(dx, dz, reg.radius, reg.elevDiff, reg.regionSeed);
    case 'alpine_valley':
      return shapeAlpineValley(dx, dz, reg.radius, reg.elevDiff, reg.regionSeed);
    case 'canyon':
      return shapeCanyon(dx, dz, reg.radius, reg.elevDiff, reg.regionSeed);
    case 'caldera':
      return shapeCaldera(dx, dz, reg.radius, reg.elevDiff, reg.regionSeed);
    case 'ridged_spire':
      return shapeRidgedSpire(dx, dz, reg.radius, reg.elevDiff, reg.regionSeed);
  }
};

const evalRegionHeight = (
  reg: CompiledRegion,
  wx: number,
  wz: number,
  oceanFloor: number,
  curH: number,
): number => {
  const warpX = fbm2d(wx * reg.warpFreq, wz * reg.warpFreq, reg.regionSeed + 11, 3) * reg.warpScale;
  const warpZ = fbm2d(wx * reg.warpFreq, wz * reg.warpFreq, reg.regionSeed + 37, 3) * reg.warpScale;
  const dx = wx + warpX - reg.ax;
  const dz = wz + warpZ - reg.az;
  const weight = smoothstep(reg.outerDist, reg.innerDist, Math.hypot(dx, dz));
  if (weight <= 0) return curH;
  const relief = evalLandform(reg, dx, dz);
  return smax(curH, oceanFloor + relief * weight, reg.blendK);
};

const writeClimateCell = (
  idx: number,
  wx: number,
  wz: number,
  height: number,
  seaLevel: number,
  regions: readonly CompiledRegion[],
  seed: number,
  climates: Uint8Array,
  temperature: Float32Array,
  moisture: Float32Array,
): void => {
  let bestWeight = -1;
  let bestClimateIdx = regions[0]?.climateIdx ?? 1;
  let weightSum = 0;
  let tempSum = 0;
  let moistSum = 0;
  for (let i = 0; i < regions.length; i += 1) {
    const r = regions[i]!;
    const dx = wx - r.ax;
    const dz = wz - r.az;
    const scaled = Math.hypot(dx, dz) / r.climateScale;
    const w = Math.exp(-(scaled * scaled));
    tempSum += r.baseTemp * w;
    moistSum += r.baseMoist * w;
    weightSum += w;
    if (w > bestWeight) {
      bestWeight = w;
      bestClimateIdx = r.climateIdx;
    }
  }
  const baseT = weightSum > 1e-6 ? tempSum / weightSum : 0.52;
  const baseM = weightSum > 1e-6 ? moistSum / weightSum : 0.55;
  const alt = Math.max(0, height - seaLevel);
  const noiseM = fbm2d(wx * 0.004, wz * 0.004, seed + 401, 3) * 0.14;
  climates[idx] = bestClimateIdx;
  temperature[idx] = clamp01(baseT - alt * 0.0048);
  moisture[idx] = clamp01(baseM + noiseM + (alt < 12 ? 0.1 : -alt * 0.001));
};

/** Generates the initial macro landmass SDF field, ocean floor gradient, and climate fields. */
export const generateMacroTerrain = (source: WorldSourceUnit): MacroTerrainField => {
  const { size, chunkSize, chunkQuads, oceanFloor, seaLevel, seed } = source.terrain;
  const chunksPerAxis = Math.round(size / chunkSize);
  const gridSize = chunksPerAxis * chunkQuads + 1;
  const cellSize = size / (gridSize - 1);
  const count = gridSize * gridSize;
  const heights = new Float32Array(count);
  const temperature = new Float32Array(count);
  const moisture = new Float32Array(count);
  const climates = new Uint8Array(count);
  const regions = source.regions.map((r, ri) => compileRegion(r, oceanFloor, seed, ri));

  for (let gz = 0; gz < gridSize; gz += 1) {
    const wz = gridWorldCoord(gz, gridSize, size);
    const rowBase = gz * gridSize;
    for (let gx = 0; gx < gridSize; gx += 1) {
      const wx = gridWorldCoord(gx, gridSize, size);
      const idx = rowBase + gx;
      let h = oceanFloor + fbm2d(wx * 0.0025, wz * 0.0025, seed + 5, 3) * 4.5;
      for (let ri = 0; ri < regions.length; ri += 1) {
        h = evalRegionHeight(regions[ri]!, wx, wz, oceanFloor, h);
      }
      heights[idx] = h;
      writeClimateCell(idx, wx, wz, h, seaLevel, regions, seed, climates, temperature, moisture);
    }
  }

  return { gridSize, cellSize, heights, temperature, moisture, climates };
};
