import type { TerrainProfiles } from './biomeProfiles';
import { clamp01, smoothstep } from '@ashfox/internal-contracts';
import type { WorldSourceUnit } from '../../project/world/contract';
import { createPhysicalSampler } from './fields';
import { fbm2d } from '../../math/noise';
import { gridWorldCoord, ridgedMultifractal2d } from './noise';
import {
  ALPINE_EROSION_SPLINE,
  ALPINE_PV_SPLINE,
  ALPINE_UPLIFT_SPLINE,
  CONTINENTALNESS_SPLINE,
  EROSION_SPLINE,
  EROSION_UPLIFT_SPLINE,
  PV_SPLINE,
  evalSpline,
} from './splines';

interface MacroTerrainField {
  readonly climateProfiles: TerrainProfiles['climates'];
  readonly primaryClimate: number;
  readonly gridSize: number;
  readonly cellSize: number;
  readonly heights: Float32Array;
  readonly erosionField: Float32Array;
  readonly temperature: Float32Array;
  readonly moisture: Float32Array;
  readonly climates: Uint8Array;
}

const applyStrataTerracing = (landH: number, strata: number, highRelief: boolean): number => {
  if (!highRelief) {
    const step = 6;
    const phase = landH / step;
    const base = Math.floor(phase);
    const frac = phase - base;
    const terraced = (base + smoothstep(0.66, 1, frac) * 0.72 + frac * 0.28) * step;
    return landH * (1 - strata * 0.45) + terraced * (strata * 0.45);
  }
  const step = 7;
  const phase = landH / step;
  const base = Math.floor(phase);
  const frac = phase - base;
  const bench = (base + smoothstep(0.62, 1, frac) * 0.78 + frac * 0.22) * step;
  const subStep = 3;
  const subPhase = landH / subStep;
  const subFrac = subPhase - Math.floor(subPhase);
  const micro =
    (Math.floor(subPhase) + smoothstep(0.7, 1, subFrac) * 0.65 + subFrac * 0.35) * subStep;
  const terraced = bench * 0.72 + micro * 0.28;
  return landH * (1 - strata * 0.56) + terraced * (strata * 0.56);
};

const evalGeomorphHeight = (
  wx: number,
  wz: number,
  seed: number,
  fields: ReturnType<ReturnType<typeof createPhysicalSampler>>,
  seaLevel: number,
  oceanFloor: number,
  highRelief: boolean,
): number => {
  const {
    continentalness: c,
    erosion: e,
    peaksValleys: pv,
    pvGain,
    strataMask: strata,
    elevScale,
  } = fields;
  const cVal = evalSpline(CONTINENTALNESS_SPLINE, c);
  if (cVal <= 0) {
    return seaLevel + cVal * (seaLevel - oceanFloor);
  }
  const eMult = evalSpline(highRelief ? ALPINE_EROSION_SPLINE : EROSION_SPLINE, e);
  const eUplift = evalSpline(highRelief ? ALPINE_UPLIFT_SPLINE : EROSION_UPLIFT_SPLINE, e);
  const pvVal = evalSpline(highRelief ? ALPINE_PV_SPLINE : PV_SPLINE, pv) * pvGain;
  const cragW = highRelief ? smoothstep(0.55, 1.35, pvGain) * smoothstep(0.0, -0.55, e) : 0;
  const crag =
    cragW > 0.01
      ? (ridgedMultifractal2d(wx * 0.028, wz * 0.028, seed + 613, 4) - 0.35) * cragW * 0.24
      : 0;
  const normLand = highRelief
    ? Math.max(0.015, cVal * 0.64 + eUplift * 0.44 + pvVal * eMult * 0.3 + crag)
    : Math.max(0.015, cVal * 0.66 + eUplift * 0.42 + pvVal * eMult * 0.28);
  const landH = seaLevel + normLand * elevScale;
  return strata > 0.01 ? applyStrataTerracing(landH, strata, highRelief) : landH;
};

/** Generates 3-field spline geomorphology heightfield and climate fields from `WorldSourceUnit`. */
export const generateMacroTerrain = (
  profiles: TerrainProfiles,
  source: WorldSourceUnit,
  highRelief: boolean,
): MacroTerrainField => {
  const { size, seaLevel, oceanFloor, seed, chunkSize, chunkQuads } = source.terrain;
  const sample = createPhysicalSampler(profiles, source, highRelief);
  const gridSize = Math.round(size / chunkSize) * chunkQuads + 1;
  const cellSize = size / (gridSize - 1);
  const count = gridSize * gridSize;
  const climates = new Uint8Array(count);
  const erosionField = new Float32Array(count);
  const heights = new Float32Array(count);
  const temperature = new Float32Array(count);
  const moisture = new Float32Array(count);

  for (let gz = 0; gz < gridSize; gz += 1) {
    const wz = gridWorldCoord(gz, gridSize, size);
    const rowBase = gz * gridSize;
    for (let gx = 0; gx < gridSize; gx += 1) {
      const wx = gridWorldCoord(gx, gridSize, size);
      const idx = rowBase + gx;
      const fields = sample(wx, wz);
      climates[idx] = fields.climateIdx;
      erosionField[idx] = fields.erosion;
      const h = evalGeomorphHeight(wx, wz, seed, fields, seaLevel, oceanFloor, highRelief);
      heights[idx] = h;
      const alt = Math.max(0, h - seaLevel);
      const noiseM = fbm2d(wx * 0.004, wz * 0.004, seed + 401, 3) * 0.14;
      temperature[idx] = clamp01(fields.temperatureBase - alt * 0.0048);
      moisture[idx] = clamp01(fields.moistureBase + noiseM + (alt < 12 ? 0.1 : -alt * 0.001));
    }
  }

  return {
    gridSize,
    cellSize,
    heights,
    erosionField,
    temperature,
    moisture,
    climates,
    climateProfiles: profiles.climates,
    primaryClimate: profiles.primary,
  };
};
