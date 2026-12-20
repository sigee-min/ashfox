import { clamp01, lerp, smoothstep } from '@ashfox/internal-contracts';
import { hash2d } from '../../../math/noise';
import { fract, mixRgb, periodicVoronoi2 } from '../../procedural/noise';
import {
  calibrateDiffuse,
  desaturateRgb,
  edgeDist,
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

/** Staggered overlapping beveled roof shingles / ceramic tiles with stepped shadow lips. */
export const sampleRoofTiles = (
  u: number,
  v: number,
  scale: number,
  widthPx: number,
  ctx: MaterialContext,
): MaterialSample => {
  const { seed, size, colors, quantizeSteps, noiseScale } = ctx;
  const cols = Math.max(2, Math.round(scale * 2));
  const rows = Math.max(2, Math.round(scale * 2));
  const y = v * rows;
  const row = wrapIdx(Math.floor(y), rows);
  const x = u * cols + (row % 2) * 0.5;
  const col = wrapIdx(Math.floor(x), cols);
  const fy = fract(y);
  const ex = edgeDist(x);
  const wX = Math.max(0.018, (widthPx * cols) / size);
  const gapX = smoothstep(0, wX, ex);
  const bevelX = smoothstep(wX, wX + 0.1, ex);

  // Overlapping sloped shingle profile: high at lower lip, sharp drop to next row underneath.
  const lipMask = smoothstep(0.0, 0.08, fy);
  const slope = lerp(0.72, 0.34, fy);
  const cellVar = signedHash(col, row, seed + 41);
  const cellWarm = signedHash(col, row, seed + 97);
  const grit = microGrit(u, v, 40, seed + 181, size) * noiseScale;

  const tileH = slope + bevelX * 0.14 + cellVar * 0.09 + grit * 0.03;
  const height = clamp01(lerp(0.1, tileH, Math.min(gapX, lipMask)));

  const base = sampleRamp(
    colors,
    clamp01(0.45 + slope * 0.35 + grit * 0.12 - (1 - lipMask) * 0.25),
    quantizeSteps,
  );
  const tileRgb = shiftRgbWarmth(base, cellWarm * 0.45, 1 + cellVar * 0.22);
  const seamRgb = scaleRgb(colors[0]!, 0.35);
  const rgb = calibrateDiffuse(
    quantizeRgb(mixRgb(seamRgb, tileRgb, Math.min(gapX, lipMask)), quantizeSteps),
    colors,
  );
  const roughness = clamp01(
    lerp(0.95, 0.72 - bevelX * 0.14 + grit * 0.06, Math.min(gapX, lipMask)),
  );
  return { height, rgb, roughness };
};

/** Isotropic wind-settled sand with multi-scale mineral grains and soft quartz micro-glint. */
export const sampleSandRipples = (
  u: number,
  v: number,
  scale: number,
  ctx: MaterialContext,
): MaterialSample => {
  const { seed, size, colors, quantizeSteps, noiseScale } = ctx;
  // Strictly equal X/Y periodic frequencies keep the angular spectrum isotropic across rotations.
  const baseFreq = Math.max(2, Math.round(scale * 0.75));
  const hollow = tileValueNoise(u, v, baseFreq, baseFreq, seed + 19);
  const meso = tileValueNoise(u, v, baseFreq * 2 + 1, baseFreq * 2 + 1, seed + 53);
  const fineFreq = nyquistFreq(Math.max(12, baseFreq * 4), size, 0.28);
  const cluster = tileValueNoise(u, v, fineFreq, fineFreq, seed + 89);
  const grainCells = nyquistFreq(24, size, 0.24);
  const grains = periodicVoronoi2(u, v, grainCells, grainCells, 0.92, seed + 131);
  const grainBump = (1 - smoothstep(0.0, 0.55, grains.f1)) * (0.45 + 0.55 * grains.cellHash);
  const grit = microGrit(u, v, 38, seed + 149, size) * noiseScale;

  // Band-limited quartz fleck sparkle sampled on an isotropic grid below Nyquist.
  const sparkN = Math.max(16, Math.min(64, Math.floor(size * 0.5)));
  const sparkle = hash2d(
    wrapIdx(Math.floor(u * sparkN), sparkN),
    wrapIdx(Math.floor(v * sparkN), sparkN),
    seed + 307,
  );
  const glint = sparkle > 0.972 ? 0.09 : 0;

  const macroMix = hollow * 0.46 + meso * 0.34 + cluster * 0.2;
  const height = clamp01(0.32 + macroMix * 0.34 + grainBump * 0.08 + grit * 0.035);
  const base = sampleRamp(
    colors,
    clamp01(0.28 + macroMix * 0.52 + (grainBump - 0.35) * 0.12 + grit * 0.05),
    quantizeSteps,
  );
  const warmVar = (grains.cellHash2 - 0.5) * 0.14 + (cluster - 0.5) * 0.12;
  const rgb = calibrateDiffuse(
    quantizeRgb(shiftRgbWarmth(base, warmVar, 0.94 + macroMix * 0.12 + glint), quantizeSteps),
    colors,
    0.58,
  );
  const roughness = clamp01(sparkle > 0.975 ? 0.56 : 0.9 - macroMix * 0.05 + grit * 0.03);
  return { height, rgb, roughness };
};

/** Deeply fissured elongated vertical tree bark plates with rough ridges and knot collar. */
export const sampleBarkPlates = (
  u: number,
  v: number,
  scale: number,
  ctx: MaterialContext,
): MaterialSample => {
  const { seed, size, colors, quantizeSteps, noiseScale } = ctx;
  const cols = Math.max(8, Math.round(scale * 2.4));
  const rows = Math.max(2, Math.round(scale * 0.55));
  const wx = (tileValueNoise(u, v, cols * 2, rows * 4, seed + 17) - 0.5) * 0.032;
  const plates = periodicVoronoi2(fract(u + wx), v, cols, rows, 0.78, seed);
  const fissure = smoothstep(0.02, 0.11 + plates.cellHash * 0.06, plates.edge);
  const fibers = tileValueNoise(u, v, nyquistFreq(cols * 5, size, 0.35), rows * 2, seed + 109);
  const fineStreak = tileValueNoise(
    u,
    v,
    nyquistFreq(cols * 9, size, 0.42),
    nyquistFreq(rows * 3, size, 0.35),
    seed + 173,
  );
  const grit = microGrit(u, v, 44, seed + 223, size) * noiseScale;

  const ridgeH =
    0.28 + fissure * 0.44 + (fibers - 0.5) * 0.16 + (fineStreak - 0.5) * 0.1 + grit * 0.035;
  const height = clamp01(lerp(0.05, ridgeH, fissure));
  const base = sampleRamp(
    colors,
    clamp01(0.18 + fissure * 0.54 + (fibers - 0.5) * 0.28),
    quantizeSteps,
  );
  const rgb = calibrateDiffuse(
    quantizeRgb(mixRgb(scaleRgb(colors[0]!, 0.32), base, fissure), quantizeSteps),
    colors,
  );
  const roughness = clamp01(lerp(0.96, 0.86 - fibers * 0.12, fissure));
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
  const f = nyquistFreq(Math.max(6, Math.round(scale * 6)), size, 0.3);
  const strand = tileValueNoise(u, v, f, Math.max(2, Math.round(scale)), seed);
  const fine = tileValueNoise(
    u,
    v,
    nyquistFreq(f * 2, size, 0.42),
    nyquistFreq(Math.max(3, Math.round(scale * 2)), size, 0.3),
    seed + 79,
  );
  const groove = smoothstep(0.18, 0.82, strand);
  const grit = microGrit(u, v, 48, seed + 157, size) * noiseScale;
  const height = clamp01(0.2 + groove * 0.48 + (fine - 0.5) * 0.18 + grit * 0.05);
  const base = sampleRamp(
    colors,
    clamp01(0.26 + groove * 0.54 + (fine - 0.5) * 0.2),
    quantizeSteps,
  );
  const rgb = calibrateDiffuse(
    quantizeRgb(scaleRgb(base, 0.82 + groove * 0.32), quantizeSteps),
    colors,
  );
  const roughness = clamp01(0.93 - groove * 0.18 + grit * 0.05);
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
  const resScale = size >= 512 ? 2 : 1;
  const chisel =
    tileValueNoise(u, v, nyquistFreq(36 * resScale, size, 0.32), 12 * resScale, seed + 67) - 0.5;
  const grit = microGrit(u, v, 42 * resScale, seed + 193, size) * noiseScale;
  const wear = microWear(u, v, seed + 269, size) * noiseScale;
  const height = clamp01(h + chisel * 0.032 + grit * 0.025 + wear * 0.02);
  const bevelEdge = clamp01(
    1 - Math.abs(outerRise - 0.5) * 2.5 + 1 - Math.abs(innerDrop - 0.5) * 2.5,
  );
  const base = desaturateRgb(
    sampleRamp(colors, clamp01(0.3 + height * 0.62 + grit * 0.1 + wear * 0.05), quantizeSteps),
    0.22,
  );
  const rgb = calibrateDiffuse(
    quantizeRgb(
      mixRgb(
        scaleRgb(base, 0.92 + bevelEdge * 0.12 + chisel * 0.08),
        scaleRgb(colors[0]!, 0.36),
        grooveMask * 0.8,
      ),
      quantizeSteps,
    ),
    colors,
  );
  const roughness = clamp01(lerp(0.76 - bevelEdge * 0.18 + grit * 0.05, 0.95, grooveMask));
  return { height, rgb, roughness };
};
