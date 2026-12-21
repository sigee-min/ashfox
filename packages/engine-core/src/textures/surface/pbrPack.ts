import { clamp01 } from '@ashfox/internal-contracts';
import {
  MAX_PBR_MAP_BYTES,
  MAX_PBR_MAP_PX,
  isSurfaceTilePx,
  type SurfaceTilePx,
} from '../../../../library/sdk/spec/surface';
import { DEFAULT_ASHFOX_SETTINGS, type AshfoxBlockSettings } from '../../settings';
import { linearChannelToSrgb } from '../colorSpace';
import type { ProceduralSurface, ProceduralTileSize } from '../procedural/contract';
import { bakeProceduralSurface } from '../procedural/noise';
import { decodePbrPngMap, PbrPngDecodeError, type DecodedPbrPng } from '../textureRecipe/png';
import { bakeLeafCluster } from './leafCluster';
import { type Texture, surfaceSampler } from './surfaceField';

export interface PbrMapBytesInput {
  readonly albedo: Uint8Array;
  readonly normal: Uint8Array;
  readonly height: Uint8Array;
  readonly orm: Uint8Array;
}

export interface ResolvedPbrMapSet {
  readonly paths: {
    readonly albedo: string;
    readonly normal: string;
    readonly height: string;
    readonly orm: string;
  };
  readonly bytes: PbrMapBytesInput;
  readonly digests: {
    readonly albedo: string;
    readonly normal: string;
    readonly height: string;
    readonly orm: string;
  };
}

type PbrPackErrorCode =
  'pbr.resolution' | 'pbr.decode' | 'pbr.dimension_mismatch' | 'pbr.channel_semantics';

export class PbrPackValidationError extends Error {
  readonly code: PbrPackErrorCode;

  constructor(code: PbrPackErrorCode, message: string) {
    super(message);
    this.name = 'PbrPackValidationError';
    this.code = code;
  }
}

export const assertSurfaceTilePx = (size: unknown, label = 'tilePx'): SurfaceTilePx => {
  if (!isSurfaceTilePx(size)) {
    throw new PbrPackValidationError(
      'pbr.resolution',
      `${label} must be one of 16 | 32 | 64 | 128 | 256 | 512, received ${String(size)}.`,
    );
  }
  return size;
};

const wrapIdx = (v: number, n: number): number => ((v % n) + n) % n;

const CAVITY_REF_SIZE = 128;
const CAVITY_AO_FLOOR = 0.35;
const horizonSin = (dz: number, distSq: number): number =>
  dz <= 0 ? 0 : dz / Math.sqrt(dz * dz + distSq);

const cavityRadii = (size: number): number[] => {
  const radii: number[] = [];
  for (const ref of [1, 3, 6, 12]) {
    const r = Math.max(1, Math.round((ref * size) / CAVITY_REF_SIZE));
    if (radii[radii.length - 1] !== r) radii.push(r);
  }
  return radii;
};

const buildWrapTables = (
  radii: readonly number[],
  size: number,
): { readonly plus: Int32Array; readonly minus: Int32Array } => {
  const count = radii.length;
  const plus = new Int32Array(count * size);
  const minus = new Int32Array(count * size);
  for (let b = 0; b < count; b += 1) {
    const rw = radii[b]! % size;
    const base = b * size;
    for (let i = 0; i < size; i += 1) {
      const ip = i + rw;
      const im = i - rw;
      plus[base + i] = ip >= size ? ip - size : ip;
      minus[base + i] = im < 0 ? im + size : im;
    }
  }
  return { plus, minus };
};

const SRGB_LUT_SIZE = 16384;
const LINEAR_TO_SRGB_LUT = (() => {
  const lut = new Int16Array(SRGB_LUT_SIZE);
  const exact = (c: number): number => Math.round(linearChannelToSrgb(c) * 255);
  for (let i = 0; i < SRGB_LUT_SIZE; i += 1) {
    const lo = exact(i / SRGB_LUT_SIZE);
    const hi = exact((i + 1) / SRGB_LUT_SIZE);
    lut[i] = lo === hi ? lo : -1;
  }
  return lut;
})();

const linearToSrgbByteExact = (c: number): number => {
  if (!(c > 0)) return 0;
  if (c >= 1) return 255;
  const cached = LINEAR_TO_SRGB_LUT[(c * SRGB_LUT_SIZE) | 0]!;
  return cached >= 0 ? cached : Math.round(linearChannelToSrgb(c) * 255);
};

interface CavityBands {
  readonly count: number;
  readonly rRadii: readonly number[];
  readonly dRadii: readonly number[];
  readonly maxR: number;
  readonly rPlus: Int32Array;
  readonly rMinus: Int32Array;
  readonly dPlus: Int32Array;
  readonly dMinus: Int32Array;
  readonly axialSqs: Float64Array;
  readonly diagSqs: Float64Array;
  readonly invAxials: Float64Array;
  readonly invDiags: Float64Array;
}

const cavityBandsCache = new Map<number, CavityBands>();

