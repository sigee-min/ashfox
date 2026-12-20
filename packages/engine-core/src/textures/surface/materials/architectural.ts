import { clamp01, lerp, smoothstep } from '@ashfox/internal-contracts';
import { hash2d } from '../../../math/noise';
import { fract, mixRgb, periodicVoronoi2 } from '../../procedural/noise';
import {
  edgeDist,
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
  const grit = microGrit(u, v, 40, seed + 181) * noiseScale;

  const tileH = slope + bevelX * 0.14 + cellVar * 0.09 + grit * 0.03;
  const height = clamp01(lerp(0.1, tileH, Math.min(gapX, lipMask)));

  const base = sampleRamp(
    colors,
    clamp01(0.45 + slope * 0.35 + grit * 0.12 - (1 - lipMask) * 0.25),
    quantizeSteps,
  );
  const tileRgb = shiftRgbWarmth(base, cellWarm * 0.45, 1 + cellVar * 0.22);
  const seamRgb = scaleRgb(colors[0]!, 0.35);
  const rgb = quantizeRgb(mixRgb(seamRgb, tileRgb, Math.min(gapX, lipMask)), quantizeSteps);
  const roughness = clamp01(
    lerp(0.95, 0.66 - bevelX * 0.12 + grit * 0.06, Math.min(gapX, lipMask)),
  );
  return { height, rgb, roughness };
};

/** Sharp asymmetric wind-sculpted sand ripples with quartz micro-grain sparkle. */
export const sampleSandRipples = (
  u: number,
  v: number,
  scale: number,
  ctx: MaterialContext,
): MaterialSample => {
  const { seed, colors, quantizeSteps, noiseScale } = ctx;
  const ridges = Math.max(4, Math.round(scale * 2));
  const warp = (tileValueNoise(u, v, 2, ridges, seed + 19) - 0.5) * 0.35;
  const phase = fract(v * ridges + warp);
  // Asymmetric triangle-wave crest: gentle windward rise, steep leeward slip-face.
  const crest = phase < 0.72 ? phase / 0.72 : 1 - (phase - 0.72) / 0.28;
  const sharpCrest = Math.pow(crest, 0.85);
  const sparkle = hash2d(
    wrapIdx(Math.floor(u * 256), 256),
    wrapIdx(Math.floor(v * 256), 256),
    seed + 307,
  );
  const grit = microGrit(u, v, 64, seed + 149) * noiseScale;

  const height = clamp01(0.18 + sharpCrest * 0.62 + grit * 0.07);
  const base = sampleRamp(colors, clamp01(0.28 + sharpCrest * 0.52 + grit * 0.1), quantizeSteps);
  const glint = sparkle > 0.965 ? 0.14 : 0;
  const rgb = quantizeRgb(scaleRgb(base, 0.92 + sharpCrest * 0.18 + glint), quantizeSteps);
  const roughness = clamp01(sparkle > 0.96 ? 0.28 : 0.86 - sharpCrest * 0.08 + grit * 0.05);
  return { height, rgb, roughness };
};

/** Deeply fissured elongated vertical tree bark plates with rough ridges and knot collar. */
export const sampleBarkPlates = (
  u: number,
  v: number,
  scale: number,
  ctx: MaterialContext,
): MaterialSample => {
  const { seed, colors, quantizeSteps, noiseScale } = ctx;
  const cols = Math.max(8, Math.round(scale * 2.4));
  const rows = Math.max(2, Math.round(scale * 0.55));
  const wx = (tileValueNoise(u, v, cols * 2, rows * 4, seed + 17) - 0.5) * 0.032;
  const plates = periodicVoronoi2(fract(u + wx), v, cols, rows, 0.78, seed);
  const fissure = smoothstep(0.02, 0.11 + plates.cellHash * 0.06, plates.edge);
  const fibers = tileValueNoise(u, v, cols * 5, rows * 2, seed + 109);
  const fineStreak = tileValueNoise(u, v, cols * 9, rows * 3, seed + 173);
  const grit = microGrit(u, v, 44, seed + 223) * noiseScale;

  const ridgeH =
    0.28 + fissure * 0.44 + (fibers - 0.5) * 0.16 + (fineStreak - 0.5) * 0.1 + grit * 0.035;
  const height = clamp01(lerp(0.05, ridgeH, fissure));
  const base = sampleRamp(
    colors,
    clamp01(0.18 + fissure * 0.54 + (fibers - 0.5) * 0.28),
    quantizeSteps,
  );
  const rgb = quantizeRgb(mixRgb(scaleRgb(colors[0]!, 0.3), base, fissure), quantizeSteps);
  const roughness = clamp01(lerp(0.96, 0.84 - fibers * 0.14, fissure));
  return { height, rgb, roughness };
};

/** Bundled oriented fibers for thatch, cloth, and raw timber grain. */
export const sampleFiberBundles = (
  u: number,
  v: number,
  scale: number,
  ctx: MaterialContext,
): MaterialSample => {
  const { seed, colors, quantizeSteps, noiseScale } = ctx;
  const f = Math.max(6, Math.round(scale * 6));
  const strand = tileValueNoise(u, v, f, Math.max(2, Math.round(scale)), seed);
  const fine = tileValueNoise(u, v, f * 2, Math.max(3, Math.round(scale * 2)), seed + 79);
  const groove = smoothstep(0.18, 0.82, strand);
  const grit = microGrit(u, v, 48, seed + 157) * noiseScale;
  const height = clamp01(0.2 + groove * 0.48 + (fine - 0.5) * 0.18 + grit * 0.05);
  const base = sampleRamp(
    colors,
    clamp01(0.26 + groove * 0.54 + (fine - 0.5) * 0.2),
    quantizeSteps,
  );
  const rgb = quantizeRgb(scaleRgb(base, 0.82 + groove * 0.32), quantizeSteps);
  const roughness = clamp01(0.92 - groove * 0.22 + grit * 0.05);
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
  const { seed, colors, quantizeSteps, noiseScale } = ctx;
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
  const chisel = tileValueNoise(u, v, 36, 12, seed + 67) - 0.5;
  const grit = microGrit(u, v, 42, seed + 193) * noiseScale;
  const height = clamp01(h + chisel * 0.032 + grit * 0.025);
  const bevelEdge = clamp01(
    1 - Math.abs(outerRise - 0.5) * 2.5 + 1 - Math.abs(innerDrop - 0.5) * 2.5,
  );
  const base = sampleRamp(colors, clamp01(0.3 + height * 0.62 + grit * 0.1), quantizeSteps);
  const rgb = quantizeRgb(
    mixRgb(
      scaleRgb(base, 0.92 + bevelEdge * 0.1 + chisel * 0.08),
      scaleRgb(colors[0]!, 0.36),
      grooveMask * 0.8,
    ),
    quantizeSteps,
  );
  const roughness = clamp01(lerp(0.72 - bevelEdge * 0.14 + grit * 0.06, 0.94, grooveMask));
  return { height, rgb, roughness };
};
