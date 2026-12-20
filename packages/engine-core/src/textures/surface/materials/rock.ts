import { clamp01, lerp, smoothstep } from '@ashfox/internal-contracts';
import { hash2d } from '../../../math/noise';
import { fract, mixRgb, periodicVoronoi2 } from '../../procedural/noise';
import {
  ROUGHNESS_REF,
  microGrit,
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
  const { seed, colors, quantizeSteps, noiseScale } = ctx;
  const strata = Math.max(4, Math.round(scale * 1.4));
  // Subtle non-sinusoidal geological drift preserves irregular horizontal cliff bedding.
  const warp =
    (tileValueNoise(u, v, 2, 2, seed + 17) - 0.5) * 0.14 +
    (tileValueNoise(u, v, 5, 3, seed + 43) - 0.5) * 0.055;
  const sv = fract(v + warp) * strata;
  const band = wrapIdx(Math.floor(sv), strata);
  const f = fract(sv);

  // Crisp stepped rock shelf with weathered undercut crease.
  const shelfEdge = smoothstep(0.02, 0.15, f);
  const shelfDrop = smoothstep(0.84, 0.99, f);
  const shelfMask = shelfEdge * (1 - shelfDrop * 0.65);
  const bandH = signedHash(0, band, seed + 71) * 0.2;
  const bandWarm = signedHash(0, band, seed + 109) * 0.6;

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
  const hasJoint = hash2d(jCol, band, seed + 193) > 0.58 ? 1 : 0;
  const jointMask = hasJoint * (1 - smoothstep(0.006, 0.032, jEdge + crackJitter));

  // Fine horizontal lamination lines + crystalline micro-grit.
  const lam = tileValueNoise(u, v, 4, strata * 9, seed + 227);
  const grit = microGrit(u, v, 42, seed + 257) * noiseScale;
  const pores = tileValueNoise(u, v, 88, 88, seed + 307) - 0.5;
  const blockTilt = signedHash(jCol, band, seed + 281) * 0.06 * (fract(jx) - 0.5);

  const ledgeH =
    0.28 + shelfMask * 0.42 + bandH + blockTilt + (lam - 0.5) * 0.11 + grit * 0.045 + pores * 0.03;
  const height = clamp01(lerp(ledgeH, 0.14 + grit * 0.025, jointMask * 0.8));

  const shadeT = clamp01(
    0.46 + bandH * 1.4 + (shelfMask - 0.5) * 0.36 + (lam - 0.5) * 0.3 + grit * 0.12,
  );
  const base = sampleRamp(colors, shadeT, quantizeSteps);
  const bandRgb = shiftRgbWarmth(base, bandWarm, 1 + bandH * 0.9 - (1 - shelfEdge) * 0.2);
  const creviceRgb = scaleRgb(colors[0]!, 0.56);
  const rgb = quantizeRgb(
    scaleRgb(mixRgb(bandRgb, creviceRgb, jointMask * 0.62), 1 + pores * 0.09),
    quantizeSteps,
  );

  const faceR = clamp01(0.76 - shelfMask * 0.16 + grit * 0.07 + (1 - lam) * 0.06);
  const roughness = clamp01(lerp(faceR, 0.94, Math.max(jointMask * 0.85, (1 - shelfEdge) * 0.5)));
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
  const { seed, colors, quantizeSteps, noiseScale } = ctx;
  const cells = Math.max(3, Math.round(scale));
  const wx = (tileValueNoise(u, v, cells * 2, cells * 2, seed + 19) - 0.5) * 0.06;
  const wy = (tileValueNoise(u, v, cells * 2, cells * 2, seed + 47) - 0.5) * 0.06;
  const wu = fract(u + wx);
  const wv = fract(v + wy);

  const primary = periodicVoronoi2(wu, wv, cells, cells, 0.86, seed);
  const secondary = periodicVoronoi2(wu, wv, cells * 2, cells * 2, 0.9, seed + 139);
  const strata = tileValueNoise(u, v, 3, cells * 3, seed + 191);

  // Subtle sharp fracture seams only on selected strong plate edges (no uniform dark grid).
  const isStrongSeam = primary.cellHash > 0.32 ? 1 : 0.35;
  const edgeMask = smoothstep(0.008, 0.045 + crackBoost * 0.02, primary.edge);
  const seamWeight = (1 - edgeMask) * isStrongSeam;
  const bevel = Math.pow(smoothstep(0.01, 0.22, primary.edge), 0.75);
  const subCrack =
    (1 - smoothstep(0.006, 0.032, secondary.edge)) * (secondary.cellHash > 0.62 ? 0.42 : 0);

  const plateVar = primary.cellHash * 2 - 1;
  const plateWarm = primary.cellHash2 * 2 - 1;
  const facet = (Math.floor(primary.cellHash * 4) / 4 - 0.375) * 0.26;
  const grit = microGrit(u, v, 44, seed + 229) * noiseScale;
  const pits = tileValueNoise(u, v, 92, 92, seed + 311) - 0.5;

  const rockH =
    0.34 +
    bevel * 0.26 +
    plateVar * 0.14 +
    facet +
    (strata - 0.5) * 0.18 +
    grit * 0.05 +
    pits * 0.035;
  const height = clamp01(rockH - seamWeight * 0.22 - subCrack * 0.14);

  const toneT = clamp01(
    0.48 + bevel * 0.18 + plateVar * 0.24 + (strata - 0.5) * 0.32 + grit * 0.12 - seamWeight * 0.22,
  );
  const base = sampleRamp(colors, toneT, quantizeSteps);
  const rockRgb = shiftRgbWarmth(base, plateWarm * 0.36, 1 + plateVar * 0.18 + pits * 0.09);
  const creviceRgb = scaleRgb(colors[0]!, 0.58);
  const rgb = quantizeRgb(
    mixRgb(rockRgb, creviceRgb, clamp01(seamWeight * 0.58 + subCrack * 0.4)),
    quantizeSteps,
  );

  const faceR = clamp01(0.72 - bevel * 0.12 + plateVar * 0.08 + grit * 0.08);
  const roughness = clamp01(lerp(faceR, 0.94, clamp01(seamWeight * 0.8 + subCrack * 0.5)));
  return { height, rgb, roughness };
};

