import {
  WORLD_CLIMATES,
  type WorldClimate,
  type WorldLandform,
  type WorldRegionSpec,
  type WorldSourceUnit,
} from '../../project/world/contract';
import {
  ARCHIPELAGO_ISLANDS,
  evalLandformShape,
  hypsometricShape,
  warpedRegionDist,
} from './macroShape';
import { clamp01, createRng, fbm2d, gridWorldCoord, smax, smoothstep } from './noise';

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

interface CompiledRegion {
  readonly landform: WorldLandform;
  readonly ax: number;
  readonly az: number;
  readonly radius: number;
  readonly elevDiff: number;
  readonly aboveSea: number;
  readonly seaFrac: number;
  readonly blendNorm: number;
  readonly blendK: number;
  readonly coastWarp: number;
  readonly coastalPlain: number;
  readonly ruggedness: number;
  readonly hypsometric: boolean;
  readonly climateScale: number;
  readonly elevBias: number;
  readonly rOuterW: number;
  readonly rInnerW: number;
  readonly climateIdx: number;
  readonly baseTemp: number;
  readonly baseMoist: number;
  readonly regionSeed: number;
  readonly islands?: Float64Array;
}

const HYPSOMETRIC_LANDFORMS = new Set<WorldLandform>([
  'continent',
  'island',
  'archipelago',
  'basin',
  'alpine_valley',
]);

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
  seaLevel: number,
  seed: number,
  ri: number,
): CompiledRegion => {
  const regionSeed = seed + ri * 7919;
  const climateIdx = Math.max(0, WORLD_CLIMATES.indexOf(spec.climate as WorldClimate));
  const elevDiff = spec.elevation - oceanFloor;
  return {
    landform: spec.landform,
    ax: spec.at[0],
    az: spec.at[1],
    radius: spec.radius,
    elevDiff,
    aboveSea: spec.elevation - seaLevel,
    seaFrac: elevDiff > 1e-4 ? clamp01((seaLevel - oceanFloor) / elevDiff) : 0,
    blendNorm: spec.blend / Math.max(1, spec.radius),
    blendK: Math.max(2, spec.blend * 0.18),
    coastWarp: spec.coastWarp,
    coastalPlain: spec.coastalPlain,
    ruggedness: spec.ruggedness,
    hypsometric: HYPSOMETRIC_LANDFORMS.has(spec.landform),
    climateScale: Math.max(1, spec.radius + spec.blend * 0.5),
    elevBias: Math.max(0, spec.elevation) * 0.004,
    rOuterW: spec.radius + spec.blend * 0.4,
    rInnerW: spec.radius * 0.3,
    climateIdx,
    baseTemp: CLIMATE_BASE_TEMP[climateIdx] ?? 0.52,
    baseMoist: CLIMATE_BASE_MOIST[climateIdx] ?? 0.58,
    regionSeed,
    ...(spec.landform === 'archipelago'
      ? { islands: precomputeArchipelago(spec.radius, regionSeed) }
      : {}),
  };
};

const evalRegionHeight = (
  reg: CompiledRegion,
  wx: number,
  wz: number,
  oceanFloor: number,
  curH: number,
): number => {
  const dx = wx - reg.ax;
  const dz = wz - reg.az;
  const wDist = warpedRegionDist(dx, dz, reg.radius, reg.regionSeed, reg.coastWarp);
  const weight = smoothstep(1.38 + reg.blendNorm, 0.98, wDist);
  if (weight <= 0) return curH;
  let relief = evalLandformShape(
    reg.landform,
    dx,
    dz,
    reg.radius,
    reg.elevDiff,
    reg.regionSeed,
    reg.coastWarp,
    reg.ruggedness,
    reg.islands,
  );
  if (reg.hypsometric && reg.elevDiff > 1e-4) {
    relief =
      hypsometricShape(relief / reg.elevDiff, reg.seaFrac, reg.coastalPlain, reg.aboveSea) *
      reg.elevDiff;
  }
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
  const jitter = fbm2d(wx * 0.018, wz * 0.018, seed + 433, 3);
  for (let i = 0; i < regions.length; i += 1) {
    const r = regions[i]!;
    const rawDist = Math.hypot(wx - r.ax, wz - r.az);
    const dist = Math.max(0, rawDist + jitter * r.radius * 0.22);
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
  const regions = source.regions.map((r, ri) => compileRegion(r, oceanFloor, seaLevel, seed, ri));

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
