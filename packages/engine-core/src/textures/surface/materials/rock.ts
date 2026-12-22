import { clamp01, lerp, smoothstep } from '@ashfox/internal-contracts';
import { hash2d } from '../../../math/noise';
import { fract, periodicFbm2 } from '../../procedural/noise';
import {
  DRY_ROUGHNESS_MAX,
  NONMETAL_ALBEDO_MAX,
  c4Fbm2,
  calibrateMicroRoughness,
  evalVoronoiGrid,
  finalizeRgb,
  getRampMeta,
  getVoronoiGrid,
  microSignalHeightDelta,
  microWear,
  mineralAggregate,
  nyquistFreq,
  resolveBoundProfile,
  sampleMicroRelief,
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
  const profile = resolveBoundProfile(ctx);
  const microSignal = sampleMicroRelief(u, v, seed, size, profile, false);
  const microH = microSignalHeightDelta(microSignal, profile, ctx.reliefDepthM) * noiseScale;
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

  const lam = tileNoiseInt(u, v, 6, nyquistFreq(strata * 10, size, 0.34), seed + 227);
  const agg = mineralAggregate(u, v, seed + 257, size, 28) * noiseScale;
  const wear = microWear(u, v, seed + 347, size) * noiseScale;
  const blockTilt = signedHash(jCol, band, seed + 281) * 0.06 * (fract(jx) - 0.5);

  const ledgeH =
    0.34 +
    shelfMask * 0.36 +
    bandH +
    blockTilt +
    (lam - 0.5) * 0.12 +
    agg * 0.03 +
    wear * 0.02 +
    microH;
  const height = clamp01(lerp(ledgeH, 0.16 + microH * 0.4, jointMask * 0.78));

  const shadeT = clamp01(
    0.5 + bandH * 0.55 + (shelfMask - 0.5) * 0.16 + (lam - 0.5) * 0.12 + agg * 0.09 + wear * 0.05,
  );
  const base = sampleRamp(colors, shadeT, quantizeSteps);
  const bandRgb = shiftRgbWarmth(base, bandWarm * 0.25, 1 + bandH * 0.25);
  const meta = getRampMeta(colors);
  const c0 = colors[0]!;
  let cr = c0[0];
  let cg = c0[1];
  let cb = c0[2];
  const creviceAmt = Math.max(jointMask * 0.4, (1 - shelfEdge) * 0.28);
  if (meta.isNaturalStone && creviceAmt > 0) {
    const moisture = periodicFbm2(u, v, 3, 3, 2, seed + 401);
    const mossW = creviceAmt * smoothstep(0.5, 0.82, moisture) * 0.4;
    const mt = meta.mossTint;
    cr += (mt[0] - cr) * mossW;
    cg += (mt[1] - cg) * mossW;
    cb += (mt[2] - cb) * mossW;
  }
  const mul = 1 + agg * 0.04 + microSignal * 0.015;
  const rgb = finalizeRgb(
    clamp01((bandRgb[0] + (cr - bandRgb[0]) * creviceAmt) * mul),
    clamp01((bandRgb[1] + (cg - bandRgb[1]) * creviceAmt) * mul),
    clamp01((bandRgb[2] + (cb - bandRgb[2]) * creviceAmt) * mul),
    meta.isNeutralMultiplier,
    quantizeSteps,
  );

  const faceR = calibrateMicroRoughness(
    profile,
    microSignal,
    (0.5 - shelfMask) * 0.04 + (0.5 - lam) * 0.025,
    noiseScale,
  );
  const roughness = lerp(faceR, DRY_ROUGHNESS_MAX, creviceAmt);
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
  const profile = resolveBoundProfile(ctx);
  const microSignal = sampleMicroRelief(u, v, seed, size, profile, true);
  const microH = microSignalHeightDelta(microSignal, profile, ctx.reliefDepthM) * noiseScale;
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
  const agg = mineralAggregate(u, v, seed + 229, size, 28, true) * noiseScale;
  const wear = microWear(u, v, seed + 353, size, true) * noiseScale;

  const rockH =
    0.36 +
    bevel * 0.26 +
    plateVar * 0.13 +
    facet +
    (meso - 0.5) * 0.12 +
    agg * 0.035 +
    wear * 0.02 +
    microH;
  const height = clamp01(rockH - seamWeight * 0.22 - subCrack * 0.12);

  const toneT = clamp01(
    0.5 +
      (bevel - 0.5) * 0.1 +
      plateVar * 0.12 +
      (meso - 0.5) * 0.1 +
      agg * 0.1 +
      wear * 0.05 -
      seamWeight * 0.08,
  );
  const base = sampleRamp(colors, toneT, quantizeSteps);
  const rockRgb = shiftRgbWarmth(
    base,
    plateWarm * 0.14,
    1 + plateVar * 0.06 + agg * 0.04 + microSignal * 0.015,
  );
  const meta = getRampMeta(colors);
  const c0 = colors[0]!;
  let cr = c0[0];
  let cg = c0[1];
  let cb = c0[2];
  const creviceAmt = clamp01(seamWeight * 0.25 + subCrack * 0.15);
  if (meta.isNaturalStone && creviceAmt > 0) {
    const moisture = c4Fbm2(u, v, 3, 2, seed + 409);
    const mossW = creviceAmt * smoothstep(0.48, 0.8, moisture) * 0.4;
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

  const faceR = calibrateMicroRoughness(
    profile,
    microSignal,
    (0.5 - bevel) * 0.04 + plateVar * 0.025,
    noiseScale,
  );
  const roughness = lerp(faceR, DRY_ROUGHNESS_MAX, clamp01(seamWeight * 0.65 + subCrack * 0.35));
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
  const profile = resolveBoundProfile(ctx);
  const microSignal = sampleMicroRelief(u, v, seed, size, profile, true);
  const microH = microSignalHeightDelta(microSignal, profile, ctx.reliefDepthM) * noiseScale;
  const freq = Math.max(4, Math.round(scale));
  const meso = (tileNoiseInt(u, v, freq * 2, freq * 2, seed + 149, true) - 0.5) * noiseScale;
  const trowel = (c4Fbm2(u, v, freq, 3, seed + 53) - 0.5) * noiseScale;

  const height = clamp01(0.5 + meso * 0.035 + trowel * 0.045 + microH);
  const base = sampleRamp(
    colors,
    clamp01(0.48 + meso * 0.22 + trowel * 0.26 + microSignal * 0.04),
    quantizeSteps,
  );
  const warm = trowel * 0.22;
  const value = 1 + microSignal * 0.015;
  const rgb = finalizeRgb(
    clamp01(base[0] * value * (1 + warm * 0.16)),
    clamp01(base[1] * value * (1 + warm * 0.03)),
    clamp01(base[2] * value * (1 - warm * 0.14)),
    getRampMeta(colors).isNeutralMultiplier,
    quantizeSteps,
  );
  // Consistent negative correlation: crests smoother, recessed pores rougher; unclipped for conductors.
  const roughness = calibrateMicroRoughness(profile, microSignal, -trowel * 0.015, noiseScale);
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
  const profile = resolveBoundProfile(ctx);
  const microSignal = sampleMicroRelief(u, v, seed, size, profile, true);
  const microH = microSignalHeightDelta(microSignal, profile, ctx.reliefDepthM) * noiseScale;
  const pebFreq = Math.max(12, Math.round(scale * 0.36));
  evalVoronoiGrid(u, v, getVoronoiGrid(pebFreq, pebFreq, 0.94, seed + 83, true), rockVor1, true);
  const vPeb = rockVor1;
  const crumb = tileNoiseInt(u, v, 12, 12, seed + 17, true);
  const midFreq = nyquistFreq(34, size, 0.28);
  const midCrumb = tileNoiseInt(u, v, midFreq, midFreq, seed + 59, true);
  const gritF1 = nyquistFreq(52, size, 0.36);
  const gritF2 = nyquistFreq(104, size, 0.42);
  const gn1 = tileNoiseInt(u, v, gritF1, gritF1, seed + 179, true);
  const grit =
    (gritF2 > gritF1
      ? gn1 * 0.62 + tileNoiseInt(u, v, gritF2, gritF2, seed + 252, true) * 0.38 - 0.5
      : gn1 - 0.5) *
    2 *
    noiseScale;
  const fineFreq = nyquistFreq(108, size, 0.42);
  const fine = tileNoiseInt(u, v, fineFreq, fineFreq, seed + 263, true) - 0.5;
  const isNeutral = getRampMeta(colors).isNeutralMultiplier;

  const mid = colors[Math.floor(colors.length / 2)]!;
  const isBrightMineral = 0.2126 * mid[0] + 0.7152 * mid[1] + 0.0722 * mid[2] > 0.42;
  if (isBrightMineral) {
    const drift = tileNoiseInt(u, v, 6, 6, seed + 17, true) * 0.52 + crumb * 0.28 + midCrumb * 0.2;
    const height = clamp01(0.38 + drift * 0.36 + microH + fine * 0.02);
    const base = sampleRamp(colors, clamp01(0.4 + drift * 0.28 + grit * 0.05), quantizeSteps);
    const s = 0.98 + drift * 0.04 + fine * 0.03;
    const rgb = finalizeRgb(
      clamp01(base[0] * s),
      clamp01(base[1] * s),
      clamp01(base[2] * s),
      isNeutral,
      quantizeSteps,
      NONMETAL_ALBEDO_MAX,
    );
    const roughness = calibrateMicroRoughness(
      profile,
      microSignal,
      (0.5 - drift) * 0.03,
      noiseScale,
    );
    return { height, rgb, roughness };
  }

  const isPebble = vPeb.cellHash > 0.82 && vPeb.f1 < 0.2;
  const pebMask = isPebble ? smoothstep(0.2, 0.08, vPeb.f1) : 0;
  const pebCrown = pebMask * (0.35 + 0.45 * vPeb.cellHash2);
  const height = clamp01(
    0.26 + crumb * 0.24 + midCrumb * 0.2 + grit * 0.06 + fine * 0.04 + microH + pebCrown * 0.14,
  );
  const earthT = clamp01(0.34 + crumb * 0.2 + midCrumb * 0.16 + grit * 0.1);
  const base = sampleRamp(colors, earthT, quantizeSteps);
  const c0 = colors[0]!;
  const cLast = colors[colors.length - 1]!;
  const em = 0.72 + crumb * 0.28;
  let r = c0[0] + (base[0] - c0[0]) * em;
  let g = c0[1] + (base[1] - c0[1]) * em;
  let b = c0[2] + (base[2] - c0[2]) * em;
  if (pebMask > 0) {
    const ps = 0.94 + vPeb.cellHash2 * 0.1;
    const pm = pebMask * 0.28;
    r += (clamp01(cLast[0] * ps) - r) * pm;
    g += (clamp01(cLast[1] * ps) - g) * pm;
    b += (clamp01(cLast[2] * ps) - b) * pm;
  }
  const s = 1 + grit * 0.05 + fine * 0.05;
  const rgb = finalizeRgb(clamp01(r * s), clamp01(g * s), clamp01(b * s), isNeutral, quantizeSteps);
  const roughness = lerp(
    calibrateMicroRoughness(profile, microSignal, (0.5 - midCrumb) * 0.04, noiseScale),
    0.82,
    pebMask,
  );
  return { height, rgb, roughness };
};