const getCavityBands = (size: number): CavityBands => {
  const hit = cavityBandsCache.get(size);
  if (hit) return hit;
  const radii = cavityRadii(size);
  const count = radii.length;
  const dRadii: number[] = [];
  const axialSqs = new Float64Array(count);
  const diagSqs = new Float64Array(count);
  const invAxials = new Float64Array(count);
  const invDiags = new Float64Array(count);
  const invSize = 1 / size;
  let maxR = 0;
  for (let b = 0; b < count; b += 1) {
    const r = radii[b]!;
    const d = Math.max(1, Math.round(r * Math.SQRT1_2));
    dRadii.push(d);
    if (r > maxR) maxR = r;
    if (d > maxR) maxR = d;
    const axial = r * invSize;
    const diag = d * Math.SQRT2 * invSize;
    axialSqs[b] = axial * axial;
    diagSqs[b] = diag * diag;
    invAxials[b] = 1 / axial;
    invDiags[b] = 1 / diag;
  }
  const rTab = buildWrapTables(radii, size);
  const dTab = buildWrapTables(dRadii, size);
  const built: CavityBands = {
    count,
    rRadii: radii,
    dRadii,
    maxR,
    rPlus: rTab.plus,
    rMinus: rTab.minus,
    dPlus: dTab.plus,
    dMinus: dTab.minus,
    axialSqs,
    diagSqs,
    invAxials,
    invDiags,
  };
  if (cavityBandsCache.size < 8) cavityBandsCache.set(size, built);
  return built;
};

const fillCavityRangeGeneral = (
  height01: Float32Array,
  ao: Float32Array,
  size: number,
  rowC: number,
  xStart: number,
  xEnd: number,
  bands: CavityBands,
  rowPRs: Int32Array,
  rowMRs: Int32Array,
  rowPDs: Int32Array,
  rowMDs: Int32Array,
  reliefDepthM: number,
  halfRelief: number,
  aoStrength: number,
): void => {
  const { count, rPlus, rMinus, dPlus, dMinus, axialSqs, diagSqs, invAxials, invDiags } = bands;
  for (let x = xStart; x < xEnd; x += 1) {
    const cScaled = height01[rowC + x]! * reliefDepthM;
    let sE = 0,
      dzE = 0,
      sqE = 0;
    let sN = 0,
      dzN = 0,
      sqN = 0;
    let sNE = 0,
      dzNE = 0,
      sqNE = 0;
    let sNW = 0,
      dzNW = 0,
      sqNW = 0;
    for (let b = 0; b < count; b += 1) {
      const off = b * size + x;
      const xPR = rPlus[off]!;
      const xMR = rMinus[off]!;
      const xPD = dPlus[off]!;
      const xMD = dMinus[off]!;
      const yPR = rowPRs[b]!;
      const yMR = rowMRs[b]!;
      const yPD = rowPDs[b]!;
      const yMD = rowMDs[b]!;
      const invAxial = invAxials[b]!;
      const invDiag = invDiags[b]!;
      const aSq = axialSqs[b]!;
      const dSq = diagSqs[b]!;
      let dz = (height01[rowC + xPR]! + height01[rowC + xMR]!) * halfRelief - cScaled;
      if (dz * invAxial > sE) {
        sE = dz * invAxial;
        dzE = dz;
        sqE = aSq;
      }
      dz = (height01[yPR + x]! + height01[yMR + x]!) * halfRelief - cScaled;
      if (dz * invAxial > sN) {
        sN = dz * invAxial;
        dzN = dz;
        sqN = aSq;
      }
      dz = (height01[yPD + xPD]! + height01[yMD + xMD]!) * halfRelief - cScaled;
      if (dz * invDiag > sNE) {
        sNE = dz * invDiag;
        dzNE = dz;
        sqNE = dSq;
      }
      dz = (height01[yPD + xMD]! + height01[yMD + xPD]!) * halfRelief - cScaled;
      if (dz * invDiag > sNW) {
        sNW = dz * invDiag;
        dzNW = dz;
        sqNW = dSq;
      }
    }
    const occ =
      (horizonSin(dzE, sqE) +
        horizonSin(dzN, sqN) +
        horizonSin(dzNE, sqNE) +
        horizonSin(dzNW, sqNW)) *
      0.25;
    ao[rowC + x] = Math.max(CAVITY_AO_FLOOR, clamp01(1 - occ * aoStrength));
  }
};

const maxHorizonSin4 = (
  d0: number,
  i0: number,
  sq0: number,
  d1: number,
  i1: number,
  sq1: number,
  d2: number,
  i2: number,
  sq2: number,
  d3: number,
  i3: number,
  sq3: number,
): number => {
  let s = 0;
  let dz = 0;
  let sq = 0;
  const t0 = d0 * i0;
  if (t0 > s) {
    s = t0;
    dz = d0;
    sq = sq0;
  }
  const t1 = d1 * i1;
  if (t1 > s) {
    s = t1;
    dz = d1;
    sq = sq1;
  }
  const t2 = d2 * i2;
  if (t2 > s) {
    s = t2;
    dz = d2;
    sq = sq2;
  }
  const t3 = d3 * i3;
  if (t3 > s) {
    dz = d3;
    sq = sq3;
  }
  return dz <= 0 ? 0 : dz / Math.sqrt(dz * dz + sq);
};

