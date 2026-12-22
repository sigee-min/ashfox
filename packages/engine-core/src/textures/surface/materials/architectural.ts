import { clamp01, lerp, smoothstep } from '@ashfox/internal-contracts';
import { hash2d } from '../../../math/noise';
import { fract, periodicFbm2 } from '../../procedural/noise';
import {
  DRY_ROUGHNESS_MAX,
  NONMETAL_ALBEDO_MAX,
  c4CanonCell,
  c4Fbm2,
  calibrateDiffuse,
  calibrateMicroRoughness,
  edgeDist,
  evalVoronoiGrid,
  finalizeRgb,
  getRampMeta,
  getVoronoiGrid,
  microHeightDelta,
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

const sandVorOut: VoronoiOut = { f1Sq: 0, f2Sq: 0, f1: 0, edge: 0, cellHash: 0, cellHash2: 0 };

/** Staggered overlapping sculpted roof shingles / barrel clay tiles with stepped shadow lips. */
export const sampleRoofTiles = (
  u: number,
  v: number,
  scale: number,
  widthPx: number,
  ctx: MaterialContext,
): MaterialSample => {
  const { seed, size, colors, quantizeSteps, noiseScale } = ctx;
  const profile = resolveBoundProfile(ctx);
  const micro = sampleMicroRelief(u, v, seed, size, profile, false);
  const cols = Math.max(2, Math.round(scale * 2));
  const rows = Math.max(2, Math.round(scale * 2));
  const y = v * rows;
  const row = wrapIdx(Math.floor(y), rows);
  const x = u * cols + (row % 2) * 0.5;
  const col = wrapIdx(Math.floor(x), cols);
  const fx = fract(x);
  const fy = fract(y);
  const ex = edgeDist(x);
  const chip = (tileNoiseInt(u, v, cols * 10, rows * 10, seed + 257) - 0.5) * 0.045 * noiseScale;
  const wX = Math.max(0.02, (widthPx * cols) / size);
  const gapX = smoothstep(0, wX, ex + chip * 0.6);
  const bevelX = smoothstep(wX, wX + 0.11, ex);

  // Overlapping shingle lip with slight edge chip & row-end overhang shadow.
  const lipEdge = Math.max(0.03, 0.095 + chip * 0.8);
  const lipMask = smoothstep(0.0, lipEdge, fy);
  const meta = getRampMeta(colors);
  const isClay = meta.isWarmClay;
  const barrel = isClay ? Math.pow(Math.sin(fx * Math.PI), 0.7) * 0.42 : 0;
  const slope = lerp(0.76, 0.26, fy) + barrel;
  const cellVar = signedHash(col, row, seed + 41);
  const cellWarm = signedHash(col, row, seed + 97);
  const tileTilt = signedHash(col, row, seed + 131) * 0.055 * (fx - 0.5);
  const agg = mineralAggregate(u, v, seed + 181, size, 26) * noiseScale;
  const cleavage = isClay
    ? 0
    : (tileNoiseInt(u, v, nyquistFreq(cols * 14, size, 0.34), rows * 3, seed + 229) - 0.5) * 0.1;

  const mask = Math.min(gapX, lipMask);
  const tileH =
    slope +
    bevelX * 0.14 +
    cellVar * 0.1 +
    tileTilt +
    agg * 0.03 +
    cleavage * 0.6 +
    microHeightDelta(micro, ctx.reliefDepthM) * noiseScale;
  const height = clamp01(lerp(0.06, tileH, mask));

  const base = sampleRamp(
    colors,
    clamp01(0.5 + (slope - 0.5) * 0.16 + agg * 0.08 + cleavage * 0.5 - (1 - lipMask) * 0.12),
    quantizeSteps,
  );
  const tileRgb = shiftRgbWarmth(base, cellWarm * (isClay ? 0.18 : 0.12), 1 + cellVar * 0.08);
  const c0 = colors[0]!;
  let sr = c0[0];
  let sg = c0[1];
  let sb = c0[2];
  if (!isClay && meta.isNaturalStone && mask < 1) {
    const moisture = periodicFbm2(u, v, 3, 3, 2, seed + 347);
    const mossWeight = (1 - mask) * smoothstep(0.5, 0.82, moisture) * 0.35;
    const mt = meta.mossTint;
    sr += (mt[0] - sr) * mossWeight;
    sg += (mt[1] - sg) * mossWeight;
    sb += (mt[2] - sb) * mossWeight;
  }
  const tm = 1 + agg * 0.05 + cleavage * 0.4;
  const rgb = finalizeRgb(
    sr + (clamp01(tileRgb[0] * tm) - sr) * mask,
    sg + (clamp01(tileRgb[1] * tm) - sg) * mask,
    sb + (clamp01(tileRgb[2] * tm) - sb) * mask,
    meta.isNeutralMultiplier,
    quantizeSteps,
  );
  const clayMod = isClay ? (0.15 - Math.max(0, barrel)) * 0.05 : 0;
  const roughness = lerp(
    DRY_ROUGHNESS_MAX,
    calibrateMicroRoughness(profile, micro.signal, (0.5 - bevelX) * 0.04 + clayMod, noiseScale),
    mask,
  );
  return { height, rgb, roughness };
};

/** Exact C4-symmetric neutral square architectural panels (concrete slabs, coping, panels). */
export const sampleSquarePanelTile = (
  u: number,
  v: number,
  scale: number,
  widthPx: number,
  ctx: MaterialContext,
): MaterialSample => {
  const { seed, size, colors, quantizeSteps, noiseScale } = ctx;
  const profile = resolveBoundProfile(ctx);
  const micro = sampleMicroRelief(u, v, seed, size, profile, true);
  const microH = microHeightDelta(micro, ctx.reliefDepthM) * noiseScale;
  const n = Math.max(1, Math.round(scale));
  const fx = u * n;
  const fy = v * n;
  const col = wrapIdx(Math.floor(fx), n);
  const row = wrapIdx(Math.floor(fy), n);
  const ex = edgeDist(fx);
  const ey = edgeDist(fy);
  const w = Math.max(0.95 / size, Math.min(0.014, (widthPx / 256) * 0.42)) * n;
  const aa = Math.max(1e-4, (0.9 * n) / size);
  const mask = Math.min(
    smoothstep(w - aa * 0.5, w + aa * 0.5, ex),
    smoothstep(w - aa * 0.5, w + aa * 0.5, ey),
  );
  const bevel = Math.min(smoothstep(w, w + 0.065, ex), smoothstep(w, w + 0.065, ey));
  const [bx, by] = c4CanonCell(col, row, n);
  const cellVar = signedHash(bx, by, seed + 41);
  const mottle = (c4Fbm2(u, v, Math.max(4, n * 3), 2, seed + 71) - 0.5) * noiseScale;
  const agg = mineralAggregate(u, v, seed + 181, size, 32, true) * noiseScale;
  const wear = microWear(u, v, seed + 269, size, true) * noiseScale;
  const height = clamp01(
    lerp(
      0.2 + microH * 0.4,
      0.54 + bevel * 0.16 + cellVar * 0.055 + mottle * 0.04 + agg * 0.03 + wear * 0.02 + microH,
      mask,
    ),
  );
  const base = sampleRamp(
    colors,
    clamp01(0.5 + (bevel - 0.5) * 0.1 + cellVar * 0.08 + mottle * 0.12 + agg * 0.1),
    quantizeSteps,
  );
  const c0 = colors[0]!;
  const gm = (1 - mask) * 0.35;
  const rgb = finalizeRgb(
    base[0] + (c0[0] - base[0]) * gm,
    base[1] + (c0[1] - base[1]) * gm,
    base[2] + (c0[2] - base[2]) * gm,
    getRampMeta(colors).isNeutralMultiplier,
    quantizeSteps,
  );
  const roughness = lerp(
    DRY_ROUGHNESS_MAX,
    calibrateMicroRoughness(profile, micro.signal, (0.5 - bevel) * 0.04, noiseScale),
    mask,
  );
  return { height, rgb, roughness };
};

/** Exact C4-symmetric sand with isotropic multi-scale mineral grains and soft quartz micro-glint. */
export const sampleSandRipples = (
  u: number,
  v: number,
  scale: number,
  ctx: MaterialContext,
): MaterialSample => {
  const { seed, size, colors, quantizeSteps, noiseScale } = ctx;
  const profile = resolveBoundProfile(ctx);
  const micro = sampleMicroRelief(u, v, seed, size, profile, true);
  const baseFreq = Math.max(2, Math.round(scale * 0.75));
  const hollow = tileNoiseInt(u, v, baseFreq, baseFreq, seed + 19, true);
  const meso = tileNoiseInt(u, v, baseFreq * 2 + 1, baseFreq * 2 + 1, seed + 53, true);
  const fineFreq = nyquistFreq(Math.max(12, baseFreq * 4), size, 0.28);
  const cluster = tileNoiseInt(u, v, fineFreq, fineFreq, seed + 89, true);
  const grainCells = nyquistFreq(24, size, 0.24);
  evalVoronoiGrid(
    u,
    v,
    getVoronoiGrid(grainCells, grainCells, 0.92, seed + 131, true),
    sandVorOut,
    true,
  );
  const grains = sandVorOut;
  const grainBump = (1 - smoothstep(0.0, 0.55, grains.f1)) * (0.45 + 0.55 * grains.cellHash);

  // Band-limited isotropic C4 quartz fleck sparkle at ~2px scale (no blocky 8px squares at 512px).
  const sparkN = Math.max(32, Math.min(size, Math.floor(size * 0.42)));
  const [csx, csy] = c4CanonCell(
    wrapIdx(Math.floor(u * sparkN), sparkN),
    wrapIdx(Math.floor(v * sparkN), sparkN),
    sparkN,
  );
  const sparkle = hash2d(csx, csy, seed + 307);
  const glint = sparkle > 0.972 ? 0.09 : 0;

  const macroMix = hollow * 0.46 + meso * 0.34 + cluster * 0.2;
  const height = clamp01(
    0.32 +
      macroMix * 0.34 +
      grainBump * 0.08 +
      microHeightDelta(micro, ctx.reliefDepthM) * noiseScale,
  );
  const base = sampleRamp(
    colors,
    clamp01(0.46 + macroMix * 0.14 + (grainBump - 0.35) * 0.04 + micro.signal * 0.01),
    quantizeSteps,
  );
  const warmVar = (grains.cellHash2 - 0.5) * 0.04 + (cluster - 0.5) * 0.04;
  const shifted = shiftRgbWarmth(base, warmVar, 0.99 + macroMix * 0.02 + glint * 0.25);
  const rgb =
    quantizeSteps === 0
      ? calibrateDiffuse(shifted, colors, NONMETAL_ALBEDO_MAX)
      : finalizeRgb(
          shifted[0],
          shifted[1],
          shifted[2],
          getRampMeta(colors).isNeutralMultiplier,
          quantizeSteps,
          NONMETAL_ALBEDO_MAX,
        );
  const roughness = calibrateMicroRoughness(
    profile,
    micro.signal,
    (0.5 - macroMix) * 0.03,
    noiseScale,
  );
  return { height, rgb, roughness };
};

/** Deeply furrowed elongated vertical fibrous tree bark ridges (zero Voronoi polygon webs). */
export const sampleBarkPlates = (
  u: number,
  v: number,
  scale: number,
  ctx: MaterialContext,
): MaterialSample => {
  const { seed, size, colors, quantizeSteps, noiseScale } = ctx;
  const profile = resolveBoundProfile(ctx);
  const micro = sampleMicroRelief(u, v, seed, size, profile, false);
  const microH = microHeightDelta(micro, ctx.reliefDepthM) * noiseScale;
  const fCol = Math.max(10, Math.round(scale * 3.2));
  const fRow = Math.max(2, Math.round(scale * 0.55));
  const warp =
    (periodicFbm2(u, v, Math.max(4, Math.round(scale)), fRow * 2, 2, seed + 17) - 0.5) * 0.045;
  const wu = fract(u + warp);
  const furrowA = tileNoiseInt(wu, v, fCol, fRow, seed + 41);
  const furrowB = tileNoiseInt(wu, v, nyquistFreq(fCol * 2.2, size, 0.3), fRow * 2, seed + 89);
  const fiber = tileNoiseInt(
    wu,
    v,
    nyquistFreq(fCol * 4.5, size, 0.38),
    nyquistFreq(fRow * 5, size, 0.28),
    seed + 137,
  );
  const flake = tileNoiseInt(
    u,
    v,
    nyquistFreq(fCol * 1.4, size, 0.24),
    nyquistFreq(fRow * 6, size, 0.28),
    seed + 193,
  );
  const agg = mineralAggregate(u, v, seed + 223, size, 32) * noiseScale;

  const ridgeShape = furrowA * 0.56 + furrowB * 0.44;
  // Tighter, crisper furrows with textured bark crevices (no wide flat dark valleys).
  const ridgeMask = smoothstep(0.18, 0.52, ridgeShape);
  const subRidge = tileNoiseInt(
    wu,
    v,
    nyquistFreq(fCol * 3.1, size, 0.34),
    nyquistFreq(fRow * 4, size, 0.28),
    seed + 263,
  );
  const ridgeH =
    0.26 + ridgeMask * 0.46 + (fiber - 0.5) * 0.18 + (flake - 0.5) * 0.12 + agg * 0.03 + microH;
  const furrowFloor = 0.05 + subRidge * 0.14 + microH * 0.5;
  const height = clamp01(lerp(furrowFloor, ridgeH, ridgeMask));

  // Restrained low-contrast bark plates; furrow relief lives in height/normal/AO.
  const base = sampleRamp(
    colors,
    clamp01(0.42 + ridgeMask * 0.24 + (fiber - 0.5) * 0.12 + (flake - 0.5) * 0.08),
    quantizeSteps,
  );
  const meta = getRampMeta(colors);
  const c0 = colors[0]!;
  const fm = 0.92 + subRidge * 0.08;
  let fr = clamp01(c0[0] * fm);
  let fg = clamp01(c0[1] * fm);
  let fb = clamp01(c0[2] * fm);
  if (meta.isNaturalStone && ridgeMask < 1) {
    const moisture = periodicFbm2(u, v, 3, 2, 2, seed + 307);
    const mossWeight = (1 - ridgeMask) * smoothstep(0.55, 0.85, moisture) * 0.28;
    const mt = meta.mossTint;
    fr += (mt[0] - fr) * mossWeight;
    fg += (mt[1] - fg) * mossWeight;
    fb += (mt[2] - fb) * mossWeight;
  }
  const bm = 0.95 + fiber * 0.08 + agg * 0.04;
  const rgb = finalizeRgb(
    fr + (clamp01(base[0] * bm) - fr) * ridgeMask,
    fg + (clamp01(base[1] * bm) - fg) * ridgeMask,
    fb + (clamp01(base[2] * bm) - fb) * ridgeMask,
    meta.isNeutralMultiplier,
    quantizeSteps,
  );
  const roughness = lerp(
    DRY_ROUGHNESS_MAX,
    calibrateMicroRoughness(profile, micro.signal, (0.5 - fiber) * 0.04, noiseScale),
    ridgeMask,
  );
  return { height, rgb, roughness };
};

/** Bundled oriented fibers for thatch, cloth, and raw timber grain. */
export const sampleFiberBundles = (
  u: number,
  v: number,
  scale: number,
  ctx: MaterialContext,
): MaterialSample => {
  const { seed, size, colors, quantizeSteps, noiseScale } = ctx;
  const profile = resolveBoundProfile(ctx);
  const micro = sampleMicroRelief(u, v, seed, size, profile, false);
  const f = nyquistFreq(Math.max(6, Math.round(scale * 6)), size, 0.36);
  const strand = tileNoiseInt(u, v, f, Math.max(2, Math.round(scale)), seed);
  const fine = tileNoiseInt(
    u,
    v,
    nyquistFreq(f * 1.8, size, 0.42),
    nyquistFreq(Math.max(3, Math.round(scale * 2)), size, 0.3),
    seed + 79,
  );
  const groove = smoothstep(0.18, 0.82, strand);
  const height = clamp01(
    0.2 +
      groove * 0.48 +
      (fine - 0.5) * 0.14 +
      microHeightDelta(micro, ctx.reliefDepthM) * noiseScale,
  );
  const base = sampleRamp(colors, clamp01(0.4 + groove * 0.26 + (fine - 0.5) * 0.1), quantizeSteps);
  const bm = 0.94 + groove * 0.1;
  const rgb = finalizeRgb(
    clamp01(base[0] * bm),
    clamp01(base[1] * bm),
    clamp01(base[2] * bm),
    getRampMeta(colors).isNeutralMultiplier,
    quantizeSteps,
  );
  const roughness = calibrateMicroRoughness(
    profile,
    micro.signal,
    (0.5 - groove) * 0.04,
    noiseScale,
  );
  return { height, rgb, roughness };
};

/** Crisp carved architectural ashlar / coffered molding frame with mortar/groove contrast. */
export const sampleBevelFramePbr = (
  u: number,
  v: number,
  border: number,
  recess: number,
  grooveWidthUv: number,
  jointDepth: number,
  scale: number,
  ctx: MaterialContext,
): MaterialSample => {
  const { seed, size, colors, quantizeSteps, noiseScale } = ctx;
  const dx = Math.min(fract(u), 1 - fract(u));
  const dy = Math.min(fract(v), 1 - fract(v));
  const d = Math.min(dx, dy);
  const gw = Math.max(0.006, grooveWidthUv);
  const outerBevel = Math.min(border * 0.32, 0.048);
  const innerBevel = Math.min(border * 0.34, 0.05);
  const outerRise = smoothstep(gw * 0.3, outerBevel, d);
  const innerDrop = smoothstep(border - innerBevel, border, d);
  const innerBase = Math.max(0.2, 0.52 - recess * 0.55);
  let h = lerp(0.12, 0.88, outerRise) * (1 - innerDrop) + innerBase * innerDrop;
  const inFrame = d > outerBevel * 0.5 && d < border - gw * 0.5 ? 1 : 0;
  const miter = inFrame * (1 - smoothstep(0, gw * 1.1, Math.abs(dx - dy)));
  const frameGroove = 1 - smoothstep(0, gw * 1.35, Math.abs(d - border));
  h -= miter * jointDepth * 0.26 + frameGroove * jointDepth * 0.34;
  let grooveMask = Math.max(miter, frameGroove);
  if (scale >= 2) {
    const innerD = border + Math.min(0.11, (0.5 - border) * 0.34);
    const innerGroove = 1 - smoothstep(0, gw * 1.15, Math.abs(d - innerD));
    h -= innerGroove * jointDepth * 0.28;
    grooveMask = Math.max(grooveMask, innerGroove);
    if (d > innerD) h -= 0.06 * smoothstep(innerD, innerD + gw * 1.5, d);
  }
  const profile = resolveBoundProfile(ctx);
  const micro = sampleMicroRelief(u, v, seed, size, profile, true);
  const wear = microWear(u, v, seed + 269, size, true) * noiseScale;
  const height = clamp01(h + microHeightDelta(micro, ctx.reliefDepthM) * noiseScale + wear * 0.015);
  const bevelEdge = clamp01(
    1 - Math.abs(outerRise - 0.5) * 2.5 + 1 - Math.abs(innerDrop - 0.5) * 2.5,
  );
  const base = sampleRamp(
    colors,
    clamp01(0.42 + height * 0.24 + micro.signal * 0.02 + wear * 0.03),
    quantizeSteps,
  );
  const bm = 0.96 + bevelEdge * 0.06 + micro.signal * 0.012;
  const c0 = colors[0]!;
  const gm = grooveMask * 0.55;
  const rgb = finalizeRgb(
    clamp01(base[0] * bm) + (c0[0] - clamp01(base[0] * bm)) * gm,
    clamp01(base[1] * bm) + (c0[1] - clamp01(base[1] * bm)) * gm,
    clamp01(base[2] * bm) + (c0[2] - clamp01(base[2] * bm)) * gm,
    getRampMeta(colors).isNeutralMultiplier,
    quantizeSteps,
  );
  const roughness = lerp(
    calibrateMicroRoughness(profile, micro.signal, (0.5 - bevelEdge) * 0.04, noiseScale),
    DRY_ROUGHNESS_MAX,
    grooveMask,
  );
  return { height, rgb, roughness };
};
