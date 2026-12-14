import { clamp01 } from '@ashfox/internal-contracts';
import { WORLD_CLIMATES, type WorldClimate } from '../../project/world/contract';
import { WORLD_BIOME_IDS } from './contract';
import { computeSoilDepth } from './soilDepth';

/** Climate for a compiled climate-grid index; an out-of-range index is a compiler invariant break. */
export const climateAt = (idx: number): WorldClimate => {
  const climate = WORLD_CLIMATES[idx];
  if (climate === undefined) throw new Error(`world climate index ${idx} out of range`);
  return climate;
};

interface BiomeSplatResult {
  readonly presentClimates: ReadonlySet<WorldClimate>;
  readonly normals: Float32Array;
  readonly biomes: Uint8Array;
  readonly splatmap: Uint8Array;
  readonly heightMin: number;
  readonly heightMax: number;
}

export const BIOME_OCEAN_FLOOR = WORLD_BIOME_IDS.indexOf('ocean_floor');
export const BIOME_BEACH_SAND = WORLD_BIOME_IDS.indexOf('beach_sand');
export const BIOME_TEMPERATE_GRASS = WORLD_BIOME_IDS.indexOf('temperate_grass');
const BIOME_TEMPERATE_FOREST = WORLD_BIOME_IDS.indexOf('temperate_forest');
const BIOME_ALPINE_ROCK = WORLD_BIOME_IDS.indexOf('alpine_rock');
const BIOME_SNOW_PEAK = WORLD_BIOME_IDS.indexOf('snow_peak');
const BIOME_TUNDRA = WORLD_BIOME_IDS.indexOf('tundra');
const BIOME_DESERT_SAND = WORLD_BIOME_IDS.indexOf('desert_sand');
const BIOME_SAVANNA = WORLD_BIOME_IDS.indexOf('savanna');
const BIOME_TROPICAL_RAINFOREST = WORLD_BIOME_IDS.indexOf('tropical_rainforest');
const BIOME_VOLCANIC_BASALT = WORLD_BIOME_IDS.indexOf('volcanic_basalt');
export const BIOME_RIVERBED = WORLD_BIOME_IDS.indexOf('riverbed');

/** Quantizes heightfield columns to 1m integer elevation steps for seamless voxel placement. */
export const quantizeVoxelHeights = (heights: Float32Array): void => {
  for (let i = 0; i < heights.length; i += 1) {
    heights[i] = Math.round(heights[i]!) || 0;
  }
};

const computeHeightNormals = (
  heights: Float32Array,
  gridSize: number,
  cellSize: number,
): Float32Array => {
  const normals = new Float32Array(gridSize * gridSize * 3);

  for (let z = 0; z < gridSize; z += 1) {
    const zm = Math.max(0, z - 1);
    const zp = Math.min(gridSize - 1, z + 1);
    const spanZ = (zp - zm) * cellSize;
    const row = z * gridSize;
    const rowM = zm * gridSize;
    const rowP = zp * gridSize;
    for (let x = 0; x < gridSize; x += 1) {
      const xm = Math.max(0, x - 1);
      const xp = Math.min(gridSize - 1, x + 1);
      const spanX = (xp - xm) * cellSize;
      const hx = spanX > 0 ? (heights[row + xm]! - heights[row + xp]!) / spanX : 0;
      const hz = spanZ > 0 ? (heights[rowM + x]! - heights[rowP + x]!) / spanZ : 0;
      const len = Math.hypot(hx, 1, hz);
      const base = (row + x) * 3;
      normals[base] = hx / len;
      normals[base + 1] = 1 / len;
      normals[base + 2] = hz / len;
    }
  }
  return normals;
};

const classifyByClimateIdx = (
  climate: WorldClimate,
  temp: number,
  moist: number,
  sediment: number,
): number => {
  const fertileMoist = clamp01(moist + Math.max(0, sediment) * 0.25);
  if (climate === 'volcanic') return BIOME_VOLCANIC_BASALT;
  if (climate === 'tundra') return sediment > 0.55 ? BIOME_TEMPERATE_GRASS : BIOME_TUNDRA;
  if (climate === 'arid') return fertileMoist > 0.35 ? BIOME_SAVANNA : BIOME_DESERT_SAND;
  if (climate === 'tropical')
    return fertileMoist > 0.44 ? BIOME_TROPICAL_RAINFOREST : BIOME_SAVANNA;
  if (temp < 0.32 && sediment <= 0.35) return BIOME_TUNDRA;
  return fertileMoist > 0.5 ? BIOME_TEMPERATE_FOREST : BIOME_TEMPERATE_GRASS;
};