const fillCavityInterior4 = (
  height01: Float32Array,
  ao: Float32Array,
  rowC: number,
  xStart: number,
  xEnd: number,
  bands: CavityBands,
  rowPRs: Int32Array,
  rowMRs: Int32Array,
  rowPDs: Int32Array,
  rowMDs: Int32Array,
  reliefDepthM: number,
  halfRelief: number,
  aoStrength: number,
): void => {
  const { rRadii, dRadii, axialSqs, diagSqs, invAxials, invDiags } = bands;
  const r0 = rRadii[0]!,
    r1 = rRadii[1]!,
    r2 = rRadii[2]!,
    r3 = rRadii[3]!;
  const d0 = dRadii[0]!,
    d1 = dRadii[1]!,
    d2 = dRadii[2]!,
    d3 = dRadii[3]!;
  const yPR0 = rowPRs[0]!,
    yPR1 = rowPRs[1]!,
    yPR2 = rowPRs[2]!,
    yPR3 = rowPRs[3]!;
  const yMR0 = rowMRs[0]!,
    yMR1 = rowMRs[1]!,
    yMR2 = rowMRs[2]!,
    yMR3 = rowMRs[3]!;
  const yPD0 = rowPDs[0]!,
    yPD1 = rowPDs[1]!,
    yPD2 = rowPDs[2]!,
    yPD3 = rowPDs[3]!;
  const yMD0 = rowMDs[0]!,
    yMD1 = rowMDs[1]!,
    yMD2 = rowMDs[2]!,
    yMD3 = rowMDs[3]!;
  const invA0 = invAxials[0]!,
    invA1 = invAxials[1]!,
    invA2 = invAxials[2]!,
    invA3 = invAxials[3]!;
  const invD0 = invDiags[0]!,
    invD1 = invDiags[1]!,
    invD2 = invDiags[2]!,
    invD3 = invDiags[3]!;
  const aSq0 = axialSqs[0]!,
    aSq1 = axialSqs[1]!,
    aSq2 = axialSqs[2]!,
    aSq3 = axialSqs[3]!;
  const dSq0 = diagSqs[0]!,
    dSq1 = diagSqs[1]!,
    dSq2 = diagSqs[2]!,
    dSq3 = diagSqs[3]!;
  for (let x = xStart; x < xEnd; x += 1) {
    const i = rowC + x;
    const cScaled = height01[i]! * reliefDepthM;
    const occE = maxHorizonSin4(
      (height01[i + r0]! + height01[i - r0]!) * halfRelief - cScaled,
      invA0,
      aSq0,
      (height01[i + r1]! + height01[i - r1]!) * halfRelief - cScaled,
      invA1,
      aSq1,
      (height01[i + r2]! + height01[i - r2]!) * halfRelief - cScaled,
      invA2,
      aSq2,
      (height01[i + r3]! + height01[i - r3]!) * halfRelief - cScaled,
      invA3,
      aSq3,
    );
    const occN = maxHorizonSin4(
      (height01[yPR0 + x]! + height01[yMR0 + x]!) * halfRelief - cScaled,
      invA0,
      aSq0,
      (height01[yPR1 + x]! + height01[yMR1 + x]!) * halfRelief - cScaled,
      invA1,
      aSq1,
      (height01[yPR2 + x]! + height01[yMR2 + x]!) * halfRelief - cScaled,
      invA2,
      aSq2,
      (height01[yPR3 + x]! + height01[yMR3 + x]!) * halfRelief - cScaled,
      invA3,
      aSq3,
    );
    const occNE = maxHorizonSin4(
      (height01[yPD0 + x + d0]! + height01[yMD0 + x - d0]!) * halfRelief - cScaled,
      invD0,
      dSq0,
      (height01[yPD1 + x + d1]! + height01[yMD1 + x - d1]!) * halfRelief - cScaled,
      invD1,
      dSq1,
      (height01[yPD2 + x + d2]! + height01[yMD2 + x - d2]!) * halfRelief - cScaled,
      invD2,
      dSq2,
      (height01[yPD3 + x + d3]! + height01[yMD3 + x - d3]!) * halfRelief - cScaled,
      invD3,
      dSq3,
    );
    const occNW = maxHorizonSin4(
      (height01[yPD0 + x - d0]! + height01[yMD0 + x + d0]!) * halfRelief - cScaled,
      invD0,
      dSq0,
      (height01[yPD1 + x - d1]! + height01[yMD1 + x + d1]!) * halfRelief - cScaled,
      invD1,
      dSq1,
      (height01[yPD2 + x - d2]! + height01[yMD2 + x + d2]!) * halfRelief - cScaled,
      invD2,
      dSq2,
      (height01[yPD3 + x - d3]! + height01[yMD3 + x + d3]!) * halfRelief - cScaled,
      invD3,
      dSq3,
    );
    ao[i] = Math.max(
      CAVITY_AO_FLOOR,
      clamp01(1 - (occE + occN + occNE + occNW) * 0.25 * aoStrength),
    );
  }
};

