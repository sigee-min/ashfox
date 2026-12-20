import { clamp01, lerp, smoothstep } from '@ashfox/internal-contracts';
import { hash2d } from '../../../math/noise';
import { fract, mixRgb, periodicVoronoi2 } from '../../procedural/noise';
import {
  ROUGHNESS_REF,
  calibrateDiffuse,
  desaturateRgb,
  microGrit,
  microWear,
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

/** Stepped sedimentary bedding planes with angular shelf ledges and subtle cleavage joints. */
export const sampleStratifiedRock = (
  u: number,
  v: number,
  scale: number,
  ctx: MaterialContext,
): MaterialSample => {
  const { seed, size, colors, quantizeSteps, noiseScale } = ctx;
  const strata = Math.max(4, Math.round(scale * 1.4));
  // Subtle non-sinusoidal geological drift preserves irregular horizontal cliff bedding.
  const warp =
    (tileValueNoise(u, v, 2, 2, seed + 17) - 0.5) * 0.14 +
    (tileValueNoise(u, v, 5, 3, seed + 43) - 0.5) * 0.055;
  const sv = fract(v + warp) * strata;
  const band = wrapIdx(Math.floor(sv), strata);
  const f = fract(sv);

  // Weathered rock shelf with natural undercut crease (avoid harsh black ink stripes).
  const shelfEdge = smoothstep(0.02, 0.16, f);
  const shelfDrop = smoothstep(0.84, 0.99, f);
  const shelfMask = shelfEdge * (1 - shelfDrop * 0.55);
  const bandH = signedHash(0, band, seed + 71) * 0.16;
  const bandWarm = signedHash(0, band, seed + 109) * 0.55;

  // Sparse irregular vertical cleavage fractures (not regular masonry courses!).
  const cols = Math.max(2, Math.round(strata * 0.42));
  const jx =
    (u +
      hash2d(0, band, seed + 131) * 0.92 +
      (tileValueNoise(u, v, 3, strata, seed + 149) - 0.5) * 0.22) *
    cols;
  const jCol = wrapIdx(Math.floor(jx), cols);
  const jEdge = Math.min(fract(jx), 1 - fract(jx));
  const crackJitter = (tileValueNoise(u, v, cols * 6, strata * 3, seed + 163) - 0.5) * 0.05;
  const hasJoint = hash2d(jCol, band, seed + 193) > 0.62 ? 1 : 0;
  const jointMask = hasJoint * (1 - smoothstep(0.008, 0.036, jEdge + crackJitter));

  // Fine horizontal lamination lines + Nyquist-filtered crystalline micro-grit.
  const resScale = size >= 512 ? 2 : 1;
  const lam = tileValueNoise(
    u,
    v,
    4 * resScale,
    nyquistFreq(strata * 9 * resScale, size, 0.35),
    seed + 227,
  );
  const grit = microGrit(u, v, 42 * resScale, seed + 257, size) * noiseScale;
  const wear = microWear(u, v, seed + 347, size) * noiseScale;
  const poreFreq = nyquistFreq(88 * resScale, size, 0.36);
  const pores = tileValueNoise(u, v, poreFreq, poreFreq, seed + 307) - 0.5;
  const blockTilt = signedHash(jCol, band, seed + 281) * 0.05 * (fract(jx) - 0.5);

  const ledgeH =
    0.34 +
    shelfMask * 0.34 +
    bandH +
    blockTilt +
    (lam - 0.5) * 0.1 +
    grit * 0.045 +
    wear * 0.03 +
    pores * 0.028;
  const height = clamp01(lerp(ledgeH, 0.2 + grit * 0.025, jointMask * 0.7));

  const shadeT = clamp01(
    0.46 + bandH * 1.2 + (shelfMask - 0.5) * 0.32 + (lam - 0.5) * 0.26 + grit * 0.12 + wear * 0.06,
  );
  const base = sampleRamp(colors, shadeT, quantizeSteps);
  const bandRgb = desaturateRgb(
    shiftRgbWarmth(base, bandWarm, 1 + bandH * 0.75 - (1 - shelfEdge) * 0.16),
    0.26,
  );
  const creviceRgb = scaleRgb(colors[0]!, 0.58);
  const rgb = calibrateDiffuse(
    quantizeRgb(
      scaleRgb(mixRgb(bandRgb, creviceRgb, jointMask * 0.45), 1 + pores * 0.08),
      quantizeSteps,
    ),
    colors,
  );

  // Dry sedimentary rock is matte mineral (0.76-0.95), not glossy plastic.
  const faceR = clamp01(0.88 - shelfMask * 0.1 + grit * 0.06 + (1 - lam) * 0.05);
  const roughness = clamp01(lerp(faceR, 0.96, Math.max(jointMask * 0.75, (1 - shelfEdge) * 0.45)));
  return { height, rgb, roughness };
};

/** Angular fractured rock facets with natural bedding bias (zero cellular foam or dark mud cracks!). */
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

  // Subtle mineral fracture seams on selected plate edges (avoid Dalmatian black webs!).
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
  const grit = microGrit(u, v, 44 * resScale, seed + 229, size) * noiseScale;
  const wear = microWear(u, v, seed + 353, size) * noiseScale;
  const poreFreq = nyquistFreq(92 * resScale, size, 0.36);
  const pits = tileValueNoise(u, v, poreFreq, poreFreq, seed + 311) - 0.5;

  const rockH =
    0.36 +
    bevel * 0.25 +
    plateVar * 0.13 +
    facet +
    (strata - 0.5) * 0.16 +
    grit * 0.05 +
    wear * 0.028 +
    pits * 0.032;
  const height = clamp01(rockH - seamWeight * 0.2 - subCrack * 0.11);

  const toneT = clamp01(
    0.48 +
      bevel * 0.16 +
      plateVar * 0.22 +
      (strata - 0.5) * 0.28 +
      grit * 0.12 +
      wear * 0.06 -
      seamWeight * 0.16,
  );
  const base = sampleRamp(colors, toneT, quantizeSteps);
  const rockRgb = desaturateRgb(
    shiftRgbWarmth(base, plateWarm * 0.28, 1 + plateVar * 0.16 + pits * 0.06),
    0.26,
  );
  const creviceRgb = scaleRgb(colors[0]!, 0.82);
  const rgb = calibrateDiffuse(
    quantizeRgb(
      mixRgb(rockRgb, creviceRgb, clamp01(seamWeight * 0.26 + subCrack * 0.18)),
      quantizeSteps,
    ),
    colors,
  );

  // Dry fractured mineral stone stays convincingly matte-to-satin (0.76-0.96).
  const faceR = clamp01(0.86 - bevel * 0.09 + plateVar * 0.06 + grit * 0.06);
  const roughness = clamp01(lerp(faceR, 0.96, clamp01(seamWeight * 0.75 + subCrack * 0.45)));
  return { height, rgb, roughness };
};

