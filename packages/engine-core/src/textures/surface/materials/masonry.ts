import { clamp01, lerp, smoothstep } from '@ashfox/internal-contracts';
import { hash2d } from '../../../math/noise';
import type { LinearTriple } from '../../procedural/contract';
import { fract, mixRgb, periodicFbm2, periodicVoronoi2 } from '../../procedural/noise';
import {
  calibrateDiffuse,
  desaturateRgb,
  isWarmClayRamp,
  microGrit,
  microWear,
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
    // Deep earthy charcoal grout framing cool neutral wet slate cobbles (ref1).
    return [dark[0] * 0.38 + 0.014, dark[1] * 0.37 + 0.014, dark[2] * 0.36 + 0.015];
  }
  if (isWarmClayRamp(colors)) {
    // Pale warm-gray lime cement mortar framing low-saturation terracotta bricks (ref2).
    const luma = Math.max(0.3, Math.min(0.46, rgbLuma(mid) * 1.75));
    return [luma * 1.01, luma * 0.99, luma * 0.95];
  }
  // Balanced deep cool mortar for stone/slate/ashlar masonry.
  return [dark[0] * 0.44 + 0.018, dark[1] * 0.44 + 0.018, dark[2] * 0.46 + 0.02];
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
  // Subtle organic warp breaks rigid rectilinear lines while staying exactly toroidal.
  const warpX = (periodicFbm2(u, v, cols, rows, 2, seed + 17) - 0.5) * 0.095;
  const warpY = (periodicFbm2(u, v, cols, rows, 2, seed + 53) - 0.5) * 0.075;
  const yShift = (v + warpY) * rows;
  const row = wrapIdx(Math.floor(yShift), rows);
  const rowJitter = signedHash(0, row, seed + 101) * 0.18;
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
  const sizeShrink = 0.02 + hash2d(cell.col, cell.row, seed + 131) * 0.026;
  const aspect = p.rows / Math.max(1, p.cols);

  // Superellipse distance gives chunky pillowy cobbles fitted snugly together (ref1).
  const gx = Math.max(0, Math.abs(cell.lx) - (0.5 - sizeShrink - 0.16)) / 0.16;
  const gy = Math.max(0, Math.abs(cell.ly) - (0.5 - sizeShrink * aspect - 0.2)) / 0.2;
  const cornerDist = Math.hypot(gx, gy);
  const cornerCut = smoothstep(0.98, 1.12, cornerDist);

  const wx = Math.max(0.01, (p.widthPx * p.cols) / size);
  const wy = Math.max(0.012, (p.widthPx * p.rows) / size);
  const ex = cell.edgeX - sizeShrink * 0.28;
  const ey = cell.edgeY - sizeShrink * 0.28 * aspect;
  const rawMask = Math.min(smoothstep(0, wx * 1.05, ex), smoothstep(0, wy * 1.05, ey));
  const stoneMask = rawMask * (1 - cornerCut * 0.85);

  // Rounded dome crown + bevel profile so wet lanterns sparkle across every stone top.
  const bSpan = Math.max(0.16, p.bevel * 1.35);
  const bx = smoothstep(wx * 0.4, bSpan, ex);
  const by = smoothstep(wy * 0.4, bSpan * Math.min(1.4, aspect * 0.8 + 0.4), ey);
  const boxCrown = Math.pow(Math.min(bx, by), 0.58);
  const r2 = (cell.lx * 1.6) ** 2 + (cell.ly * 1.6) ** 2;
  const dome = Math.max(0, 1 - r2 * 0.52);
  const crown = clamp01(boxCrown * 0.78 + dome * 0.22);

  const tiltX = signedHash(cell.col, cell.row, seed + 109) * 0.095 * cell.lx;
  const tiltY = signedHash(cell.col, cell.row, seed + 173) * 0.095 * cell.ly;
  const resScale = size >= 512 ? 2 : 1;
  const finePits = microGrit(u, v, 36 * resScale, seed + 239, size) * noiseScale;
  const wear = microWear(u, v, seed + 281, size) * noiseScale;
  const poreFreq = nyquistFreq(96 * resScale, size, 0.36);
  const microPores = tileValueNoise(u, v, poreFreq, poreFreq, seed + 307) - 0.5;
  const crack = sampleCrackFactor(u, v, Math.max(4, p.cols), p.fractureDensity, 0.008, seed);

  const mortarH = clamp01(lerp(0.38, 0.03, clamp01(p.jointDepth)) + 0.035 * (finePits * 0.5 + 0.5));
  const stoneH = clamp01(
    0.34 +
      crown * 0.54 +
      cellVar * 0.085 +
      tiltX +
      tiltY +
      finePits * 0.032 +
      wear * 0.026 +
      microPores * 0.024 -
      crack * 0.2,
  );
  const height = clamp01(lerp(mortarH, stoneH, stoneMask));

  // Low-saturation neutral slate-grey crowns with crisp value separation & dark charcoal grout (ref1).
  const baseTone = sampleRamp(
    colors,
    clamp01(0.52 + crown * 0.44 + finePits * 0.14 + wear * 0.08 - crack * 0.34),
    quantizeSteps,
  );
  const stoneRgb = desaturateRgb(
    shiftRgbWarmth(baseTone, cellWarm * 0.45, 1.12 + cellVar * 0.32 + (crown - 0.52) * 0.28),
    0.42,
  );
  const pittedRgb = scaleRgb(stoneRgb, 1 + microPores * 0.11 + wear * 0.08 - crack * 0.34);
  const mortarBase = mortarColorFor(colors, true);
  const mortarRgb = scaleRgb(mortarBase, 0.72 + 0.22 * (finePits * 0.5 + 0.5));
  const rgb = calibrateDiffuse(
    quantizeRgb(mixRgb(mortarRgb, pittedRgb, stoneMask), quantizeSteps),
    colors,
  );

  // Crisp PBR separation (ref1): worn glossy stone crowns vs gritty matte recessed mortar.
  const mortarR = clamp01(0.96 + finePits * 0.02);
  const stoneR = clamp01(
    0.54 - crown * 0.2 + cellVar * 0.06 - finePits * 0.045 - wear * 0.04 + crack * 0.28,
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
  const warpX = (tileValueNoise(u, v, p.cols * 4, p.rows * 4, seed + 17) - 0.5) * 0.004;
  const warpY = (tileValueNoise(u, v, p.cols * 4, p.rows * 4, seed + 53) - 0.5) * 0.004;
  const yShift = (v + warpY) * p.rows;
  const row = wrapIdx(Math.floor(yShift), p.rows);
  const xShift = (u + warpX) * p.cols + 0.25 + p.stagger * (row % 2);
  const col = wrapIdx(Math.floor(xShift), p.cols);
  const lx = fract(xShift) - 0.5;
  const ly = fract(yShift) - 0.5;
  const edgeX = 0.5 - Math.abs(lx);
  const edgeY = 0.5 - Math.abs(ly);

  const chip =
    Math.max(0, tileValueNoise(u, v, p.cols * 10, p.rows * 10, seed + 271) - 0.78) * 0.028;
  const wx = Math.max(0.014, (p.widthPx * p.cols) / size);
  const wy = Math.max(0.018, (p.widthPx * p.rows) / size);
  const brickMask = Math.min(
    smoothstep(0, wx, edgeX - chip),
    smoothstep(0, wy, edgeY - chip * 1.1),
  );

  // Crisp chamfered brick bevel catches sunlit grazing rim highlights (ref2).
  const bX = Math.max(wx + 0.025, p.bevel * 1.1);
  const bY = Math.max(wy + 0.035, p.bevel * (p.rows / Math.max(1, p.cols)) * 0.9);
  const bevX = smoothstep(wx, bX, edgeX);
  const bevY = smoothstep(wy, bY, edgeY);
  const chamfer = Math.pow(Math.min(bevX, bevY), 0.72);
  const rimBand = clamp01(1 - Math.abs(chamfer - 0.42) * 3.8) * brickMask;

  const cellVar = signedHash(col, row, seed + 41);
  const cellWarm = signedHash(col, row, seed + 83);
  const kilnDark = Math.max(0, signedHash(col, row, seed + 197));
  const tiltX = signedHash(col, row, seed + 109) * 0.078 * lx;
  const tiltY = signedHash(col, row, seed + 173) * 0.068 * ly;
  const resScale = size >= 512 ? 2 : 1;
  const grit = microGrit(u, v, 42 * resScale, seed + 239, size) * noiseScale;
  const wear = microWear(u, v, seed + 293, size) * noiseScale;
  const poreFreq = nyquistFreq(108 * resScale, size, 0.38);
  const pores = tileValueNoise(u, v, poreFreq, poreFreq, seed + 307) - 0.5;
  const crack = sampleCrackFactor(u, v, Math.max(4, p.cols), p.fractureDensity * 0.7, 0.006, seed);

  const mortarH = clamp01(lerp(0.4, 0.03, clamp01(p.jointDepth)) + grit * 0.025);
  const brickH = clamp01(
    0.42 +
      chamfer * 0.4 +
      cellVar * 0.095 +
      tiltX +
      tiltY +
      grit * 0.032 +
      wear * 0.026 +
      pores * 0.026 -
      crack * 0.22,
  );
  const height = clamp01(lerp(mortarH, brickH, brickMask));

  // Low-saturation kiln-varied bricks framed by crisp pale lime (clay) or dark (stone) mortar (ref2).
  const clay = isWarmClayRamp(colors);
  const baseTone = sampleRamp(
    colors,
    clamp01(0.5 + chamfer * 0.28 + grit * 0.11 + wear * 0.06 - kilnDark * 0.2),
    quantizeSteps,
  );
  const brickRgb = desaturateRgb(
    shiftRgbWarmth(
      baseTone,
      cellWarm * (clay ? 0.9 : 0.4),
      1 + cellVar * (clay ? 0.28 : 0.24) - kilnDark * (clay ? 0.18 : 0.1),
    ),
    clay ? 0.16 : 0.28,
  );
  const surfacedRgb = scaleRgb(
    brickRgb,
    1 + pores * 0.12 + wear * 0.06 + rimBand * 0.12 - crack * 0.38,
  );
  const mortarBase = mortarColorFor(colors, false);
  const mortarRgb = scaleRgb(mortarBase, 0.88 + 0.18 * (grit * 0.5 + 0.5));
  const rgb = calibrateDiffuse(
    quantizeRgb(mixRgb(mortarRgb, surfacedRgb, brickMask), quantizeSteps),
    colors,
  );

  // Matte powdery mortar vs firmer fired clay/cut stone with crisp slightly smoother rims.
  const mortarR = clamp01(0.95 + grit * 0.02);
  const baseBrickR = clay ? 0.74 : 0.7;
  const brickR = clamp01(
    baseBrickR - rimBand * 0.16 - cellVar * 0.06 + grit * 0.05 + wear * 0.04 + crack * 0.18,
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
