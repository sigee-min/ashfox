import { smoothstep } from '../../math/scalar';
import { clamp01 } from '@ashfox/internal-contracts';
import type { WorldSourceUnit } from '../../project/world/contract';
import { generatePhysicalFields } from './fields';
import { fbm2d, gridWorldCoord } from './noise';
import {
  CONTINENTALNESS_SPLINE,
  EROSION_SPLINE,
  EROSION_UPLIFT_SPLINE,
  PV_SPLINE,
  evalSpline,
} from './splines';

export interface MacroTerrainField {
  readonly gridSize: number;
  readonly cellSize: number;
  readonly heights: Float32Array;
  readonly erosionField: Float32Array;
  readonly temperature: Float32Array;
  readonly moisture: Float32Array;
  readonly climates: Uint8Array;
}

const evalGeomorphHeight = (
  c: number,
  e: number,
  pv: number,
  pvGain: number,
  strata: number,
  elevScale: number,
  seaLevel: number,
  oceanFloor: number,
): number => {
  const cVal = evalSpline(CONTINENTALNESS_SPLINE, c);
  if (cVal <= 0) {
    return seaLevel + cVal * (seaLevel - oceanFloor);
  }
  const eMult = evalSpline(EROSION_SPLINE, e);
  const eUplift = evalSpline(EROSION_UPLIFT_SPLINE, e);
  const pvVal = evalSpline(PV_SPLINE, pv) * pvGain;
  const normLand = Math.max(0.015, cVal * 0.66 + eUplift * 0.42 + pvVal * eMult * 0.28);
  let landH = seaLevel + normLand * elevScale;
  if (strata > 0.01) {
    const step = 6;
    const phase = landH / step;
    const base = Math.floor(phase);
    const frac = phase - base;
    const terraced = (base + smoothstep(0.66, 1, frac) * 0.72 + frac * 0.28) * step;
    landH = landH * (1 - strata * 0.45) + terraced * (strata * 0.45);
  }
  return landH;
};

/** Generates 3-field spline geomorphology heightfield and climate fields from `WorldSourceUnit`. */
export const generateMacroTerrain = (source: WorldSourceUnit): MacroTerrainField => {
  const { size, seaLevel, oceanFloor, seed } = source.terrain;
  const fields = generatePhysicalFields(source);
  const {
    gridSize,
    cellSize,
    continentalness,
    erosion,
    peaksValleys,
    pvGain,
    strataMask,
    elevScale,
  } = fields;
  const count = gridSize * gridSize;
  const heights = new Float32Array(count);
  const temperature = new Float32Array(count);
  const moisture = new Float32Array(count);

  for (let gz = 0; gz < gridSize; gz += 1) {
    const wz = gridWorldCoord(gz, gridSize, size);
    const rowBase = gz * gridSize;
    for (let gx = 0; gx < gridSize; gx += 1) {
      const wx = gridWorldCoord(gx, gridSize, size);
      const idx = rowBase + gx;
      const h = evalGeomorphHeight(
        continentalness[idx]!,
        erosion[idx]!,
        peaksValleys[idx]!,
        pvGain[idx]!,
        strataMask[idx]!,
        elevScale[idx]!,
        seaLevel,
        oceanFloor,
      );
      heights[idx] = h;
      const alt = Math.max(0, h - seaLevel);
      const noiseM = fbm2d(wx * 0.004, wz * 0.004, seed + 401, 3) * 0.14;
      temperature[idx] = clamp01(fields.temperatureBase[idx]! - alt * 0.0048);
      moisture[idx] = clamp01(fields.moistureBase[idx]! + noiseM + (alt < 12 ? 0.1 : -alt * 0.001));
    }
  }

  return {
    gridSize,
    cellSize,
    heights,
    erosionField: erosion,
    temperature,
    moisture,
    climates: fields.climates,
  };
};
