import { clamp01, lerp, smoothstep } from '@ashfox/internal-contracts';
import { hash2d } from '../../../math/noise';
import { fract, periodicFbm2 } from '../../procedural/noise';
import {
  ROUGHNESS_REF,
  c4Fbm2,
  evalVoronoiGrid,
  finalizeRgb,
  getRampMeta,
  getVoronoiGrid,
  microWear,
  mineralAggregate,
  nyquistFreq,
  sampleRamp,
  shiftRgbWarmth,
  signedHash,
  tileNoiseInt,
  wrapIdx,
  type MaterialContext,
  type MaterialSample,
  type VoronoiOut,
} from './shared';

const rockVor1: VoronoiOut = { f1Sq: 0, f2Sq: 0, f1: 0, edge: 0, cellHash: 0, cellHash2: 0 };
const rockVor2: VoronoiOut = { f1Sq: 0, f2Sq: 0, f1: 0, edge: 0, cellHash: 0, cellHash2: 0 };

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
    (tileNoiseInt(u, v, 3, 2, seed + 17) - 0.5) * 0.11 +
    (tileNoiseInt(u, v, 7, 4, seed + 43) - 0.5) * 0.055;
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
      (tileNoiseInt(u, v, 4, strata, seed + 149) - 0.5) * 0.24) *
    cols;
  const jCol = wrapIdx(Math.floor(jx), cols);
  const jEdge = Math.min(fract(jx), 1 - fract(jx));
  const crackJitter = (tileNoiseInt(u, v, cols * 6, strata * 3, seed + 163) - 0.5) * 0.05;
  const hasJoint = hash2d(jCol, band, seed + 193) > 0.58 ? 1 : 0;
  const jointMask = hasJoint * (1 - smoothstep(0.008, 0.032, jEdge + crackJitter));

  const resScale = size >= 512 ? 2 : 1;
  const lam = tileNoiseInt(
    u,
    v,
    6 * resScale,
    nyquistFreq(strata * 10 * resScale, size, 0.34),
    seed + 227,
  );
  const agg = mineralAggregate(u, v, seed + 257, size, 28) * noiseScale;
  const wear = microWear(u, v, seed + 347, size) * noiseScale;
  const poreFreq = nyquistFreq(88 * resScale, size, 0.34);
  const pores = tileNoiseInt(u, v, poreFreq, poreFreq, seed + 307) - 0.5;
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
  const meta = getRampMeta(colors);
  const c0 = colors[0]!;
  let cr = clamp01(c0[0] * 0.54);
  let cg = clamp01(c0[1] * 0.54);
  let cb = clamp01(c0[2] * 0.54);
  const creviceAmt = Math.max(jointMask * 0.55, (1 - shelfEdge) * 0.42);
  if (meta.isNaturalStone && creviceAmt > 0) {
    const moisture = periodicFbm2(u, v, 3, 3, 2, seed + 401);
    const mossW = creviceAmt * smoothstep(0.5, 0.82, moisture) * 0.52;
    const mt = meta.mossTint;
    cr += (mt[0] - cr) * mossW;
    cg += (mt[1] - cg) * mossW;
    cb += (mt[2] - cb) * mossW;
  }
  const mul = 1 + agg * 0.1 + pores * 0.09;
  const rgb = finalizeRgb(
    clamp01((bandRgb[0] + (cr - bandRgb[0]) * creviceAmt) * mul),
    clamp01((bandRgb[1] + (cg - bandRgb[1]) * creviceAmt) * mul),
    clamp01((bandRgb[2] + (cb - bandRgb[2]) * creviceAmt) * mul),
    meta.isNeutralMultiplier,
    quantizeSteps,
  );

  const faceR = clamp01(0.88 - shelfMask * 0.1 + agg * 0.06 + (1 - lam) * 0.05);
  const roughness = clamp01(lerp(faceR, 0.96, creviceAmt));
  return { height, rgb, roughness };
};

