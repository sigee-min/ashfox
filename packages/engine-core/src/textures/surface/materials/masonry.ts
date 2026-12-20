import { clamp01, lerp, smoothstep } from '@ashfox/internal-contracts';
import { hash2d } from '../../../math/noise';
import type { LinearTriple } from '../../procedural/contract';
import { fract, mixRgb, periodicFbm2, periodicVoronoi2 } from '../../procedural/noise';
import {
  calibrateDiffuse,
  creviceMossTint,
  isNaturalStoneRamp,
  isWarmClayRamp,
  microWear,
  mineralAggregate,
  nyquistFreq,
  quantizeRgb,
  rgbLuma,
  sampleRamp,
  scaleRgb,
  shiftRgbWarmth,
  signedHash,
  tileValueNoise,
  wrapIdx,
  type MaterialContext,
  type MaterialSample,
} from './shared';

interface MasonryParams {
  readonly cols: number;
  readonly rows: number;
  readonly stagger: number;
  readonly bevel: number;
  readonly jointDepth: number;
  readonly widthPx: number;
  readonly fractureDensity: number;
}

const mortarColorFor = (colors: readonly LinearTriple[], isCobble: boolean): LinearTriple => {
  const mid = colors[Math.floor(colors.length / 2)]!;
  const dark = colors[0]!;
  if (isCobble) {
    // Earthy damp charcoal-brown mortar between rounded worn cobbles (ref1).
    const base = Math.max(0.02, rgbLuma(dark) * 0.52);
    return [base * 1.04, base * 0.99, base * 0.92];
  }
  if (isWarmClayRamp(colors)) {
    // Cool-warm sandy lime mortar framing fired clay bricks (ref2).
    const luma = Math.max(0.16, Math.min(0.32, rgbLuma(mid) * 1.24));
    return [luma * 1.02, luma * 0.99, luma * 0.93];
  }
  // Balanced cool-warm recessed sandy mortar for dressed stone/slate masonry.
  const luma = Math.max(0.045, Math.min(0.18, rgbLuma(dark) * 0.62 + 0.022));
  return [luma * 1.0, luma * 0.99, luma * 0.96];
};

const sampleCrackFactor = (
  u: number,
  v: number,
  scale: number,
  density: number,
  widthUv: number,
  seed: number,
): number => {
  if (density <= 0.01) return 0;
  const wx = (tileValueNoise(u, v, scale * 2, scale * 2, seed + 31) - 0.5) * 0.038;
  const wy = (tileValueNoise(u, v, scale * 2, scale * 2, seed + 67) - 0.5) * 0.038;
  const wu = fract(u + wx);
  const wv = fract(v + wy);
  const v1 = periodicVoronoi2(wu, wv, scale, scale, 0.9, seed + 11);
  const mask1 = smoothstep(1 - clamp01(density * 1.15), 1, v1.cellHash2);
  const c1 = mask1 * (1 - smoothstep(0, Math.max(0.0025, widthUv * 1.2), v1.edge));
  const v2 = periodicVoronoi2(wu, wv, scale * 2, scale * 2, 0.92, seed + 157);
  const mask2 = smoothstep(1 - clamp01(density * 0.75), 1, v2.cellHash2);
  const c2 = mask2 * (1 - smoothstep(0, Math.max(0.002, widthUv * 0.85), v2.edge)) * 0.7;
  return Math.max(c1, c2);
};

interface CellGeom {
  readonly col: number;
  readonly row: number;
  readonly lx: number;
  readonly ly: number;
  readonly edgeX: number;
  readonly edgeY: number;
}