const fillCavityRange4 = (
  height01: Float32Array,
  ao: Float32Array,
  size: number,
  rowC: number,
  xStart: number,
  xEnd: number,
  bands: CavityBands,
  rowPRs: Int32Array,
  rowMRs: Int32Array,
  rowPDs: Int32Array,
  rowMDs: Int32Array,
  reliefDepthM: number,
  halfRelief: number,
  aoStrength: number,
): void => {
  const { rPlus, rMinus, dPlus, dMinus, axialSqs, diagSqs, invAxials, invDiags } = bands;
  const s1 = size;
  const s2 = size * 2;
  const s3 = size * 3;
  const yPR0 = rowPRs[0]!,
    yPR1 = rowPRs[1]!,
    yPR2 = rowPRs[2]!,
    yPR3 = rowPRs[3]!;
  const yMR0 = rowMRs[0]!,
    yMR1 = rowMRs[1]!,
    yMR2 = rowMRs[2]!,
    yMR3 = rowMRs[3]!;
  const yPD0 = rowPDs[0]!,
    yPD1 = rowPDs[1]!,
    yPD2 = rowPDs[2]!,
    yPD3 = rowPDs[3]!;
  const yMD0 = rowMDs[0]!,
    yMD1 = rowMDs[1]!,
    yMD2 = rowMDs[2]!,
    yMD3 = rowMDs[3]!;
  const invA0 = invAxials[0]!,
    invA1 = invAxials[1]!,
    invA2 = invAxials[2]!,
    invA3 = invAxials[3]!;
  const invD0 = invDiags[0]!,
    invD1 = invDiags[1]!,
    invD2 = invDiags[2]!,
    invD3 = invDiags[3]!;
  const aSq0 = axialSqs[0]!,
    aSq1 = axialSqs[1]!,
    aSq2 = axialSqs[2]!,
    aSq3 = axialSqs[3]!;
  const dSq0 = diagSqs[0]!,
    dSq1 = diagSqs[1]!,
    dSq2 = diagSqs[2]!,
    dSq3 = diagSqs[3]!;
  for (let x = xStart; x < xEnd; x += 1) {
    const i = rowC + x;
    const cScaled = height01[i]! * reliefDepthM;
    const xD0P = dPlus[x]!,
      xD0M = dMinus[x]!;
    const xD1P = dPlus[s1 + x]!,
      xD1M = dMinus[s1 + x]!;
    const xD2P = dPlus[s2 + x]!,
      xD2M = dMinus[s2 + x]!;
    const xD3P = dPlus[s3 + x]!,
      xD3M = dMinus[s3 + x]!;
    const occE = maxHorizonSin4(
      (height01[rowC + rPlus[x]!]! + height01[rowC + rMinus[x]!]!) * halfRelief - cScaled,
      invA0,
      aSq0,
      (height01[rowC + rPlus[s1 + x]!]! + height01[rowC + rMinus[s1 + x]!]!) * halfRelief - cScaled,
      invA1,
      aSq1,
      (height01[rowC + rPlus[s2 + x]!]! + height01[rowC + rMinus[s2 + x]!]!) * halfRelief - cScaled,
      invA2,
      aSq2,
      (height01[rowC + rPlus[s3 + x]!]! + height01[rowC + rMinus[s3 + x]!]!) * halfRelief - cScaled,
      invA3,
      aSq3,
    );
    const occN = maxHorizonSin4(
      (height01[yPR0 + x]! + height01[yMR0 + x]!) * halfRelief - cScaled,
      invA0,
      aSq0,
      (height01[yPR1 + x]! + height01[yMR1 + x]!) * halfRelief - cScaled,
      invA1,
      aSq1,
      (height01[yPR2 + x]! + height01[yMR2 + x]!) * halfRelief - cScaled,
      invA2,
      aSq2,
      (height01[yPR3 + x]! + height01[yMR3 + x]!) * halfRelief - cScaled,
      invA3,
      aSq3,
    );
    const occNE = maxHorizonSin4(
      (height01[yPD0 + xD0P]! + height01[yMD0 + xD0M]!) * halfRelief - cScaled,
      invD0,
      dSq0,
      (height01[yPD1 + xD1P]! + height01[yMD1 + xD1M]!) * halfRelief - cScaled,
      invD1,
      dSq1,
      (height01[yPD2 + xD2P]! + height01[yMD2 + xD2M]!) * halfRelief - cScaled,
      invD2,
      dSq2,
      (height01[yPD3 + xD3P]! + height01[yMD3 + xD3M]!) * halfRelief - cScaled,
      invD3,
      dSq3,
    );
    const occNW = maxHorizonSin4(
      (height01[yPD0 + xD0M]! + height01[yMD0 + xD0P]!) * halfRelief - cScaled,
      invD0,
      dSq0,
      (height01[yPD1 + xD1M]! + height01[yMD1 + xD1P]!) * halfRelief - cScaled,
      invD1,
      dSq1,
      (height01[yPD2 + xD2M]! + height01[yMD2 + xD2P]!) * halfRelief - cScaled,
      invD2,
      dSq2,
      (height01[yPD3 + xD3M]! + height01[yMD3 + xD3P]!) * halfRelief - cScaled,
      invD3,
      dSq3,
    );
    ao[i] = Math.max(
      CAVITY_AO_FLOOR,
      clamp01(1 - (occE + occN + occNE + occNW) * 0.25 * aoStrength),
    );
  }
};

