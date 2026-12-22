import { clamp01, fnv1a32 } from '@ashfox/internal-contracts';
import { pcgNormZero } from '../../../../../library/sdk/spec/pcgTile';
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
import { PcgConstraintError } from './routes';

const DEFAULT_RIVER_FLUX_THRESHOLD = 4.5;

/** Resolves and validates the finite river flux threshold once with canonical zero normalization. */
export const resolveRiverFluxThreshold = (value: number | undefined, subject = 'water'): number => {
  const raw = value === undefined ? DEFAULT_RIVER_FLUX_THRESHOLD : value;
  if (!Number.isFinite(raw)) {
    throw new PcgConstraintError(
      'invalid_river_flux_threshold',
      subject,
      { file: subject, line: 1, column: 1 },
      `riverFluxThreshold must be finite; received ${String(raw)}`,
    );
  }
  return pcgNormZero(raw);
};

export interface PcgWaterTile {
  readonly layout: PcgBufferLayout;
  readonly waterLevel: Float32Array;
  readonly waterDepth: Float32Array;
  readonly flowX: Float32Array;
  readonly flowZ: Float32Array;
  readonly flowMag: Float32Array;
  readonly riverMask: Float32Array;
  readonly lakeMask: Uint8Array;
  readonly shoreMask: Float32Array;
  readonly oceanMask: Uint8Array;
  readonly hasDownhillExit: Uint8Array;
  readonly stats: PcgStageStats;
  readonly digest: string;
}

const sampleSpillGradient = (
  summary: PcgMacroSummary,
  wx: number,
  wz: number,
  eps: number,
): readonly [number, number] => {
  const sXp = sampleMacroSummaryBilinear(summary, wx + eps, wz).spillLevel;
  const sXm = sampleMacroSummaryBilinear(summary, wx - eps, wz).spillLevel;
  const sZp = sampleMacroSummaryBilinear(summary, wx, wz + eps).spillLevel;
  const sZm = sampleMacroSummaryBilinear(summary, wx, wz - eps).spillLevel;
  return [-(sXp - sXm) / (2 * eps), -(sZp - sZm) / (2 * eps)];
};

interface WaterSurfaceSample {
  readonly isOcean: boolean;
  readonly isLake: boolean;
  readonly river: number;
  readonly shore: number;
  readonly depth: number;
  readonly level: number;
  readonly speed: number;
  readonly dirX: number;
  readonly dirZ: number;
  readonly exitOk: number;
}

const computeRiverAmount = (
  isOcean: boolean,
  isLake: boolean,
  divide: number,
  fluxVal: number,
  thresh: number,
  sqrtThresh: number,
): number => {
  if (isOcean || isLake || divide || fluxVal < thresh) return 0;
  return clamp01((Math.sqrt(fluxVal) - sqrtThresh) / Math.max(1, sqrtThresh * 2));
};

const computeSurfaceState = (
  bed: number,
  seaLevel: number,
  spillLevel: number,
  river: number,
): { readonly level: number; readonly depth: number; readonly shore: number } => {
  if (bed <= seaLevel) {
    const depth = seaLevel - bed;
    return { level: seaLevel, depth, shore: clamp01(1 - depth / 2.2) };
  }
  if (spillLevel > bed + 0.25) {
    const depth = spillLevel - bed;
    return { level: spillLevel, depth, shore: clamp01(1 - depth / 2.2) };
  }
  const seaShore = bed <= seaLevel + 2.5 ? clamp01(1 - (bed - seaLevel) / 2.5) : 0;
  if (river <= 0) return { level: bed, depth: 0, shore: seaShore };
  const level = Math.max(bed, spillLevel);
  const depth = Math.max(level - bed, Math.min(3.5, 0.25 + river * 0.8));
  return { level, depth, shore: Math.max(seaShore, clamp01(1 - river * 0.8)) };
};