/** Solid monolithic stone / concrete / fired clay with subtle bedding, hairline veins & pores. */
export const sampleMineralSurface = (
  u: number,
  v: number,
  scale: number,
  ctx: MaterialContext,
): MaterialSample => {
  const { seed, size, colors, quantizeSteps, noiseScale } = ctx;
  const freq = Math.max(4, Math.round(scale));
  const bed = (tileValueNoise(u, v, 2, freq * 2, seed + 149) - 0.5) * noiseScale;
  const grain = (tileValueNoise(u, v, freq * 2, freq * 2, seed + 53) - 0.5) * noiseScale;
  const grit = microGrit(u, v, 48, seed + 211, size) * noiseScale;
  const poreFreq = nyquistFreq(108, size, 0.38);
  const pores = (tileValueNoise(u, v, poreFreq, poreFreq, seed + 277) - 0.5) * noiseScale;
  // Sparse hairline mineral veins — zero closed Voronoi polygon grids!
  const v1 = periodicVoronoi2(
    u,
    v,
    Math.max(2, Math.round(freq * 0.5)),
    Math.max(2, Math.round(freq * 0.5)),
    0.9,
    seed + 13,
  );
  const vein = (1 - smoothstep(0.0, 0.022, v1.edge)) * (v1.cellHash > 0.72 ? 1 : 0) * noiseScale;

  const height = clamp01(
    0.5 + bed * 0.08 + grain * 0.07 + grit * 0.035 + pores * 0.03 - vein * 0.08,
  );
  const base = sampleRamp(
    colors,
    clamp01(0.48 + bed * 0.28 + grain * 0.22 + grit * 0.12 - vein * 0.12),
    quantizeSteps,
  );
  const rgb = calibrateDiffuse(
    quantizeRgb(
      scaleRgb(shiftRgbWarmth(base, grain * 0.28, 1 - vein * 0.16), 1 + pores * 0.12),
      quantizeSteps,
    ),
    colors,
  );
  const roughness = clamp01(ROUGHNESS_REF + bed * 0.08 + grit * 0.07 + vein * 0.12);
  return { height, rgb, roughness };
};