const isSnowPeakCell = (
  h: number,
  seaLevel: number,
  steepDrop: number,
  temp: number,
  climate: WorldClimate,
): boolean => {
  if (climate === 'arid' || climate === 'volcanic') return false;
  let baseLine = seaLevel + 86;
  if (climate === 'tundra') baseLine = seaLevel + 40;
  else if (temp < 0.26) baseLine = seaLevel + 52;
  const snowLine = baseLine + (temp - 0.2) * 28;
  if (h < snowLine) return false;
  const highAlpine = h >= snowLine + 24;
  const slopeLimit = highAlpine ? 0.56 : h >= snowLine + 10 ? 0.44 : 0.34;
  return steepDrop <= slopeLimit;
};

const classifyCellBiome = (
  h: number,
  seaLevel: number,
  slope: number,
  steepDrop: number,
  soilDepth: number,
  sediment: number,
  temp: number,
  moist: number,
  climate: WorldClimate,
  river: number,
): number => {
  if (river > 0.32 || (sediment > 0.72 && river > 0.14 && h <= seaLevel + 14)) {
    return BIOME_RIVERBED;
  }
  if (h <= seaLevel - 1) return BIOME_OCEAN_FLOOR;
  if (h <= seaLevel + 2.5 && soilDepth > 0 && slope < 0.72 && climate !== 'volcanic') {
    return BIOME_BEACH_SAND;
  }
  if (soilDepth <= 0.06) {
    return climate === 'volcanic' ? BIOME_VOLCANIC_BASALT : BIOME_ALPINE_ROCK;
  }
  if (isSnowPeakCell(h, seaLevel, steepDrop, temp, climate)) return BIOME_SNOW_PEAK;
  return classifyByClimateIdx(climate, temp, moist, sediment);
};

const writeSplatWeights = (
  splatmap: Uint8Array,
  sBase: number,
  biomeIdx: number,
  soilDepth: number,
): void => {
  const isSnow = biomeIdx === BIOME_SNOW_PEAK;
  const isRock = biomeIdx === BIOME_ALPINE_ROCK || biomeIdx === BIOME_VOLCANIC_BASALT;
  const rock = isRock ? 1 : clamp01(1 - soilDepth / 0.3);
  const snow = isSnow ? clamp01(soilDepth / 0.22) : 0;
  const sand =
    biomeIdx === BIOME_BEACH_SAND ||
    biomeIdx === BIOME_DESERT_SAND ||
    biomeIdx === BIOME_RIVERBED ||
    biomeIdx === BIOME_OCEAN_FLOOR
      ? 1 - rock * 0.65
      : 0;
  const grass =
    biomeIdx === BIOME_TEMPERATE_GRASS ||
    biomeIdx === BIOME_TEMPERATE_FOREST ||
    biomeIdx === BIOME_TROPICAL_RAINFOREST ||
    biomeIdx === BIOME_SAVANNA ||
    biomeIdx === BIOME_TUNDRA
      ? 1 - rock * 0.65
      : 0;
  const total = rock + snow + grass + sand || 1;
  const r = Math.floor((rock / total) * 255);
  const g = Math.floor((snow / total) * 255);
  const b = Math.floor((grass / total) * 255);
  splatmap[sBase] = r;
  splatmap[sBase + 1] = g;
  splatmap[sBase + 2] = b;
  splatmap[sBase + 3] = 255 - r - g - b;
};

/** Computes vertex normals, soil-depth rock exposure, Whittaker biomes, and 4-channel splatmap (R=rock, G=snow, B=grass, A=sand). */
export const compileBiomesAndSplatmap = (
  heights: Float32Array,
  temperature: Float32Array,
  moisture: Float32Array,
  climates: Uint8Array,
  riverMask: Float32Array,
  erosionField: Float32Array,
  sediment: Float32Array,
  gridSize: number,
  cellSize: number,
  seaLevel: number,
): BiomeSplatResult => {
  const count = gridSize * gridSize;
  const normals = computeHeightNormals(heights, gridSize, cellSize);
  const biomes = new Uint8Array(count);
  const splatmap = new Uint8Array(count * 4);
  const presentClimates = new Set<WorldClimate>();
  let heightMin = Infinity;
  let heightMax = -Infinity;

  for (let idx = 0; idx < count; idx += 1) {
    const h = heights[idx]!;
    if (h < heightMin) heightMin = h;
    if (h > heightMax) heightMax = h;
    const ny = Math.max(0.01, normals[idx * 3 + 1]!);
    const slope = Math.sqrt(Math.max(0, 1 - ny * ny)) / ny;
    const steepDrop = 1 - ny;
    const sedVal = sediment[idx]!;
    const soilDepth = computeSoilDepth(slope, erosionField[idx]!, sedVal, h - seaLevel);
    const climate = climateAt(climates[idx]!);
    presentClimates.add(climate);
    const biomeIdx = classifyCellBiome(
      h,
      seaLevel,
      slope,
      steepDrop,
      soilDepth,
      sedVal,
      temperature[idx]!,
      moisture[idx]!,
      climate,
      riverMask[idx]!,
    );
    biomes[idx] = biomeIdx;
    writeSplatWeights(splatmap, idx * 4, biomeIdx, soilDepth);
  }

  return { normals, biomes, splatmap, heightMin, heightMax, presentClimates };
};
