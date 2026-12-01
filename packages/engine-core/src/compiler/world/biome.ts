import { WORLD_CLIMATES, type WorldClimate } from '../../project/world/contract';
import { WORLD_BIOME_IDS } from './contract';
import { clamp01 } from './noise';

export interface BiomeSplatResult {
  readonly normals: Float32Array;
  readonly biomes: Uint8Array;
  readonly splatmap: Uint8Array;
  readonly heightMin: number;
  readonly heightMax: number;
}

const BIOME_OCEAN_FLOOR = WORLD_BIOME_IDS.indexOf('ocean_floor');
const BIOME_BEACH_SAND = WORLD_BIOME_IDS.indexOf('beach_sand');
const BIOME_TEMPERATE_GRASS = WORLD_BIOME_IDS.indexOf('temperate_grass');
const BIOME_TEMPERATE_FOREST = WORLD_BIOME_IDS.indexOf('temperate_forest');
const BIOME_ALPINE_ROCK = WORLD_BIOME_IDS.indexOf('alpine_rock');
const BIOME_SNOW_PEAK = WORLD_BIOME_IDS.indexOf('snow_peak');
const BIOME_TUNDRA = WORLD_BIOME_IDS.indexOf('tundra');
const BIOME_DESERT_SAND = WORLD_BIOME_IDS.indexOf('desert_sand');
const BIOME_SAVANNA = WORLD_BIOME_IDS.indexOf('savanna');
const BIOME_TROPICAL_RAINFOREST = WORLD_BIOME_IDS.indexOf('tropical_rainforest');
const BIOME_VOLCANIC_BASALT = WORLD_BIOME_IDS.indexOf('volcanic_basalt');
const BIOME_RIVERBED = WORLD_BIOME_IDS.indexOf('riverbed');

/** Quantizes heightfield columns to 1m integer elevation steps for seamless voxel placement. */
export const quantizeVoxelHeights = (heights: Float32Array): void => {
  for (let i = 0; i < heights.length; i += 1) {
    heights[i] = Math.round(heights[i]!);
  }
};

export const computeHeightNormals = (
  heights: Float32Array,
  gridSize: number,
  cellSize: number,
): Float32Array => {
  const normals = new Float32Array(gridSize * gridSize * 3);
  const twoCell = 2 * cellSize;
  for (let z = 0; z < gridSize; z += 1) {
    const zm = z > 0 ? z - 1 : 0;
    const zp = z + 1 < gridSize ? z + 1 : gridSize - 1;
    const row = z * gridSize;
    const rowM = zm * gridSize;
    const rowP = zp * gridSize;
    for (let x = 0; x < gridSize; x += 1) {
      const xm = x > 0 ? x - 1 : 0;
      const xp = x + 1 < gridSize ? x + 1 : gridSize - 1;
      const hx = heights[row + xm]! - heights[row + xp]!;
      const hz = heights[rowM + x]! - heights[rowP + x]!;
      const len = Math.hypot(hx, twoCell, hz) || 1;
      const base = (row + x) * 3;
      normals[base] = hx / len;
      normals[base + 1] = twoCell / len;
      normals[base + 2] = hz / len;
    }
  }
  return normals;
};

const maxNeighborStep = (heights: Float32Array, gridSize: number, x: number, z: number): number => {
  const idx = z * gridSize + x;
  const h = heights[idx]!;
  let maxDiff = 0;
  if (x > 0) maxDiff = Math.max(maxDiff, Math.abs(h - heights[idx - 1]!));
  if (x + 1 < gridSize) maxDiff = Math.max(maxDiff, Math.abs(h - heights[idx + 1]!));
  if (z > 0) maxDiff = Math.max(maxDiff, Math.abs(h - heights[idx - gridSize]!));
  if (z + 1 < gridSize) maxDiff = Math.max(maxDiff, Math.abs(h - heights[idx + gridSize]!));
  return maxDiff;
};

const classifyByClimateIdx = (climate: WorldClimate, temp: number, moist: number): number => {
  if (climate === 'volcanic') return BIOME_VOLCANIC_BASALT;
  if (climate === 'tundra') return BIOME_TUNDRA;
  if (climate === 'arid') return moist > 0.35 ? BIOME_SAVANNA : BIOME_DESERT_SAND;
  if (climate === 'tropical') return moist > 0.44 ? BIOME_TROPICAL_RAINFOREST : BIOME_SAVANNA;
  if (temp < 0.32) return BIOME_TUNDRA;
  return moist > 0.5 ? BIOME_TEMPERATE_FOREST : BIOME_TEMPERATE_GRASS;
};

const isSnowPeakCell = (
  h: number,
  seaLevel: number,
  steepDrop: number,
  stepM: number,
  temp: number,
  climate: WorldClimate,
): boolean => {
  if (climate === 'arid' || climate === 'volcanic') return false;
  let baseLine = seaLevel + 62;
  if (climate === 'tundra') baseLine = seaLevel + 22;
  else if (temp < 0.26) baseLine = seaLevel + 44;
  const snowLine = baseLine + (temp - 0.2) * 30;
  if (h < snowLine) return false;
  const highAlpine = h >= snowLine + 24;
  const slopeLimit = highAlpine ? 0.78 : h >= snowLine + 10 ? 0.6 : 0.46;
  const stepLimit = highAlpine ? 7 : 5;
  return steepDrop <= slopeLimit && stepM < stepLimit;
};