const fillCavityRow = (
  height01: Float32Array,
  ao: Float32Array,
  size: number,
  y: number,
  bands: CavityBands,
  rowPRs: Int32Array,
  rowMRs: Int32Array,
  rowPDs: Int32Array,
  rowMDs: Int32Array,
  reliefDepthM: number,
  halfRelief: number,
  aoStrength: number,
): void => {
  const { count, rPlus, rMinus, maxR } = bands;
  const rowC = y * size;
  for (let b = 0; b < count; b += 1) {
    const off = b * size + y;
    rowPRs[b] = rPlus[off]! * size;
    rowMRs[b] = rMinus[off]! * size;
    rowPDs[b] = bands.dPlus[off]! * size;
    rowMDs[b] = bands.dMinus[off]! * size;
  }
  if (count !== 4 || maxR * 2 >= size) {
    fillCavityRangeGeneral(
      height01,
      ao,
      size,
      rowC,
      0,
      size,
      bands,
      rowPRs,
      rowMRs,
      rowPDs,
      rowMDs,
      reliefDepthM,
      halfRelief,
      aoStrength,
    );
    return;
  }
  const midEnd = size - maxR;
  fillCavityRange4(
    height01,
    ao,
    size,
    rowC,
    0,
    maxR,
    bands,
    rowPRs,
    rowMRs,
    rowPDs,
    rowMDs,
    reliefDepthM,
    halfRelief,
    aoStrength,
  );
  fillCavityInterior4(
    height01,
    ao,
    rowC,
    maxR,
    midEnd,
    bands,
    rowPRs,
    rowMRs,
    rowPDs,
    rowMDs,
    reliefDepthM,
    halfRelief,
    aoStrength,
  );
  fillCavityRange4(
    height01,
    ao,
    size,
    rowC,
    midEnd,
    size,
    bands,
    rowPRs,
    rowMRs,
    rowPDs,
    rowMDs,
    reliefDepthM,
    halfRelief,
    aoStrength,
  );
};

const bakePeriodicCavityAo = (
  height01: Float32Array,
  size: number,
  reliefDepthM: number,
  aoStrength = 1,
): Float32Array => {
  const ao = new Float32Array(size * size);
  if (size < 4 || !Number.isFinite(reliefDepthM) || reliefDepthM <= 0 || aoStrength <= 0) {
    ao.fill(1);
    return ao;
  }
  const bands = getCavityBands(size);
  const halfRelief = reliefDepthM * 0.5;
  const rowPRs = new Int32Array(bands.count);
  const rowMRs = new Int32Array(bands.count);
  const rowPDs = new Int32Array(bands.count);
  const rowMDs = new Int32Array(bands.count);
  for (let y = 0; y < size; y += 1) {
    fillCavityRow(
      height01,
      ao,
      size,
      y,
      bands,
      rowPRs,
      rowMRs,
      rowPDs,
      rowMDs,
      reliefDepthM,
      halfRelief,
      aoStrength,
    );
  }
  return ao;
};

const basinValue = (
  hC: number,
  hL: number,
  hR: number,
  hU: number,
  hD: number,
  aoV: number,
  reliefDepthM: number,
  depthNorm: number,
): number => {
  const mean = (hL + hR + hU + hD) * 0.25;
  const concavity = Math.max(0, (mean - hC) * reliefDepthM);
  const hBasin = clamp01(concavity / depthNorm);
  const aoCavity = clamp01((1 - aoV) / 0.42);
  const t = clamp01((hBasin * 0.65 + aoCavity * 0.35 - 0.14) / 0.66);
  return t * t * (3 - 2 * t);
};

const bakeConcavityBasin = (
  height01: Float32Array,
  ao: Float32Array,
  size: number,
  reliefDepthM: number,
): Float32Array => {
  const out = new Float32Array(size * size);
  if (reliefDepthM <= 0 || size < 4) return out;
  const rw = Math.max(1, Math.round(size / 42)) % size;
  const midEnd = size - rw;
  const depthNorm = Math.max(0.002, Math.min(0.05, reliefDepthM)) * 0.52;
  for (let y = 0; y < size; y += 1) {
    const rowC = y * size;
    const rowU = (y < rw ? y + size - rw : y - rw) * size;
    const rowD = (y + rw >= size ? y + rw - size : y + rw) * size;
    for (let x = 0; x < rw; x += 1) {
      const i = rowC + x;
      out[i] = basinValue(
        height01[i]!,
        height01[i - rw + size]!,
        height01[i + rw]!,
        height01[rowU + x]!,
        height01[rowD + x]!,
        ao[i]!,
        reliefDepthM,
        depthNorm,
      );
    }
    for (let x = rw; x < midEnd; x += 1) {
      const i = rowC + x;
      out[i] = basinValue(
        height01[i]!,
        height01[i - rw]!,
        height01[i + rw]!,
        height01[rowU + x]!,
        height01[rowD + x]!,
        ao[i]!,
        reliefDepthM,
        depthNorm,
      );
    }
    for (let x = midEnd; x < size; x += 1) {
      const i = rowC + x;
      out[i] = basinValue(
        height01[i]!,
        height01[i - rw]!,
        height01[i + rw - size]!,
        height01[rowU + x]!,
        height01[rowD + x]!,
        ao[i]!,
        reliefDepthM,
        depthNorm,
      );
    }
  }
  return out;
};