const computeWaterCell = (
  bed: number,
  surfaceFlux: number,
  summary: PcgMacroSummary,
  wx: number,
  wz: number,
  seaLevel: number,
  riverFluxThreshold: number,
  sqrtThresh: number,
): WaterSurfaceSample => {
  const sum = sampleMacroSummaryBilinear(summary, wx, wz);
  const [gx, gz] = sampleSpillGradient(summary, wx, wz, summary.step * 0.5);
  const gLen = Math.hypot(gx, gz);
  const [dirX, dirZ] = gLen > 1e-6 ? [gx / gLen, gz / gLen] : [0, 0];
  const isOcean = bed <= seaLevel;
  const isLake = !isOcean && sum.spillLevel > bed + 0.25;
  const fluxVal = Math.max(sum.flux, surfaceFlux);
  const river = computeRiverAmount(
    isOcean,
    isLake,
    sum.divide,
    fluxVal,
    riverFluxThreshold,
    sqrtThresh,
  );
  const { level, depth, shore } = computeSurfaceState(bed, seaLevel, sum.spillLevel, river);
  const speed = isLake || gLen <= 1e-6 ? 0 : Math.min(8, Math.sqrt(fluxVal) * (0.2 + gLen));
  return {
    isOcean,
    isLake,
    river,
    shore,
    depth,
    level,
    speed,
    dirX,
    dirZ,
    exitOk: isOcean || isLake || gLen > 1e-6 ? 1 : 0,
  };
};

export const evaluateWaterTile = (
  erosion: PcgErosionTile,
  summary: PcgMacroSummary,
  cfg: PcgTileConfig,
  riverFluxThreshold?: number,
): PcgWaterTile => {
  const { layout } = erosion;
  const threshold = resolveRiverFluxThreshold(
    riverFluxThreshold,
    `water:${layout.tx},${layout.tz}`,
  );
  const { tileVerts, coreCount, originX, originZ, halo } = layout;
  const waterLevel = new Float32Array(coreCount);
  const waterDepth = new Float32Array(coreCount);
  const flowX = new Float32Array(coreCount);
  const flowZ = new Float32Array(coreCount);
  const flowMag = new Float32Array(coreCount);
  const riverMask = new Float32Array(coreCount);
  const lakeMask = new Uint8Array(coreCount);
  const shoreMask = new Float32Array(coreCount);
  const oceanMask = new Uint8Array(coreCount);
  const hasDownhillExit = new Uint8Array(coreCount);
  const sqrtThresh = Math.sqrt(Math.max(0.25, threshold));

  for (let cz = 0; cz < tileVerts; cz += 1) {
    const wz = (originZ + halo + cz) * cfg.cellSize;
    for (let cx = 0; cx < tileVerts; cx += 1) {
      const wx = (originX + halo + cx) * cfg.cellSize;
      const c = cz * tileVerts + cx;
      const cell = computeWaterCell(
        erosion.heights[c]!,
        erosion.surfaceFlux[c]!,
        summary,
        wx,
        wz,
        cfg.seaLevel,
        threshold,
        sqrtThresh,
      );
      oceanMask[c] = cell.isOcean ? 1 : 0;
      lakeMask[c] = cell.isLake ? 1 : 0;
      riverMask[c] = cell.river;
      shoreMask[c] = cell.shore;
      waterDepth[c] = quantize(cell.depth, PCG_QUANT.water);
      waterLevel[c] = quantize(cell.level, PCG_QUANT.water);
      flowX[c] = quantize(cell.dirX * cell.speed, PCG_QUANT.flow);
      flowZ[c] = quantize(cell.dirZ * cell.speed, PCG_QUANT.flow);
      flowMag[c] = quantize(cell.speed, PCG_QUANT.flow);
      hasDownhillExit[c] = cell.exitOk;
    }
  }
  const digest = hexDigest(
    fnv1a32(
      `${layout.tx},${layout.tz}|${fieldDigestHex(waterLevel)}|${fieldDigestHex(flowX)}|${fieldDigestHex(flowZ)}`,
    ),
  );
  return {
    layout,
    waterLevel,
    waterDepth,
    flowX,
    flowZ,
    flowMag,
    riverMask,
    lakeMask,
    shoreMask,
    oceanMask,
    hasDownhillExit,
    stats: {
      sampleCount: coreCount,
      stencilReads: 0,
      maxReadRadius: 0,
      scratchBytes: 0,
    },
    digest,
  };
};
