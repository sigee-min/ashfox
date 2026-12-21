import { fnv1a32, smoothstep } from '@ashfox/internal-contracts';
import {
  D8_DIST,
  D8_DX,
  D8_DZ,
  PCG_QUANT,
  type PcgBufferLayout,
  type PcgStageStats,
  type PcgTileConfig,
  createDoubleBuffer,
  fieldDigestHex,
  hexDigest,
  quantize,
} from './graph';
import { type PcgMacroSummary, type PcgMacroTile, sampleMacroSummaryBilinear } from './macro';

export interface PcgMassBalance {
  readonly waterInitial: number;
  readonly waterFinal: number;
  readonly boundaryWaterFlux: number;
  readonly waterError: number;
  readonly sedimentInitial: number;
  readonly sedimentFinal: number;
  readonly boundarySedimentFlux: number;
  readonly coastalRetreatTotal: number;
  readonly deltaDepositTotal: number;
  readonly sedimentError: number;
}

export interface PcgErosionTile {
  readonly layout: PcgBufferLayout;
  readonly heights: Float32Array;
  readonly normals: Float32Array;
  readonly sedimentDelta: Float32Array;
  readonly coastalRetreat: Float32Array;
  readonly deltaDeposit: Float32Array;
  readonly waterDepth: Float32Array;
  readonly surfaceFlux: Float32Array;
  readonly strataResistance: Float32Array;
  readonly tempBase: Float32Array;
  readonly moistBase: Float32Array;
  readonly massBalance: PcgMassBalance;
  readonly stats: PcgStageStats;
  readonly digest: string;
}

interface ErosionEdgeAcc {
  dWater: number;
  dSed: number;
  bWater: number;
  bSed: number;
  hSlopeX: number;
  hSlopeZ: number;
  outFlux: number;
  steepSeaDrop: number;
  maxAbsSlope: number;
}

const isCoreCoord = (px: number, pz: number, halo: number, tileVerts: number): boolean =>
  px >= halo && px < halo + tileVerts && pz >= halo && pz < halo + tileVerts;

const accumulateEdgePair = (
  macro: PcgMacroTile,
  summaryFlux: Float64Array,
  p: number,
  px: number,
  pz: number,
  cellSize: number,
  seaLevel: number,
  acc: ErosionEdgeAcc,
): void => {
  const { padSize, halo, tileVerts } = macro.layout;
  const h0 = macro.heights[p]!;
  const r0 = macro.strataResistance[p]!;
  const w0 = macro.rainBase[p]! + summaryFlux[p]!;
  for (let d = 0; d < 8; d += 1) {
    const nx = px + D8_DX[d]!;
    const nz = pz + D8_DZ[d]!;
    const n = nz * padSize + nx;
    const dist = D8_DIST[d]! * cellSize;
    const h1 = macro.heights[n]!;
    const r1 = macro.strataResistance[n]!;
    const w1 = macro.rainBase[n]! + summaryFlux[n]!;
    const slope = (h0 - h1) / dist;
    const absSlope = Math.abs(slope);
    if (absSlope > acc.maxAbsSlope) acc.maxAbsSlope = absSlope;
    const res = 0.5 * (r0 + r1);
    const qw = slope * 0.5 * (w0 + w1) * 0.08;
    const talus = 0.52 * (0.65 + 0.7 * res);
    const qt = absSlope > talus ? Math.sign(slope) * (absSlope - talus) * cellSize * 0.14 : 0;
    const qs = qw * 0.35 * (1 - 0.65 * res) + qt;
    acc.dWater -= qw;
    acc.dSed -= qs;
    if (qw > 0) acc.outFlux += qw;
    if (!isCoreCoord(nx, nz, halo, tileVerts)) {
      acc.bWater += qw;
      acc.bSed += qs;
    }
    if (h1 < seaLevel && h0 >= seaLevel - 1.5) {
      acc.steepSeaDrop = Math.max(acc.steepSeaDrop, h0 - h1);
    }
    if (D8_DX[d] === 1 && D8_DZ[d] === 0) acc.hSlopeX += (h1 - h0) / dist;
    if (D8_DX[d] === 0 && D8_DZ[d] === 1) acc.hSlopeZ += (h1 - h0) / dist;
    if (D8_DX[d] === -1 && D8_DZ[d] === 0) acc.hSlopeX += (h0 - h1) / dist;
    if (D8_DX[d] === 0 && D8_DZ[d] === -1) acc.hSlopeZ += (h0 - h1) / dist;
  }
};

const computeNormalFromSlopes = (hx: number, hz: number, out: Float32Array, base: number): void => {
  const len = Math.hypot(-hx, 1, -hz);
  out[base] = quantize(-hx / len, PCG_QUANT.normal);
  out[base + 1] = quantize(1 / len, PCG_QUANT.normal);
  out[base + 2] = quantize(-hz / len, PCG_QUANT.normal);
};