const decodeOne = (label: string, bytes: Uint8Array): DecodedPbrPng => {
  try {
    return decodePbrPngMap(bytes, {
      maxBytes: MAX_PBR_MAP_BYTES,
      maxWidth: MAX_PBR_MAP_PX,
      maxHeight: MAX_PBR_MAP_PX,
      maxPixels: MAX_PBR_MAP_PX * MAX_PBR_MAP_PX,
    });
  } catch (error) {
    if (error instanceof PbrPngDecodeError) {
      throw new PbrPackValidationError('pbr.decode', `${label}: ${error.message}`);
    }
    throw error;
  }
};

const validateNormalMapSemantics = (normal: DecodedPbrPng): void => {
  if (normal.channels < 3) {
    throw new PbrPackValidationError(
      'pbr.channel_semantics',
      `normal map must be RGB or RGBA tangent-space (+Y), received ${normal.channels} channel(s).`,
    );
  }
  if (normal.hasSrgbTag) {
    throw new PbrPackValidationError(
      'pbr.channel_semantics',
      'normal map must be linear data without sRGB/gamma tagging.',
    );
  }
  const count = normal.width * normal.height;
  let nzSum = 0;
  let badVectors = 0;
  for (let i = 0; i < count; i += 1) {
    const o = i * 4;
    const nx = (normal.rgba[o]! / 255) * 2 - 1;
    const ny = (normal.rgba[o + 1]! / 255) * 2 - 1;
    const nz = (normal.rgba[o + 2]! / 255) * 2 - 1;
    const len = Math.hypot(nx, ny, nz);
    if (len < 0.25 || len > 1.75) badVectors += 1;
    nzSum += nz;
  }
  if (badVectors > count * 0.05) {
    throw new PbrPackValidationError(
      'pbr.channel_semantics',
      `normal map contains ${badVectors}/${count} non-unit tangent-space vectors.`,
    );
  }
  if (nzSum / count <= 0.1) {
    throw new PbrPackValidationError(
      'pbr.channel_semantics',
      'normal map mean Z component must face outward (+Z tangent-space hemisphere).',
    );
  }
};

const resampleRgba = (src: DecodedPbrPng, targetPx: SurfaceTilePx): Uint8Array => {
  // decodeOne returns a freshly allocated buffer owned exclusively by resolvePbrMapPack.
  if (src.width === targetPx && src.height === targetPx) return src.rgba;
  const out = new Uint8Array(targetPx * targetPx * 4);
  const { rgba, width: srcW, height: srcH } = src;
  const ix0 = new Int32Array(targetPx);
  const ix1 = new Int32Array(targetPx);
  const fxTab = new Float64Array(targetPx);
  for (let x = 0; x < targetPx; x += 1) {
    const gx = ((x + 0.5) / targetPx) * srcW - 0.5;
    const x0 = Math.floor(gx);
    ix0[x] = wrapIdx(x0, srcW) * 4;
    ix1[x] = wrapIdx(x0 + 1, srcW) * 4;
    fxTab[x] = gx - x0;
  }
  for (let y = 0; y < targetPx; y += 1) {
    const gy = ((y + 0.5) / targetPx) * srcH - 0.5;
    const y0 = Math.floor(gy);
    const fy = gy - y0;
    const invFy = 1 - fy;
    const r0 = wrapIdx(y0, srcH) * srcW * 4;
    const r1 = wrapIdx(y0 + 1, srcH) * srcW * 4;
    let dst = y * targetPx * 4;
    for (let x = 0; x < targetPx; x += 1, dst += 4) {
      const fx = fxTab[x]!;
      const x0 = ix0[x]!;
      const x1 = ix1[x]!;
      const p00 = r0 + x0;
      const p01 = r0 + x1;
      const p10 = r1 + x0;
      const p11 = r1 + x1;
      for (let c = 0; c < 4; c += 1) {
        const a = rgba[p00 + c]!;
        const b = rgba[p01 + c]!;
        const d0 = rgba[p10 + c]!;
        const d1 = rgba[p11 + c]!;
        out[dst + c] = Math.round((a + (b - a) * fx) * invFy + (d0 + (d1 - d0) * fx) * fy);
      }
    }
  }
  return out;
};