/** Exact C4-symmetric angular fractured rock facets with worn mineral aggregate (zero streaks). */
export const sampleFracturedRock = (
  u: number,
  v: number,
  scale: number,
  crackBoost: number,
  ctx: MaterialContext,
): MaterialSample => {
  const { seed, size, colors, quantizeSteps, noiseScale } = ctx;
  const cells = Math.max(3, Math.round(scale));
  const c2 = cells * 2;
  evalVoronoiGrid(u, v, getVoronoiGrid(cells, cells, 0.86, seed, true), rockVor1);
  evalVoronoiGrid(u, v, getVoronoiGrid(c2, c2, 0.9, seed + 139, true), rockVor2);
  const primary = rockVor1;
  const secondary = rockVor2;
  const meso = tileNoiseInt(u, v, cells * 3, cells * 3, seed + 191, true);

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
  const agg = mineralAggregate(u, v, seed + 229, size, 28, true) * noiseScale;
  const wear = microWear(u, v, seed + 353, size, true) * noiseScale;
  const poreFreq = nyquistFreq(92 * resScale, size, 0.34);
  const pits = tileNoiseInt(u, v, poreFreq, poreFreq, seed + 311, true) - 0.5;

  const rockH =
    0.36 +
    bevel * 0.26 +
    plateVar * 0.13 +
    facet +
    (meso - 0.5) * 0.12 +
    agg * 0.072 +
    wear * 0.034 +
    pits * 0.034;
  const height = clamp01(rockH - seamWeight * 0.22 - subCrack * 0.12);

  const toneT = clamp01(
    0.48 +
      bevel * 0.16 +
      plateVar * 0.22 +
      (meso - 0.5) * 0.2 +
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
  const meta = getRampMeta(colors);
  const c0 = colors[0]!;
  let cr = clamp01(c0[0] * 0.76);
  let cg = clamp01(c0[1] * 0.76);
  let cb = clamp01(c0[2] * 0.76);
  const creviceAmt = clamp01(seamWeight * 0.32 + subCrack * 0.2);
  if (meta.isNaturalStone && creviceAmt > 0) {
    const moisture = c4Fbm2(u, v, 3, 2, seed + 409);
    const mossW = creviceAmt * smoothstep(0.48, 0.8, moisture) * 0.55;
    const mt = meta.mossTint;
    cr += (mt[0] - cr) * mossW;
    cg += (mt[1] - cg) * mossW;
    cb += (mt[2] - cb) * mossW;
  }
  const rgb = finalizeRgb(
    rockRgb[0] + (cr - rockRgb[0]) * creviceAmt,
    rockRgb[1] + (cg - rockRgb[1]) * creviceAmt,
    rockRgb[2] + (cb - rockRgb[2]) * creviceAmt,
    meta.isNeutralMultiplier,
    quantizeSteps,
  );

  const faceR = clamp01(0.86 - bevel * 0.09 + plateVar * 0.06 + agg * 0.06);
  const roughness = clamp01(lerp(faceR, 0.96, clamp01(seamWeight * 0.75 + subCrack * 0.45)));
  return { height, rgb, roughness };
};

/** Exact C4-symmetric stone / plaster / concrete / clay with isotropic mineral grain (zero streaks). */
export const sampleMineralSurface = (
  u: number,
  v: number,
  scale: number,
  ctx: MaterialContext,
): MaterialSample => {
  const { seed, size, colors, quantizeSteps, noiseScale } = ctx;
  const resScale = size >= 512 ? 2 : 1;
  const freq = Math.max(4, Math.round(scale));
  const meso = (tileNoiseInt(u, v, freq * 2, freq * 2, seed + 149, true) - 0.5) * noiseScale;
  const trowel = (c4Fbm2(u, v, freq, 3, seed + 53) - 0.5) * noiseScale;
  const agg = mineralAggregate(u, v, seed + 211, size, 32, true) * noiseScale;
  const poreFreq = nyquistFreq(96 * resScale, size, 0.35);
  const pores = (tileNoiseInt(u, v, poreFreq, poreFreq, seed + 277, true) - 0.5) * noiseScale;
  const microFreq = nyquistFreq(48 * resScale, size, 0.34);
  const microGrain =
    (tileNoiseInt(u, v, microFreq, microFreq, seed + 313, true) - 0.5) * noiseScale;

  const height = clamp01(
    0.5 + meso * 0.07 + trowel * 0.085 + agg * 0.058 + pores * 0.036 + microGrain * 0.032,
  );
  const base = sampleRamp(
    colors,
    clamp01(0.48 + meso * 0.22 + trowel * 0.26 + agg * 0.16 + microGrain * 0.1),
    quantizeSteps,
  );
  const warm = trowel * 0.22;
  const value = 1 + agg * 0.08;
  const poreMul = 1 + pores * 0.1;
  const rgb = finalizeRgb(
    clamp01(clamp01(base[0] * value * (1 + warm * 0.16)) * poreMul),
    clamp01(clamp01(base[1] * value * (1 + warm * 0.03)) * poreMul),
    clamp01(clamp01(base[2] * value * (1 - warm * 0.14)) * poreMul),
    getRampMeta(colors).isNeutralMultiplier,
    quantizeSteps,
  );
  const roughness = clamp01(ROUGHNESS_REF + meso * 0.065 + agg * 0.075 + trowel * 0.05);
  return { height, rgb, roughness };
};

/** Exact C4-symmetric crumbly soil, asphalt, snow & ash with mineral grit and chipped gravel. */
export const sampleIsotropicSoil = (
  u: number,
  v: number,
  scale: number,
  ctx: MaterialContext,
): MaterialSample => {
  const { seed, size, colors, quantizeSteps, noiseScale } = ctx;
  const resScale = size >= 512 ? 2 : 1;
  const pebFreq = Math.max(12, Math.round(scale * 0.36));
  evalVoronoiGrid(u, v, getVoronoiGrid(pebFreq, pebFreq, 0.94, seed + 83, true), rockVor1, true);
  const vPeb = rockVor1;
  const crumb = tileNoiseInt(u, v, 12, 12, seed + 17, true);
  const midFreq = nyquistFreq(34 * resScale, size, 0.28);
  const midCrumb = tileNoiseInt(u, v, midFreq, midFreq, seed + 59, true);
  const gritF1 = nyquistFreq(52 * resScale, size, 0.32);
  const gritF2 = nyquistFreq(104 * resScale, size, 0.44);
  const gn1 = tileNoiseInt(u, v, gritF1, gritF1, seed + 179, true);
  const grit =
    (gritF2 > gritF1
      ? gn1 * 0.62 + tileNoiseInt(u, v, gritF2, gritF2, seed + 252, true) * 0.38 - 0.5
      : gn1 - 0.5) *
    2 *
    noiseScale;
  const fineFreq = nyquistFreq(108 * resScale, size, 0.36);
  const fine = tileNoiseInt(u, v, fineFreq, fineFreq, seed + 263, true) - 0.5;
  const isNeutral = getRampMeta(colors).isNeutralMultiplier;

  const mid = colors[Math.floor(colors.length / 2)]!;
  const isBrightMineral = 0.2126 * mid[0] + 0.7152 * mid[1] + 0.0722 * mid[2] > 0.42;
  if (isBrightMineral) {
    const drift = tileNoiseInt(u, v, 6, 6, seed + 17, true) * 0.52 + crumb * 0.28 + midCrumb * 0.2;
    const height = clamp01(0.38 + drift * 0.36 + grit * 0.055 + fine * 0.038);
    const base = sampleRamp(colors, clamp01(0.3 + drift * 0.55 + grit * 0.09), quantizeSteps);
    const s = 0.95 + drift * 0.09 + fine * 0.045;
    const rgb = finalizeRgb(
      clamp01(base[0] * s),
      clamp01(base[1] * s),
      clamp01(base[2] * s),
      isNeutral,
      quantizeSteps,
      0.84,
    );
    const roughness = clamp01(0.84 - drift * 0.08 + grit * 0.045);
    return { height, rgb, roughness };
  }

  const isPebble = vPeb.cellHash > 0.82 && vPeb.f1 < 0.2;
  const pebMask = isPebble ? smoothstep(0.2, 0.08, vPeb.f1) : 0;
  const pebCrown = pebMask * (0.35 + 0.45 * vPeb.cellHash2);
  const height = clamp01(
    0.26 + crumb * 0.24 + midCrumb * 0.2 + grit * 0.14 + fine * 0.1 + pebCrown * 0.14,
  );
  const earthT = clamp01(0.18 + crumb * 0.34 + midCrumb * 0.28 + grit * 0.2);
  const base = sampleRamp(colors, earthT, quantizeSteps);
  const c0 = colors[0]!;
  const cLast = colors[colors.length - 1]!;
  const em = 0.45 + crumb * 0.55;
  const dr0 = clamp01(c0[0] * 0.72);
  const dg0 = clamp01(c0[1] * 0.72);
  const db0 = clamp01(c0[2] * 0.72);
  let r = dr0 + (base[0] - dr0) * em;
  let g = dg0 + (base[1] - dg0) * em;
  let b = db0 + (base[2] - db0) * em;
  if (pebMask > 0) {
    const ps = 0.86 + vPeb.cellHash2 * 0.18;
    const pm = pebMask * 0.34;
    r += (clamp01(cLast[0] * ps) - r) * pm;
    g += (clamp01(cLast[1] * ps) - g) * pm;
    b += (clamp01(cLast[2] * ps) - b) * pm;
  }
  const s = 1 + grit * 0.1 + fine * 0.1;
  const rgb = finalizeRgb(clamp01(r * s), clamp01(g * s), clamp01(b * s), isNeutral, quantizeSteps);
  const roughness = clamp01(lerp(0.96 - midCrumb * 0.08 + grit * 0.05, 0.7, pebMask));
  return { height, rgb, roughness };
};