const locateCobbleCell = (
  u: number,
  v: number,
  cols: number,
  rows: number,
  stagger: number,
  seed: number,
): CellGeom => {
  const warpX = (periodicFbm2(u, v, cols, rows, 2, seed + 17) - 0.5) * 0.072;
  const warpY = (periodicFbm2(u, v, cols, rows, 2, seed + 53) - 0.5) * 0.058;
  const yShift = (v + warpY) * rows;
  const row = wrapIdx(Math.floor(yShift), rows);
  const rowJitter = signedHash(0, row, seed + 101) * 0.22;
  const xShift = (u + warpX) * cols + 0.25 + stagger * (row % 2) + rowJitter;
  const col = wrapIdx(Math.floor(xShift), cols);
  const lx = fract(xShift) - 0.5;
  const ly = fract(yShift) - 0.5;
  return { col, row, lx, ly, edgeX: 0.5 - Math.abs(lx), edgeY: 0.5 - Math.abs(ly) };
};

const sampleCobbleTile = (
  u: number,
  v: number,
  p: MasonryParams,
  ctx: MaterialContext,
): MaterialSample => {
  const { seed, size, colors, quantizeSteps, noiseScale } = ctx;
  const cell = locateCobbleCell(u, v, p.cols, p.rows, p.stagger, seed);
  const cellVar = signedHash(cell.col, cell.row, seed + 41);
  const cellWarm = signedHash(cell.col, cell.row, seed + 83);
  const sizeShrink = 0.018 + hash2d(cell.col, cell.row, seed + 131) * 0.024;
  const aspect = p.rows / Math.max(1, p.cols);

  const gx = Math.max(0, Math.abs(cell.lx) - (0.5 - sizeShrink - 0.17)) / 0.17;
  const gy = Math.max(0, Math.abs(cell.ly) - (0.5 - sizeShrink * aspect - 0.21)) / 0.21;
  const cornerCut = smoothstep(0.95, 1.12, Math.hypot(gx, gy));

  const wx = Math.max(0.012, (p.widthPx * p.cols) / size);
  const wy = Math.max(0.014, (p.widthPx * p.rows) / size);
  const edgeChip =
    (tileValueNoise(u, v, p.cols * 8, p.rows * 8, seed + 251) - 0.5) * 0.032 * noiseScale;
  const ex = cell.edgeX - sizeShrink * 0.28 + edgeChip;
  const ey = cell.edgeY - sizeShrink * 0.28 * aspect + edgeChip;
  const rawMask = Math.min(smoothstep(0, wx * 1.15, ex), smoothstep(0, wy * 1.15, ey));
  const stoneMask = rawMask * (1 - cornerCut * 0.88);

  const bSpan = Math.max(0.17, p.bevel * 1.45);
  const bx = smoothstep(wx * 0.35, bSpan, ex);
  const by = smoothstep(wy * 0.35, bSpan * Math.min(1.4, aspect * 0.8 + 0.4), ey);
  const boxCrown = Math.pow(Math.min(bx, by), 0.56);
  const r2 = (cell.lx * 1.65) ** 2 + (cell.ly * 1.65) ** 2;
  const dome = Math.max(0, 1 - r2 * 0.55);
  const crown = clamp01(boxCrown * 0.7 + dome * 0.3);

  const tiltX = signedHash(cell.col, cell.row, seed + 109) * 0.11 * cell.lx;
  const tiltY = signedHash(cell.col, cell.row, seed + 173) * 0.11 * cell.ly;
  const resScale = size >= 512 ? 2 : 1;
  const agg = mineralAggregate(u, v, seed + 239, size, 24) * noiseScale;
  const wear = microWear(u, v, seed + 281, size) * noiseScale;
  const poreFreq = nyquistFreq(88 * resScale, size, 0.34);
  const microPores = tileValueNoise(u, v, poreFreq, poreFreq, seed + 307) - 0.5;
  const crack = sampleCrackFactor(u, v, Math.max(4, p.cols), p.fractureDensity, 0.007, seed);

  const mortarH = Math.max(
    0.055,
    clamp01(lerp(0.34, 0.055, clamp01(p.jointDepth)) + 0.04 * (agg * 0.5 + 0.5)),
  );
  const stoneH = Math.min(
    0.945,
    clamp01(
      0.34 +
        crown * 0.52 +
        cellVar * 0.08 +
        tiltX +
        tiltY +
        agg * 0.062 +
        wear * 0.032 +
        microPores * 0.028 -
        crack * 0.22,
    ),
  );
  const height = clamp01(lerp(mortarH, stoneH, stoneMask));

  const baseTone = sampleRamp(
    colors,
    clamp01(0.46 + crown * 0.42 + agg * 0.2 + wear * 0.1 - crack * 0.32),
    quantizeSteps,
  );
  const stoneRgb = shiftRgbWarmth(
    baseTone,
    cellWarm * 0.42,
    0.98 + cellVar * 0.3 + (crown - 0.5) * 0.2,
  );
  const pittedRgb = scaleRgb(
    stoneRgb,
    1 + agg * 0.14 + microPores * 0.12 + wear * 0.08 - crack * 0.32,
  );
  const mortarBase = mortarColorFor(colors, true);
  let mortarRgb = scaleRgb(mortarBase, 0.78 + 0.38 * (agg * 0.5 + 0.5));
  if (isNaturalStoneRamp(colors)) {
    const moisture = periodicFbm2(u, v, 3, 3, 2, seed + 419);
    const mossWeight = (1 - stoneMask) * smoothstep(0.48, 0.78, moisture) * 0.55;
    mortarRgb = mixRgb(mortarRgb, creviceMossTint(colors), mossWeight);
  }
  const rgb = calibrateDiffuse(
    quantizeRgb(mixRgb(mortarRgb, pittedRgb, stoneMask), quantizeSteps),
    colors,
  );

  // Crisp wet-ready cobble contrast (ref1): worn glossy domes vs rough gritty mortar & moss.
  const mortarR = clamp01(0.96 + agg * 0.025);
  const stoneR = clamp01(
    0.5 - crown * 0.2 + cellVar * 0.07 - agg * 0.06 - wear * 0.045 + crack * 0.28,
  );
  const roughness = clamp01(lerp(mortarR, stoneR, stoneMask));
  return { height, rgb, roughness };
};

