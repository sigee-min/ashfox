import { WORLD_CLIMATES, type WorldClimate } from '../../project/world/contract';
import { WORLD_BIOME_IDS, type WorldBiomeId } from './contract';
import { clamp01 } from './noise';

export interface BiomeSplatResult {
  readonly normals: Float32Array;
  readonly biomes: Uint8Array;
  readonly splatmap: Uint8Array;
  readonly heightMin: number;
  readonly heightMax: number;
}

const BIOME_INDEX = new Map<WorldBiomeId, number>(WORLD_BIOME_IDS.map((b, i) => [b, i]));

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
    const zm = Math.max(0, z - 1);
    const zp = Math.min(gridSize - 1, z + 1);
    for (let x = 0; x < gridSize; x += 1) {
      const xm = Math.max(0, x - 1);
      const xp = Math.min(gridSize - 1, x + 1);
      const hx = heights[z * gridSize + xm]! - heights[z * gridSize + xp]!;
      const hz = heights[zm * gridSize + x]! - heights[zp * gridSize + x]!;
      const nx = hx;
      const ny = twoCell;
      const nz = hz;
      const len = Math.hypot(nx, ny, nz) || 1;
      const base = (z * gridSize + x) * 3;
      normals[base] = nx / len;
      normals[base + 1] = ny / len;
      normals[base + 2] = nz / len;
    }
  }
  return normals;
};

const maxNeighborStep = (heights: Float32Array, gridSize: number, x: number, z: number): number => {
  const h = heights[z * gridSize + x]!;
  let maxDiff = 0;
  if (x > 0) maxDiff = Math.max(maxDiff, Math.abs(h - heights[z * gridSize + x - 1]!));
  if (x + 1 < gridSize) maxDiff = Math.max(maxDiff, Math.abs(h - heights[z * gridSize + x + 1]!));
  if (z > 0) maxDiff = Math.max(maxDiff, Math.abs(h - heights[(z - 1) * gridSize + x]!));
  if (z + 1 < gridSize) maxDiff = Math.max(maxDiff, Math.abs(h - heights[(z + 1) * gridSize + x]!));
  return maxDiff;
};

const classifyByClimate = (climate: WorldClimate, temp: number, moist: number): WorldBiomeId => {
  if (climate === 'volcanic') return 'volcanic_basalt';
  if (climate === 'tundra') return 'tundra';
  if (climate === 'arid') return moist > 0.35 ? 'savanna' : 'desert_sand';
  if (climate === 'tropical') return moist > 0.44 ? 'tropical_rainforest' : 'savanna';
  if (temp < 0.32) return 'tundra';
  return moist > 0.5 ? 'temperate_forest' : 'temperate_grass';
};

const classifyWhittakerBiome = (
  h: number,
  seaLevel: number,
  slope: number,
  stepM: number,
  temp: number,
  moist: number,
  climate: WorldClimate,
  river: number,
): WorldBiomeId => {
  if (river > 0.35) return 'riverbed';
  if (h <= seaLevel - 1) return 'ocean_floor';
  if (h <= seaLevel + 2 && slope < 0.55 && climate !== 'volcanic') return 'beach_sand';
  if (slope > 0.85 || stepM >= 3) {
    return climate === 'volcanic' ? 'volcanic_basalt' : 'alpine_rock';
  }
  const snowCrown = h >= seaLevel + 72 && slope <= 0.9 && stepM <= 3;
  const snowRidge = h >= seaLevel + 50 && temp < 0.45 && slope <= 0.68 && stepM <= 2;
  const isSnow = climate !== 'arid' && climate !== 'volcanic' && (snowCrown || snowRidge);
  if (isSnow) return 'snow_peak';
  return classifyByClimate(climate, temp, moist);
};

const packSplatWeights = (
  biome: WorldBiomeId,
  slope: number,
  stepM: number,
  _temp: number,
  h: number,
  seaLevel: number,
): readonly [number, number, number, number] => {
  let rock = clamp01((slope - 0.35) * 1.4 + (stepM >= 2 ? 0.45 : 0));
  let snow = biome === 'snow_peak' ? 1 : 0;
  const sand =
    biome === 'beach_sand' ||
    biome === 'desert_sand' ||
    biome === 'riverbed' ||
    biome === 'ocean_floor'
      ? 1
      : 0;
  const grass =
    biome === 'temperate_grass' ||
    biome === 'temperate_forest' ||
    biome === 'tropical_rainforest' ||
    biome === 'savanna' ||
    biome === 'tundra'
      ? 1
      : 0;
  if (h >= seaLevel + 52 && slope <= 0.68 && biome !== 'volcanic_basalt')
    snow = Math.max(snow, 0.9);
  if (biome === 'alpine_rock' || biome === 'volcanic_basalt') rock = Math.max(rock, 0.9);
  const total = rock + snow + grass + sand || 1;
  const r = Math.floor((rock / total) * 255);
  const g = Math.floor((snow / total) * 255);
  const b = Math.floor((grass / total) * 255);
  const a = 255 - r - g - b;
  return [r, g, b, a];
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
    for (let x = 0; x < gridSize; x += 1) {
      const idx = z * gridSize + x;
      const h = heights[idx]!;
      if (h < heightMin) heightMin = h;
      if (h > heightMax) heightMax = h;
      const ny = Math.max(0.01, normals[idx * 3 + 1]!);
      const slope = Math.sqrt(Math.max(0, 1 - ny * ny)) / ny;
      const stepM = maxNeighborStep(heights, gridSize, x, z);
      const climate = WORLD_CLIMATES[climates[idx]!] ?? 'temperate';
      const biome = classifyWhittakerBiome(
        h,
        seaLevel,
        slope,
        stepM,
        temperature[idx]!,
        moisture[idx]!,
        climate,
        riverMask[idx]!,
      );
      biomes[idx] = BIOME_INDEX.get(biome)!;
      const [r, g, b, a] = packSplatWeights(biome, slope, stepM, temperature[idx]!, h, seaLevel);
      const sBase = idx * 4;
      splatmap[sBase] = r;
      splatmap[sBase + 1] = g;
      splatmap[sBase + 2] = b;
      splatmap[sBase + 3] = a;
    }
  }

  return { normals, biomes, splatmap, heightMin, heightMax };
};