const classifyWhittakerBiomeIdx = (
  h: number,
  seaLevel: number,
  slope: number,
  steepDrop: number,
  stepM: number,
  temp: number,
  moist: number,
  climate: WorldClimate,
  river: number,
): number => {
  if (river > 0.35) return BIOME_RIVERBED;
  if (h <= seaLevel - 1) return BIOME_OCEAN_FLOOR;
  if (h <= seaLevel + 2.5 && slope < 0.72 && climate !== 'volcanic') return BIOME_BEACH_SAND;
  if (isSnowPeakCell(h, seaLevel, steepDrop, stepM, temp, climate)) return BIOME_SNOW_PEAK;
  if (steepDrop > 0.68 || slope > 2.2 || stepM >= 5) {
    return climate === 'volcanic' ? BIOME_VOLCANIC_BASALT : BIOME_ALPINE_ROCK;
  }
  return classifyByClimateIdx(climate, temp, moist);
};

const writeSplatWeights = (
  splatmap: Uint8Array,
  sBase: number,
  biomeIdx: number,
  slope: number,
  steepDrop: number,
  stepM: number,
  h: number,
  seaLevel: number,
): void => {
  const isSnow = biomeIdx === BIOME_SNOW_PEAK;
  const isRock = biomeIdx === BIOME_ALPINE_ROCK || biomeIdx === BIOME_VOLCANIC_BASALT;
  let rock = isSnow
    ? clamp01((steepDrop - 0.36) * 2.2)
    : clamp01((slope - 0.72) * 1.1 + (stepM >= 3 ? 0.5 : 0));
  let snow = isSnow ? 1 : 0;
  const sand =
    biomeIdx === BIOME_BEACH_SAND ||
    biomeIdx === BIOME_DESERT_SAND ||
    biomeIdx === BIOME_RIVERBED ||
    biomeIdx === BIOME_OCEAN_FLOOR
      ? 1
      : 0;
  const grass =
    biomeIdx === BIOME_TEMPERATE_GRASS ||
    biomeIdx === BIOME_TEMPERATE_FOREST ||
    biomeIdx === BIOME_TROPICAL_RAINFOREST ||
    biomeIdx === BIOME_SAVANNA ||
    biomeIdx === BIOME_TUNDRA
      ? 1
      : 0;
  if (isSnow && h >= seaLevel + 28 && steepDrop <= 0.72) snow = Math.max(snow, 0.96);
  if (isRock) {
    rock = Math.max(rock, 0.95);
    snow = 0;
  }
  const total = rock + snow + grass + sand || 1;
  const r = Math.floor((rock / total) * 255);
  const g = Math.floor((snow / total) * 255);
  const b = Math.floor((grass / total) * 255);
  splatmap[sBase] = r;
  splatmap[sBase + 1] = g;
  splatmap[sBase + 2] = b;
  splatmap[sBase + 3] = 255 - r - g - b;
};

/** Computes vertex normals, Whittaker biomes, and 4-channel normalized splatmap (R=rock, G=snow, B=grass, A=sand). */
export const compileBiomesAndSplatmap = (
  heights: Float32Array,
  temperature: Float32Array,
  moisture: Float32Array,
  climates: Uint8Array,
  riverMask: Float32Array,
  gridSize: number,
  cellSize: number,
  seaLevel: number,
): BiomeSplatResult => {
  const count = gridSize * gridSize;
  const normals = computeHeightNormals(heights, gridSize, cellSize);
  const biomes = new Uint8Array(count);
  const splatmap = new Uint8Array(count * 4);
  let heightMin = Infinity;
  let heightMax = -Infinity;

  for (let z = 0; z < gridSize; z += 1) {
    const rowBase = z * gridSize;
    for (let x = 0; x < gridSize; x += 1) {
      const idx = rowBase + x;
      const h = heights[idx]!;
      if (h < heightMin) heightMin = h;
      if (h > heightMax) heightMax = h;
      const ny = Math.max(0.01, normals[idx * 3 + 1]!);
      const slope = Math.sqrt(Math.max(0, 1 - ny * ny)) / ny;
      const steepDrop = 1 - ny;
      const stepM = maxNeighborStep(heights, gridSize, x, z);
      const climate = WORLD_CLIMATES[climates[idx]!] ?? 'temperate';
      const biomeIdx = classifyWhittakerBiomeIdx(
        h,
        seaLevel,
        slope,
        steepDrop,
        stepM,
        temperature[idx]!,
        moisture[idx]!,
        climate,
        riverMask[idx]!,
      );
      biomes[idx] = biomeIdx;
      writeSplatWeights(splatmap, idx * 4, biomeIdx, slope, steepDrop, stepM, h, seaLevel);
    }
  }

  return { normals, biomes, splatmap, heightMin, heightMax };
};