const sampleBrickTile = (
  u: number,
  v: number,
  p: MasonryParams,
  ctx: MaterialContext,
): MaterialSample => {
  const { seed, size, colors, quantizeSteps, noiseScale } = ctx;
  const warpX = (tileValueNoise(u, v, p.cols * 5, p.rows * 5, seed + 17) - 0.5) * 0.008;
  const warpY = (tileValueNoise(u, v, p.cols * 5, p.rows * 5, seed + 53) - 0.5) * 0.007;
  const yShift = (v + warpY) * p.rows;
  const row = wrapIdx(Math.floor(yShift), p.rows);
  const xShift = (u + warpX) * p.cols + 0.25 + p.stagger * (row % 2);
  const col = wrapIdx(Math.floor(xShift), p.cols);
  const lx = fract(xShift) - 0.5;
  const ly = fract(yShift) - 0.5;
  const edgeX = 0.5 - Math.abs(lx);
  const edgeY = 0.5 - Math.abs(ly);

  // Hand-laid chipped edge + uneven mortar squeeze breaks ruler-straight joints (ref2).
  const chipCoarse =
    (tileValueNoise(u, v, p.cols * 7, p.rows * 7, seed + 257) - 0.5) * 0.03 * noiseScale;
  const chipFine =
    Math.max(0, tileValueNoise(u, v, p.cols * 14, p.rows * 14, seed + 271) - 0.68) * 0.068;
  const wx = Math.max(0.018, (p.widthPx * p.cols) / size);
  const wy = Math.max(0.022, (p.widthPx * p.rows) / size);
  const brickMask = Math.min(
    smoothstep(0, wx, edgeX + chipCoarse - chipFine),
    smoothstep(0, wy, edgeY + chipCoarse - chipFine * 1.15),
  );

  // Crisp chamfered brick lip catches backlit grazing sun highlights (ref2).
  const bX = Math.max(wx + 0.028, p.bevel * 1.15);
  const bY = Math.max(wy + 0.038, p.bevel * (p.rows / Math.max(1, p.cols)) * 0.92);
  const chamfer = Math.pow(Math.min(smoothstep(wx, bX, edgeX), smoothstep(wy, bY, edgeY)), 0.7);
  const rimBand = clamp01(1 - Math.abs(chamfer - 0.44) * 3.6) * brickMask;

  const cellVar = signedHash(col, row, seed + 41);
  const cellWarm = signedHash(col, row, seed + 83);
  const kilnDark = Math.max(0, signedHash(col, row, seed + 197));
  const tiltX = signedHash(col, row, seed + 109) * 0.09 * lx;
  const tiltY = signedHash(col, row, seed + 173) * 0.08 * ly;
  const resScale = size >= 512 ? 2 : 1;
  const agg = mineralAggregate(u, v, seed + 239, size, 28) * noiseScale;
  const wear = microWear(u, v, seed + 293, size) * noiseScale;
  const clayStrata =
    tileValueNoise(
      u,
      v,
      6 * resScale,
      nyquistFreq(p.rows * 18 * resScale, size, 0.34),
      seed + 331,
    ) - 0.5;
  const poreFreq = nyquistFreq(96 * resScale, size, 0.35);
  const pores = tileValueNoise(u, v, poreFreq, poreFreq, seed + 307) - 0.5;
  const crack = sampleCrackFactor(u, v, Math.max(4, p.cols), p.fractureDensity * 0.85, 0.006, seed);

  const mortarH = Math.max(0.055, clamp01(lerp(0.34, 0.055, clamp01(p.jointDepth)) + agg * 0.04));
  const brickH = Math.min(
    0.945,
    clamp01(
      0.38 +
        chamfer * 0.4 +
        cellVar * 0.09 +
        tiltX +
        tiltY +
        agg * 0.058 +
        clayStrata * 0.038 +
        wear * 0.03 +
        pores * 0.028 -
        crack * 0.24,
    ),
  );
  const height = clamp01(lerp(mortarH, brickH, brickMask));

  const clay = isWarmClayRamp(colors);
  const baseTone = sampleRamp(
    colors,
    clamp01(0.48 + chamfer * 0.26 + agg * 0.18 + clayStrata * 0.1 + wear * 0.08 - kilnDark * 0.22),
    quantizeSteps,
  );
  const brickRgb = shiftRgbWarmth(
    baseTone,
    cellWarm * (clay ? 0.58 : 0.34),
    1 + cellVar * (clay ? 0.28 : 0.24) - kilnDark * (clay ? 0.18 : 0.1),
  );
  const surfacedRgb = scaleRgb(
    brickRgb,
    1 + agg * 0.11 + pores * 0.13 + clayStrata * 0.08 + rimBand * 0.14 - crack * 0.38,
  );
  const mortarBase = mortarColorFor(colors, false);
  let mortarRgb = scaleRgb(mortarBase, 0.82 + 0.34 * (agg * 0.5 + 0.5));
  if (!clay && isNaturalStoneRamp(colors)) {
    const moisture = periodicFbm2(u, v, 3, 3, 2, seed + 433);
    const mossWeight = (1 - brickMask) * smoothstep(0.5, 0.8, moisture) * 0.48;
    mortarRgb = mixRgb(mortarRgb, creviceMossTint(colors), mossWeight);
  }
  const rgb = calibrateDiffuse(
    quantizeRgb(mixRgb(mortarRgb, surfacedRgb, brickMask), quantizeSteps),
    colors,
  );

  // Rough sandy mortar vs pitted fired clay / dressed stone with smoother worn rims.
  const mortarR = clamp01(0.96 + agg * 0.025);
  const baseBrickR = clay ? 0.74 : 0.68;
  const brickR = clamp01(
    baseBrickR - rimBand * 0.2 - cellVar * 0.07 + agg * 0.065 + wear * 0.045 + crack * 0.2,
  );
  const roughness = clamp01(lerp(mortarR, brickR, brickMask));
  return { height, rgb, roughness };
};

export const sampleMasonry = (
  u: number,
  v: number,
  p: MasonryParams,
  ctx: MaterialContext,
): MaterialSample =>
  p.bevel >= 0.11 ? sampleCobbleTile(u, v, p, ctx) : sampleBrickTile(u, v, p, ctx);