/** Validates, decodes, and packs an authored 4-map PNG PBR set into a canonical `ProceduralSurface`. */
export const resolvePbrMapPack = (
  maps: PbrMapBytesInput,
  tilePx: SurfaceTilePx,
  reliefDepthM: number,
  heightScale = 1,
): ProceduralSurface => {
  const size = assertSurfaceTilePx(tilePx);
  const albedo = decodeOne('albedo', maps.albedo);
  const normal = decodeOne('normal', maps.normal);
  const height = decodeOne('height', maps.height);
  const orm = decodeOne('orm', maps.orm);

  const dims = [
    ['albedo', albedo],
    ['normal', normal],
    ['height', height],
    ['orm', orm],
  ] as const;
  const refW = albedo.width;
  const refH = albedo.height;
  for (const [label, img] of dims) {
    if (img.width !== refW || img.height !== refH) {
      throw new PbrPackValidationError(
        'pbr.dimension_mismatch',
        `${label} dimensions ${img.width}x${img.height} do not match albedo ${refW}x${refH}.`,
      );
    }
  }
  if (albedo.channels < 3) {
    throw new PbrPackValidationError(
      'pbr.channel_semantics',
      `albedo map must be sRGB RGB/RGBA, received ${albedo.channels} channel(s).`,
    );
  }
  if (height.hasSrgbTag) {
    throw new PbrPackValidationError(
      'pbr.channel_semantics',
      'height map must be linear data without sRGB/gamma tagging.',
    );
  }
  if (orm.channels < 3) {
    throw new PbrPackValidationError(
      'pbr.channel_semantics',
      `orm map must be linear RGB/RGBA (R=AO, G=Roughness, B=Metallic), received ${orm.channels} channel(s).`,
    );
  }
  if (orm.hasSrgbTag) {
    throw new PbrPackValidationError(
      'pbr.channel_semantics',
      'orm map must be linear data without sRGB/gamma tagging.',
    );
  }
  validateNormalMapSemantics(normal);

  const baseRgba = resampleRgba(albedo, size);
  const normRgba = resampleRgba(normal, size);
  const heightRgba = resampleRgba(height, size);
  const ormRgba = resampleRgba(orm, size);

  const count = size * size;
  const height01 = new Float32Array(count);
  const heightM = new Float32Array(count);
  const ao = new Float32Array(count);
  const roughness = new Float32Array(count);
  const metallicMap = new Uint8Array(count);
  const normals = new Float32Array(count * 3);
  let metalSum = 0;

  const effectiveRelief = reliefDepthM * heightScale;
  for (let i = 0; i < count; i += 1) {
    const o = i * 4;
    const h = heightRgba[o]! / 255;
    height01[i] = h;
    heightM[i] = h * effectiveRelief;
    ao[i] = ormRgba[o]! / 255;
    roughness[i] = ormRgba[o + 1]! / 255;
    const mb = ormRgba[o + 2]!;
    metallicMap[i] = mb;
    metalSum += mb / 255;
    const nx = (normRgba[o]! / 255) * 2 - 1;
    const ny = (normRgba[o + 1]! / 255) * 2 - 1;
    const nz = (normRgba[o + 2]! / 255) * 2 - 1;
    const invLen = 1 / Math.max(1e-5, Math.hypot(nx, ny, nz));
    normals[i * 3] = nx * invLen;
    normals[i * 3 + 1] = ny * invLen;
    normals[i * 3 + 2] = nz * invLen;
  }
  const basinPotential = bakeConcavityBasin(height01, ao, size, effectiveRelief);
  return {
    size,
    rgba: baseRgba,
    height: heightM,
    reliefDepthM,
    ao,
    basinPotential,
    roughness,
    metallicMap,
    normals,
    metallic: clamp01(metalSum / Math.max(1, count)),
    regions: new Array<string>(count).fill('pbr_maps'),
    authored: { height: true, roughness: true },
  };
};

/** Natively bakes a procedural surface recipe at any `SurfaceTilePx` including 512px (zero upscaling). */
export const bakePbrSurfaceTile = (
  recipe: Texture,
  tilePx: SurfaceTilePx,
  blocks: AshfoxBlockSettings = DEFAULT_ASHFOX_SETTINGS.blocks,
  heightScale = 1,
  surfaceMaterial?: string,
  masonryCap = false,
): ProceduralSurface => {
  const size = assertSurfaceTilePx(tilePx);
  if ('shape' in recipe) {
    return bakeLeafCluster(recipe, size);
  }
  const sampler = surfaceSampler(recipe, blocks, size, surfaceMaterial, masonryCap);
  const reliefDepthM = recipe.relief * heightScale;
  if (size <= 256) {
    return bakeProceduralSurface(
      size as ProceduralTileSize,
      recipe.metallic,
      'surface',
      reliefDepthM,
      sampler,
    );
  }
  const count = size * size;
  const rgba = new Uint8Array(count * 4);
  const height01 = new Float32Array(count);
  const roughness = new Float32Array(count);
  const regions = new Array<string>(count).fill('surface');
  for (let y = 0; y < size; y += 1) {
    const v = (y + 0.5) / size;
    for (let x = 0; x < size; x += 1) {
      const px = sampler((x + 0.5) / size, v, size);
      const i = y * size + x;
      const o = i * 4;
      rgba[o] = linearToSrgbByteExact(px.rgb[0]);
      rgba[o + 1] = linearToSrgbByteExact(px.rgb[1]);
      rgba[o + 2] = linearToSrgbByteExact(px.rgb[2]);
      rgba[o + 3] = 255;
      height01[i] = clamp01(px.height);
      roughness[i] = clamp01(px.roughness);
    }
  }
  const ao = bakePeriodicCavityAo(height01, size, reliefDepthM, 1);
  const basinPotential = bakeConcavityBasin(height01, ao, size, reliefDepthM);
  for (let i = 0; i < count; i += 1) height01[i] = height01[i]! * reliefDepthM;
  return {
    size,
    rgba,
    height: height01,
    ao,
    basinPotential,
    roughness,
    metallic: recipe.metallic,
    reliefDepthM,
    regions,
    authored: { height: true, roughness: true },
  };
};