export const evaluateErosionTile = (
  macro: PcgMacroTile,
  summary: PcgMacroSummary,
  cfg: PcgTileConfig,
): PcgErosionTile => {
  const { layout } = macro;
  const { halo, tileVerts, padSize, padCount, coreCount, originX, originZ } = layout;
  if (halo < 1) {
    throw new Error(`PCG erosion requires halo >= 1 ring, received ${halo}`);
  }
  // Private double buffers hold padded upstream heights and summary flux without mutating upstream.
  const workBuf = createDoubleBuffer(padCount);
  const summaryFlux = workBuf.back;
  for (let pz = 0; pz < padSize; pz += 1) {
    const wz = (originZ + pz) * cfg.cellSize;
    const row = pz * padSize;
    for (let px = 0; px < padSize; px += 1) {
      const wx = (originX + px) * cfg.cellSize;
      const idx = row + px;
      workBuf.front[idx] = macro.heights[idx]!;
      summaryFlux[idx] = Math.min(
        8,
        Math.sqrt(sampleMacroSummaryBilinear(summary, wx, wz).flux) * 0.25,
      );
    }
  }
  const heights = new Float32Array(coreCount);
  const normals = new Float32Array(coreCount * 3);
  const sedimentDelta = new Float32Array(coreCount);
  const coastalRetreat = new Float32Array(coreCount);
  const deltaDeposit = new Float32Array(coreCount);
  const waterDepth = new Float32Array(coreCount);
  const surfaceFlux = new Float32Array(coreCount);
  const strataResistance = new Float32Array(coreCount);
  const tempBase = new Float32Array(coreCount);
  const moistBase = new Float32Array(coreCount);
  const acc: ErosionEdgeAcc = {
    dWater: 0,
    dSed: 0,
    bWater: 0,
    bSed: 0,
    hSlopeX: 0,
    hSlopeZ: 0,
    outFlux: 0,
    steepSeaDrop: 0,
    maxAbsSlope: 0,
  };
  let waterInitial = 0;
  let waterFinal = 0;
  let boundaryWaterFlux = 0;
  let sedimentInitial = 0;
  let sedimentFinal = 0;
  let boundarySedimentFlux = 0;
  let coastalRetreatTotal = 0;
  let deltaDepositTotal = 0;
  let stencilReads = 0;

  for (let cz = 0; cz < tileVerts; cz += 1) {
    const pz = cz + halo;
    for (let cx = 0; cx < tileVerts; cx += 1) {
      const px = cx + halo;
      const p = pz * padSize + px;
      const c = cz * tileVerts + cx;
      acc.dWater = 0;
      acc.dSed = 0;
      acc.bWater = 0;
      acc.bSed = 0;
      acc.hSlopeX = 0;
      acc.hSlopeZ = 0;
      acc.outFlux = 0;
      acc.steepSeaDrop = 0;
      acc.maxAbsSlope = 0;
      accumulateEdgePair(macro, summaryFlux, p, px, pz, cfg.cellSize, cfg.seaLevel, acc);
      stencilReads += 8;
      const h0 = workBuf.front[p]!;
      const res0 = macro.strataResistance[p]!;
      const wInit = macro.rainBase[p]! + summaryFlux[p]!;
      const wFinal = wInit + acc.dWater;
      const seaProximity = smoothstep(5.5, 0, Math.abs(h0 - cfg.seaLevel));
      const retreat =
        acc.steepSeaDrop >= 2.0
          ? seaProximity * (1 - 0.6 * res0) * Math.min(2.2, acc.steepSeaDrop * 0.22)
          : 0;
      const lowSlope = smoothstep(0.32, 0.02, acc.maxAbsSlope);
      const fluxBoost = smoothstep(0.35, 1.8, summaryFlux[p]!);
      const deposit = seaProximity * lowSlope * fluxBoost * 0.65;
      const netSed = acc.dSed + deposit - retreat;
      const hOut = quantize(h0 + netSed, PCG_QUANT.height);
      heights[c] = hOut;
      sedimentDelta[c] = netSed;
      coastalRetreat[c] = retreat;
      deltaDeposit[c] = deposit;
      waterDepth[c] = Math.max(0, wFinal);
      surfaceFlux[c] = quantize(acc.outFlux + summaryFlux[p]!, PCG_QUANT.flow);
      strataResistance[c] = res0;
      tempBase[c] = macro.tempBase[p]!;
      moistBase[c] = macro.moistBase[p]!;
      computeNormalFromSlopes(acc.hSlopeX * 0.5, acc.hSlopeZ * 0.5, normals, c * 3);
      waterInitial += wInit;
      waterFinal += wFinal;
      boundaryWaterFlux += acc.bWater;
      sedimentInitial += h0;
      sedimentFinal += h0 + netSed;
      boundarySedimentFlux += acc.bSed;
      coastalRetreatTotal += retreat;
      deltaDepositTotal += deposit;
    }
  }
  workBuf.swap();
  const waterError = Math.abs(waterFinal - waterInitial + boundaryWaterFlux);
  const sedimentError = Math.abs(
    sedimentFinal -
      sedimentInitial +
      boundarySedimentFlux -
      deltaDepositTotal +
      coastalRetreatTotal,
  );
  const digest = hexDigest(
    fnv1a32(
      `${layout.tx},${layout.tz}|${fieldDigestHex(heights)}|${fieldDigestHex(normals)}|${fieldDigestHex(surfaceFlux)}`,
    ),
  );
  return {
    layout,
    heights,
    normals,
    sedimentDelta,
    coastalRetreat,
    deltaDeposit,
    waterDepth,
    surfaceFlux,
    strataResistance,
    tempBase,
    moistBase,
    massBalance: {
      waterInitial,
      waterFinal,
      boundaryWaterFlux,
      waterError,
      sedimentInitial,
      sedimentFinal,
      boundarySedimentFlux,
      coastalRetreatTotal,
      deltaDepositTotal,
      sedimentError,
    },
    stats: {
      sampleCount: coreCount,
      stencilReads,
      maxReadRadius: 1,
      scratchBytes: workBuf.byteLength,
    },
    digest,
  };
};
