import { clamp01, lerp, smoothstep } from '@ashfox/internal-contracts';
import { hash2d } from '../../../math/noise';
import { fract, mixRgb, periodicFbm2, periodicVoronoi2 } from '../../procedural/noise';
import {
  ROUGHNESS_REF,
  calibrateDiffuse,
  creviceMossTint,
  isNaturalStoneRamp,
  microWear,
  mineralAggregate,
  nyquistFreq,
  quantizeRgb,
  sampleRamp,
  scaleRgb,
  shiftRgbWarmth,
  signedHash,
  tileValueNoise,
  wrapIdx,
  type MaterialContext,
  type MaterialSample,
} from './shared';

/** Stepped sedimentary bedding planes with angular shelf ledges, cleavage fractures, and crevice moss. */
export const sampleStratifiedRock = (
  u: number,
  v: number,
  scale: number,
  ctx: MaterialContext,
): MaterialSample => {
  const { seed, size, colors, quantizeSteps, noiseScale } = ctx;
  const strata = Math.max(4, Math.round(scale * 1.4));
  // Subtle irregular cliff drift breaks uniform stripes while staying toroidal.
  const warp =
    (tileValueNoise(u, v, 3, 2, seed + 17) - 0.5) * 0.11 +
    (tileValueNoise(u, v, 7, 4, seed + 43) - 0.5) * 0.055;
  const sv = fract(v + warp) * strata;
  const band = wrapIdx(Math.floor(sv), strata);
  const f = fract(sv);

  const shelfEdge = smoothstep(0.015, 0.13, f);
  const shelfDrop = smoothstep(0.84, 0.99, f);
  const shelfMask = shelfEdge * (1 - shelfDrop * 0.55);
  const bandH = signedHash(0, band, seed + 71) * 0.18;
  const bandWarm = signedHash(0, band, seed + 109) * 0.55;

  const cols = Math.max(2, Math.round(strata * 0.45));
  const jx =
    (u +
      hash2d(0, band, seed + 131) * 0.92 +
      (tileValueNoise(u, v, 4, strata, seed + 149) - 0.5) * 0.24) *
    cols;
  const jCol = wrapIdx(Math.floor(jx), cols);
  const jEdge = Math.min(fract(jx), 1 - fract(jx));
  const crackJitter = (tileValueNoise(u, v, cols * 6, strata * 3, seed + 163) - 0.5) * 0.05;
  const hasJoint = hash2d(jCol, band, seed + 193) > 0.58 ? 1 : 0;
  const jointMask = hasJoint * (1 - smoothstep(0.008, 0.032, jEdge + crackJitter));

  const resScale = size >= 512 ? 2 : 1;
  const lam = tileValueNoise(
    u,
    v,
    6 * resScale,
    nyquistFreq(strata * 10 * resScale, size, 0.34),
    seed + 227,
  );
  const agg = mineralAggregate(u, v, seed + 257, size, 28) * noiseScale;
  const wear = microWear(u, v, seed + 347, size) * noiseScale;
  const poreFreq = nyquistFreq(88 * resScale, size, 0.34);
  const pores = tileValueNoise(u, v, poreFreq, poreFreq, seed + 307) - 0.5;
  const blockTilt = signedHash(jCol, band, seed + 281) * 0.06 * (fract(jx) - 0.5);

  const ledgeH =
    0.34 +
    shelfMask * 0.36 +
    bandH +
    blockTilt +
    (lam - 0.5) * 0.12 +
    agg * 0.068 +
    wear * 0.035 +
    pores * 0.03;
  const height = clamp01(lerp(ledgeH, 0.16 + agg * 0.025, jointMask * 0.78));

  const shadeT = clamp01(
    0.46 + bandH * 1.2 + (shelfMask - 0.5) * 0.32 + (lam - 0.5) * 0.24 + agg * 0.18 + wear * 0.08,
  );
  const base = sampleRamp(colors, shadeT, quantizeSteps);
  const bandRgb = shiftRgbWarmth(base, bandWarm * 0.72, 1 + bandH * 0.72 - (1 - shelfEdge) * 0.18);
  let creviceRgb = scaleRgb(colors[0]!, 0.54);
  const creviceAmt = Math.max(jointMask * 0.55, (1 - shelfEdge) * 0.42);
  if (isNaturalStoneRamp(colors)) {
    const moisture = periodicFbm2(u, v, 3, 3, 2, seed + 401);
    const mossW = creviceAmt * smoothstep(0.5, 0.82, moisture) * 0.52;
    creviceRgb = mixRgb(creviceRgb, creviceMossTint(colors), mossW);
  }
  const rgb = calibrateDiffuse(
    quantizeRgb(
      scaleRgb(mixRgb(bandRgb, creviceRgb, creviceAmt), 1 + agg * 0.1 + pores * 0.09),
      quantizeSteps,
    ),
    colors,
  );

  const faceR = clamp01(0.88 - shelfMask * 0.1 + agg * 0.06 + (1 - lam) * 0.05);
  const roughness = clamp01(lerp(faceR, 0.96, creviceAmt));
  return { height, rgb, roughness };
};