export interface AtlasSheetSpec {
  readonly tilePx: number;
  readonly gutterPx: number;
  readonly slotPx: number;
  readonly cols: number;
  readonly rows: number;
  readonly width: number;
  readonly height: number;
}

/** Packs RGBA tiles into a guttered mip-safe 2D sheet with periodic wrap borders. */
export const packGutteredAtlasSheet = (
  tiles: readonly Uint8Array[],
  spec: AtlasSheetSpec,
): Uint8Array => {
  const out = new Uint8Array(spec.width * spec.height * 4);
  const { tilePx, gutterPx, slotPx, cols, width } = spec;
  for (let idx = 0; idx < tiles.length; idx += 1) {
    const src = tiles[idx]!;
    const ox = (idx % cols) * slotPx;
    const oy = Math.floor(idx / cols) * slotPx;
    for (let sy = 0; sy < slotPx; sy += 1) {
      const py = wrapIdx(sy - gutterPx, tilePx) * tilePx;
      let dst = ((oy + sy) * width + ox) * 4;
      for (let sx = 0; sx < slotPx; sx += 1, dst += 4) {
        const px = (py + wrapIdx(sx - gutterPx, tilePx)) * 4;
        out[dst] = src[px]!;
        out[dst + 1] = src[px + 1]!;
        out[dst + 2] = src[px + 2]!;
        out[dst + 3] = src[px + 3]!;
      }
    }
  }
  return out;
};

/** Measures maximum cross-slot color bleed across a mip level of a guttered 2D atlas sheet. */
export const measureMipBleed = (
  atlasRgba: Uint8Array,
  spec: AtlasSheetSpec,
  expectedSlotColors: readonly (readonly [number, number, number])[],
  mipLevel = 2,
): number => {
  let w = spec.width;
  let h = spec.height;
  let cur = atlasRgba;
  for (let m = 0; m < mipLevel; m += 1) {
    const nw = Math.max(1, w >> 1);
    const nh = Math.max(1, h >> 1);
    const next = new Uint8Array(nw * nh * 4);
    for (let y = 0; y < nh; y += 1) {
      for (let x = 0; x < nw; x += 1) {
        const i0 = (y * 2 * w + x * 2) * 4;
        const i1 = (y * 2 * w + Math.min(w - 1, x * 2 + 1)) * 4;
        const i2 = (Math.min(h - 1, y * 2 + 1) * w + x * 2) * 4;
        const i3 = (Math.min(h - 1, y * 2 + 1) * w + Math.min(w - 1, x * 2 + 1)) * 4;
        const d = (y * nw + x) * 4;
        for (let c = 0; c < 4; c += 1) {
          next[d + c] = Math.round((cur[i0 + c]! + cur[i1 + c]! + cur[i2 + c]! + cur[i3 + c]!) / 4);
        }
      }
    }
    cur = next;
    w = nw;
    h = nh;
  }
  const scale = 1 << mipLevel;
  const inset = Math.ceil(spec.gutterPx / scale);
  let maxErr = 0;
  for (let idx = 0; idx < expectedSlotColors.length; idx += 1) {
    const [er, eg, eb] = expectedSlotColors[idx]!;
    const x0 =
      Math.floor(((idx % spec.cols) * spec.slotPx + spec.gutterPx) / scale) + (inset > 0 ? 0 : 1);
    const y0 =
      Math.floor((Math.floor(idx / spec.cols) * spec.slotPx + spec.gutterPx) / scale) +
      (inset > 0 ? 0 : 1);
    const x1 =
      Math.floor(((idx % spec.cols) * spec.slotPx + spec.gutterPx + spec.tilePx) / scale) -
      (inset > 0 ? 0 : 1);
    const y1 =
      Math.floor(
        (Math.floor(idx / spec.cols) * spec.slotPx + spec.gutterPx + spec.tilePx) / scale,
      ) - (inset > 0 ? 0 : 1);
    for (let y = y0; y < y1; y += 1) {
      for (let x = x0; x < x1; x += 1) {
        const d = (y * w + x) * 4;
        maxErr = Math.max(
          maxErr,
          Math.abs(cur[d]! - er),
          Math.abs(cur[d + 1]! - eg),
          Math.abs(cur[d + 2]! - eb),
        );
      }
    }
  }
  return maxErr;
};