/** Solid monolithic stone / concrete / fired clay with subtle bedding, hairline veins & pores. */
export const sampleMineralSurface = (
  u: number,
  v: number,
  scale: number,
  ctx: MaterialContext,
): MaterialSample => {
  const { seed, colors, quantizeSteps, noiseScale } = ctx;
  const freq = Math.max(4, Math.round(scale));
  const bed = (tileValueNoise(u, v, 2, freq * 2, seed + 149) - 0.5) * noiseScale;
  const grain = (tileValueNoise(u, v, freq * 2, freq * 2, seed + 53) - 0.5) * noiseScale;
  const grit = microGrit(u, v, 48, seed + 211) * noiseScale;
  const pores = (tileValueNoise(u, v, 108, 108, seed + 277) - 0.5) * noiseScale;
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
    0.46 + bed * 0.14 + grain * 0.12 + grit * 0.06 + pores * 0.055 - vein * 0.14,
  );
  const base = sampleRamp(
    colors,
    clamp01(0.48 + bed * 0.34 + grain * 0.28 + grit * 0.14 - vein * 0.18),
    quantizeSteps,
  );
  const rgb = quantizeRgb(
    scaleRgb(shiftRgbWarmth(base, grain * 0.28, 1 - vein * 0.16), 1 + pores * 0.12),
    quantizeSteps,
  );
  const roughness = clamp01(ROUGHNESS_REF + bed * 0.1 + grit * 0.09 + vein * 0.14);
  return { height, rgb, roughness };
};
