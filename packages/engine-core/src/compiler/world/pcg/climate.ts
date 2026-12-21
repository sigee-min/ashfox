import { clamp01, fnv1a32 } from '@ashfox/internal-contracts';
import {
  PCG_QUANT,
  type PcgBufferLayout,
  type PcgStageStats,
  type PcgTileConfig,
  fieldDigestHex,
  hexDigest,
  quantize,
} from './graph';
import type { PcgErosionTile } from './erosion';
import { type PcgMacroSummary, sampleMacroSummaryBilinear } from './macro';
import type { PcgWaterTile } from './water';

export const BIOME_WEIGHT_CHANNELS = 6;

export interface PcgClimateTile {
  readonly layout: PcgBufferLayout;
  readonly temperature: Float32Array;
  readonly moisture: Float32Array;
  readonly soilDepth: Float32Array;
  readonly sunExposure: Float32Array;
  /** Channels per vertex: [rock, snow, forest, grass, sand, wetland]. */
  readonly biomeWeights: Float32Array;
  readonly stats: PcgStageStats;
  readonly digest: string;
}

const SUN_X = -0.5;
const SUN_Y = 0.72;
const SUN_Z = -0.48;
const SUN_LEN = Math.hypot(SUN_X, SUN_Y, SUN_Z);
const SX = SUN_X / SUN_LEN;
const SY = SUN_Y / SUN_LEN;
const SZ = SUN_Z / SUN_LEN;

const writeNormalizedWeights = (
  out: Float32Array,
  base: number,
  rock: number,
  snow: number,
  forest: number,
  grass: number,
  sand: number,
  wetland: number,
): void => {
  const sum = rock + snow + forest + grass + sand + wetland || 1;
  const w0 = quantize(rock / sum, PCG_QUANT.weight);
  const w1 = quantize(snow / sum, PCG_QUANT.weight);
  const w2 = quantize(forest / sum, PCG_QUANT.weight);
  const w3 = quantize(grass / sum, PCG_QUANT.weight);
  const w4 = quantize(sand / sum, PCG_QUANT.weight);
  const w5 = quantize(Math.max(0, 1 - (w0 + w1 + w2 + w3 + w4)), PCG_QUANT.weight);
  out[base] = w0;
  out[base + 1] = w1;
  out[base + 2] = w2;
  out[base + 3] = w3;
  out[base + 4] = w4;
  out[base + 5] = w5;
};

const evalClimateWeights = (
  out: Float32Array,
  base: number,
  temp: number,
  moist: number,
  soil: number,
  slope: number,
  shore: number,
  isOcean: number,
  river: number,
  isLake: number,
): void => {
  const rock = clamp01(1 - soil / 0.32 + Math.max(0, slope - 0.85));
  const snow = temp < 0.28 ? clamp01((0.28 - temp) * 4) * (1 - Math.max(0, slope - 0.7)) : 0;
  const sand = isOcean || shore > 0.35 ? clamp01(shore + (isOcean ? 0.5 : 0)) : 0;
  const wetland = river > 0.2 || isLake ? clamp01(0.4 + moist * 0.6) : 0;
  const forest = moist > 0.48 && temp > 0.25 && soil > 0.2 ? clamp01((moist - 0.48) * 2.2) : 0;
  const grass = clamp01(soil * 1.1 * (1 - snow) * (1 - rock * 0.6));
  writeNormalizedWeights(out, base, rock, snow, forest, grass, sand, wetland);
};

export const evaluateClimateTile = (
  erosion: PcgErosionTile,
  water: PcgWaterTile,
  summary: PcgMacroSummary,
  cfg: PcgTileConfig,
): PcgClimateTile => {
  const { layout } = erosion;
  const { tileVerts, coreCount, originX, originZ, halo } = layout;
  const temperature = new Float32Array(coreCount);
  const moisture = new Float32Array(coreCount);
  const soilDepth = new Float32Array(coreCount);
  const sunExposure = new Float32Array(coreCount);
  const biomeWeights = new Float32Array(coreCount * BIOME_WEIGHT_CHANNELS);

  for (let cz = 0; cz < tileVerts; cz += 1) {
    const wz = (originZ + halo + cz) * cfg.cellSize;
    for (let cx = 0; cx < tileVerts; cx += 1) {
      const wx = (originX + halo + cx) * cfg.cellSize;
      const c = cz * tileVerts + cx;
      const alt = Math.max(0, erosion.heights[c]! - cfg.seaLevel);
      const nBase = c * 3;
      const nx = erosion.normals[nBase]!;
      const ny = Math.max(0.01, erosion.normals[nBase + 1]!);
      const nz = erosion.normals[nBase + 2]!;
      const slope = Math.sqrt(Math.max(0, 1 - ny * ny)) / ny;
      const sum = sampleMacroSummaryBilinear(summary, wx, wz);
      const temp = clamp01(erosion.tempBase[c]! - alt * 0.0052);
      const hydroBoost = Math.max(
        water.shoreMask[c]! * 0.35,
        water.riverMask[c]! * 0.45,
        water.lakeMask[c]! ? 0.5 : 0,
        water.oceanMask[c]! ? 0.4 : 0,
      );
      const moist = clamp01(
        erosion.moistBase[c]! + hydroBoost + Math.min(0.2, Math.sqrt(sum.flux) * 0.03),
      );
      const soil = Math.max(
        0,
        0.55 +
          Math.max(-0.3, Math.min(0.55, erosion.sedimentDelta[c]! * 0.25)) +
          erosion.deltaDeposit[c]! * 0.4 -
          Math.max(0, slope - 0.5) * 0.72 -
          Math.max(0, alt - 42) * 0.007,
      );
      const ndotl = Math.max(0, nx * SX + ny * SY + nz * SZ);
      const horizonOcc = Math.atan(Math.max(0, sum.horizonSlope)) / (Math.PI * 0.5);
      temperature[c] = quantize(temp, PCG_QUANT.weight);
      moisture[c] = quantize(moist, PCG_QUANT.weight);
      soilDepth[c] = quantize(soil, PCG_QUANT.height);
      sunExposure[c] = quantize(clamp01(ndotl * (1 - horizonOcc * 0.85)), PCG_QUANT.weight);
      evalClimateWeights(
        biomeWeights,
        c * BIOME_WEIGHT_CHANNELS,
        temp,
        moist,
        soil,
        slope,
        water.shoreMask[c]!,
        water.oceanMask[c]!,
        water.riverMask[c]!,
        water.lakeMask[c]!,
      );
    }
  }
  const digest = hexDigest(
    fnv1a32(
      `${layout.tx},${layout.tz}|${fieldDigestHex(temperature)}|${fieldDigestHex(moisture)}|${fieldDigestHex(biomeWeights)}`,
    ),
  );
  return {
    layout,
    temperature,
    moisture,
    soilDepth,
    sunExposure,
    biomeWeights,
    stats: {
      sampleCount: coreCount,
      stencilReads: 0,
      maxReadRadius: 0,
      scratchBytes: 0,
    },
    digest,
  };
};