/** Angular fractured rock facets with worn mineral aggregate and subtle crevice moss. */
export const sampleFracturedRock = (
  u: number,
  v: number,
  scale: number,
  crackBoost: number,
  ctx: MaterialContext,
): MaterialSample => {
  const { seed, size, colors, quantizeSteps, noiseScale } = ctx;
  const cells = Math.max(3, Math.round(scale));
  const wx = (tileValueNoise(u, v, cells * 2, cells * 2, seed + 19) - 0.5) * 0.06;
  const wy = (tileValueNoise(u, v, cells * 2, cells * 2, seed + 47) - 0.5) * 0.06;
  const wu = fract(u + wx);
  const wv = fract(v + wy);

  const primary = periodicVoronoi2(wu, wv, cells, cells, 0.86, seed);
  const secondary = periodicVoronoi2(wu, wv, cells * 2, cells * 2, 0.9, seed + 139);
  const strata = tileValueNoise(u, v, 3, cells * 3, seed + 191);

  const isStrongSeam = primary.cellHash > 0.48 ? 0.72 : 0.18;
  const edgeMask = smoothstep(0.008, 0.048 + crackBoost * 0.02, primary.edge);
  const seamWeight = (1 - edgeMask) * isStrongSeam;
  const bevel = Math.pow(smoothstep(0.01, 0.24, primary.edge), 0.72);
  const subCrack =
    (1 - smoothstep(0.006, 0.03, secondary.edge)) * (secondary.cellHash > 0.72 ? 0.26 : 0);

  const plateVar = primary.cellHash * 2 - 1;
  const plateWarm = primary.cellHash2 * 2 - 1;
  const facet = (Math.floor(primary.cellHash * 4) / 4 - 0.375) * 0.24;
  const resScale = size >= 512 ? 2 : 1;
  const agg = mineralAggregate(u, v, seed + 229, size, 28) * noiseScale;
  const wear = microWear(u, v, seed + 353, size) * noiseScale;
  const poreFreq = nyquistFreq(92 * resScale, size, 0.34);
  const pits = tileValueNoise(u, v, poreFreq, poreFreq, seed + 311) - 0.5;

  const rockH =
    0.36 +
    bevel * 0.26 +
    plateVar * 0.13 +
    facet +
    (strata - 0.5) * 0.15 +
    agg * 0.072 +
    wear * 0.034 +
    pits * 0.034;
  const height = clamp01(rockH - seamWeight * 0.22 - subCrack * 0.12);

  const toneT = clamp01(
    0.48 +
      bevel * 0.16 +
      plateVar * 0.22 +
      (strata - 0.5) * 0.26 +
      agg * 0.18 +
      wear * 0.08 -
      seamWeight * 0.16,
  );
  const base = sampleRamp(colors, toneT, quantizeSteps);
  const rockRgb = shiftRgbWarmth(
    base,
    plateWarm * 0.28,
    1 + plateVar * 0.16 + agg * 0.1 + pits * 0.07,
  );
  let creviceRgb = scaleRgb(colors[0]!, 0.76);
  const creviceAmt = clamp01(seamWeight * 0.32 + subCrack * 0.2);
  if (isNaturalStoneRamp(colors)) {
    const moisture = periodicFbm2(u, v, 3, 3, 2, seed + 409);
    creviceRgb = mixRgb(
      creviceRgb,
      creviceMossTint(colors),
      creviceAmt * smoothstep(0.48, 0.8, moisture) * 0.55,
    );
  }
  const rgb = calibrateDiffuse(
    quantizeRgb(mixRgb(rockRgb, creviceRgb, creviceAmt), quantizeSteps),
    colors,
  );

  const faceR = clamp01(0.86 - bevel * 0.09 + plateVar * 0.06 + agg * 0.06);
  const roughness = clamp01(lerp(faceR, 0.96, clamp01(seamWeight * 0.75 + subCrack * 0.45)));
  return { height, rgb, roughness };
};

/** Solid monolithic stone / plaster / concrete / clay with trowel/bedding grain and aggregate (zero Voronoi webs). */
export const sampleMineralSurface = (
  u: number,
  v: number,
  scale: number,
  ctx: MaterialContext,
): MaterialSample => {
  const { seed, size, colors, quantizeSteps, noiseScale } = ctx;
  const resScale = size >= 512 ? 2 : 1;
  const freq = Math.max(4, Math.round(scale));
  const bed = (tileValueNoise(u, v, 3, freq * 2, seed + 149) - 0.5) * noiseScale;
  const trowel = (periodicFbm2(u, v, freq, freq, 3, seed + 53) - 0.5) * noiseScale;
  const agg = mineralAggregate(u, v, seed + 211, size, 32) * noiseScale;
  const poreFreq = nyquistFreq(96 * resScale, size, 0.35);
  const pores = (tileValueNoise(u, v, poreFreq, poreFreq, seed + 277) - 0.5) * noiseScale;
  const microScratch =
    (tileValueNoise(u, v, nyquistFreq(48 * resScale, size, 0.34), 8 * resScale, seed + 313) - 0.5) *
    noiseScale;

  const height = clamp01(
    0.5 + bed * 0.075 + trowel * 0.09 + agg * 0.058 + pores * 0.036 + microScratch * 0.032,
  );
  const base = sampleRamp(
    colors,
    clamp01(0.48 + bed * 0.24 + trowel * 0.28 + agg * 0.16 + microScratch * 0.1),
    quantizeSteps,
  );
  const rgb = calibrateDiffuse(
    quantizeRgb(
      scaleRgb(shiftRgbWarmth(base, trowel * 0.22, 1 + agg * 0.08), 1 + pores * 0.1),
      quantizeSteps,
    ),
    colors,
  );
  const roughness = clamp01(ROUGHNESS_REF + bed * 0.07 + agg * 0.075 + trowel * 0.05);
  return { height, rgb, roughness };
};
