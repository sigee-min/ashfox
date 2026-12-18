import type { TerrainProfiles } from './biomeProfiles';
import { clamp01 } from '@ashfox/internal-contracts';
import { type WorldClimate } from '../../project/world/contract';

const computeSoilDepth = (
  slope: number,
  erosion: number,
  sediment: number,
  altAboveSea = 0,
): number =>
  Math.max(
    0,
    0.62 +
      erosion * 0.28 +
      Math.max(-0.35, Math.min(0.65, sediment * 0.25)) -
      Math.max(0, slope - 0.52) * 0.78 -
      Math.max(0, altAboveSea - 48) * 0.0065,
  );

interface BiomeSplatResult {
  readonly biomeProfiles: TerrainProfiles['biomes'];
  readonly presentClimates: ReadonlySet<WorldClimate>;
  readonly normals: Float32Array;
  readonly biomes: Uint8Array;
  readonly splatmap: Uint8Array;
  readonly heightMin: number;
  readonly heightMax: number;
}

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

type Climate = TerrainProfiles['climates'][number];

const classifyLand = (
  climate: Climate,
  ranges: TerrainProfiles['ranges'],
  temp: number,
  moist: number,
  sediment: number,
) => {
  for (let i = 0; i < ranges.length; i++) {
    const r = ranges[i]!;
    if (
      temp >= r.temperature[0] &&
      temp <= r.temperature[1] &&
      moist >= r.humidity[0] &&
      moist <= r.humidity[1]
    )
      return r.index;
  }
  const fertileMoist = clamp01(moist + Math.max(0, sediment) * 0.25);
  for (let i = 0; i < climate.cover.length; i++) {
    const r = climate.cover[i]!;
    if (temp < r.temp && sediment <= r.max && sediment > r.min && fertileMoist > r.fertility)
      return r.index;
  }
  return climate.fallback;
};

const isSnowPeakCell = (
  h: number,
  seaLevel: number,
  steepDrop: number,
  temp: number,
  lines: readonly number[],
) => {
  const baseLine = seaLevel + lines[temp < 0.26 ? 1 : 0]!;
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
  climate: Climate,
  ranges: TerrainProfiles['ranges'],
  river: number,
): number => {
  if (river > 0.32 || (sediment > 0.72 && river > 0.14 && h <= seaLevel + 14)) {
    return climate.channel;
  }
  if (h <= seaLevel - 1) return climate.submerged;
  if (h <= seaLevel + 2.5 && soilDepth > 0 && slope < 0.72 && climate.shore !== undefined) {
    return climate.shore;
  }
  if (soilDepth <= 0.06) {
    return climate.exposed;
  }
  if (climate.frozen && isSnowPeakCell(h, seaLevel, steepDrop, temp, climate.frozen.thresholds))
    return climate.frozen.index;
  return classifyLand(climate, ranges, temp, moist, sediment);
};

const writeSplatWeights = (
  splatmap: Uint8Array,
  sBase: number,
  channel: TerrainProfiles['biomes'][number]['splat'],
  soilDepth: number,
): void => {
  const rock = channel === 'rock' ? 1 : clamp01(1 - soilDepth / 0.3);
  const snow = channel === 'frozen' ? clamp01(soilDepth / 0.22) : 0;
  const sand = channel === 'sand' ? 1 - rock * 0.65 : 0;
  const grass = channel === 'vegetated' ? 1 - rock * 0.65 : 0;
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
  profiles: TerrainProfiles,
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
  const seen = new Uint8Array(profiles.climates.length);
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
    const index = climates[idx]!;
    seen[index] = 1;
    const biomeIdx = classifyCellBiome(
      h,
      seaLevel,
      slope,
      steepDrop,
      soilDepth,
      sedVal,
      temperature[idx]!,
      moisture[idx]!,
      profiles.climates[index]!,
      profiles.ranges,
      riverMask[idx]!,
    );
    biomes[idx] = biomeIdx;
    writeSplatWeights(splatmap, idx * 4, profiles.biomes[biomeIdx]!.splat, soilDepth);
  }

  const presentClimates = new Set(profiles.labels.filter((_, i) => seen[i]));
  return {
    biomeProfiles: profiles.biomes,
    normals,
    biomes,
    splatmap,
    heightMin,
    heightMax,
    presentClimates,
  };
};
