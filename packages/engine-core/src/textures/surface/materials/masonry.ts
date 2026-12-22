import { clamp01, lerp, smoothstep } from '@ashfox/internal-contracts';
import type { LinearTriple } from '../../procedural/contract';
import { fract } from '../../procedural/noise';
import {
  DRY_ROUGHNESS_MAX,
  c4CanonCell,
  calibrateMicroRoughness,
  clampDryRoughness,
  evalVoronoiGrid,
  finalizeRgb,
  getRampMeta,
  getVoronoiGrid,
  microSignalHeightDelta,
  microWear,
  mineralAggregate,
  resolveBoundProfile,
  rgbLuma,
  sampleMicroRelief,
  sampleRamp,
  shiftRgbWarmth,
  signedHash,
  wrapIdx,
  type MaterialContext,
  type MaterialSample,
  type VoronoiOut,
} from './shared';

const masonryVor1: VoronoiOut = { f1Sq: 0, f2Sq: 0, f1: 0, edge: 0, cellHash: 0, cellHash2: 0 };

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
  const dark = colors[0]!;
  const mid = colors[Math.floor(colors.length / 2)]!;
  // Stay within the masonry low-contrast value group; recess depth lives in height/normal/AO.
  if (isCobble) {
    const luma = rgbLuma(dark);
    return [Math.max(dark[0], luma), Math.max(dark[1], luma), Math.max(dark[2], luma)];
  }
  if (getRampMeta(colors).isWarmClay) {
    const luma = rgbLuma(mid);
    return [luma, luma, luma];
  }
  return [dark[0], dark[1], dark[2]];
};

/** Exact C4-symmetric rounded interlocking cobblestones (ref1 wet contrast, zero streaks). */
const sampleCobbleTile = (
  u: number,
  v: number,
  p: MasonryParams,
  ctx: MaterialContext,
): MaterialSample => {
  const { seed, size, colors, quantizeSteps, noiseScale } = ctx;
  const profile = resolveBoundProfile(ctx);
  const microSignal = sampleMicroRelief(u, v, seed, size, profile, true);
  const microH = microSignalHeightDelta(microSignal, profile, ctx.reliefDepthM) * noiseScale;
  // Odd grid keeps one centered cobble at the C4 fixed point (0.5, 0.5) instead of a '+' cross.
  const cells = Math.max(5, Math.round(p.cols * 1.2)) | 1;
  evalVoronoiGrid(u, v, getVoronoiGrid(cells, cells, 0.72, seed, true), masonryVor1, true);
  const vor = masonryVor1;
  const cellVar = vor.cellHash * 2 - 1;
  const cellWarm = vor.cellHash2 * 2 - 1;

  const wEdge = Math.max(0.036, Math.min(0.075, (p.widthPx * cells) / (256 * 1.08)));
  const aa = Math.max(0.006, 1.1 * (cells / size));
  // Softly round Voronoi corners so worn cobbles read as cushions rather than sharp polygons (ref1).
  const roundEdge = vor.edge * 0.78 + Math.max(0, 1 - vor.f1 * 1.38) * 0.24;
  const stoneMask = smoothstep(wEdge - aa * 0.5, wEdge + aa * 0.7, roundEdge);
  const bevelSpan = Math.max(wEdge + 0.09, 0.28);
  const boxCrown = Math.pow(smoothstep(wEdge, bevelSpan, roundEdge), 0.56);
  const dome = Math.max(0, 1 - vor.f1 * vor.f1 * 1.55);
  const crown = clamp01(boxCrown * 0.62 + dome * 0.38);

  const agg = mineralAggregate(u, v, seed + 239, size, 32, true) * noiseScale;
  const wear = microWear(u, v, seed + 281, size, true) * noiseScale;

  const mortarH = Math.max(0.055, clamp01(lerp(0.34, 0.055, clamp01(p.jointDepth)) + microH * 0.5));
  const stoneH = Math.min(
    0.945,
    clamp01(0.34 + crown * 0.5 + cellVar * 0.075 + agg * 0.058 + wear * 0.052 + microH),
  );
  const height = clamp01(lerp(mortarH, stoneH, stoneMask));

  const baseTone = sampleRamp(
    colors,
    clamp01(0.5 + (crown - 0.5) * 0.24 + agg * 0.08 + wear * 0.05 + microSignal * 0.035),
    quantizeSteps,
  );
  const stoneRgb = shiftRgbWarmth(baseTone, cellWarm * 0.14, 1 + cellVar * 0.06);
  const pm = 1 + agg * 0.04 + microSignal * 0.025 + wear * 0.03;
  const pr = clamp01(stoneRgb[0] * pm);
  const pg = clamp01(stoneRgb[1] * pm);
  const pb = clamp01(stoneRgb[2] * pm);
  const meta = getRampMeta(colors);
  const mortarBase = mortarColorFor(colors, true);
  const mm = 0.94 + 0.05 * (microSignal * 0.25 + 1);
  const mr = clamp01(mortarBase[0] * mm);
  const mg = clamp01(mortarBase[1] * mm);
  const mb = clamp01(mortarBase[2] * mm);
  const rgb = finalizeRgb(
    mr + (pr - mr) * stoneMask,
    mg + (pg - mg) * stoneMask,
    mb + (pb - mb) * stoneMask,
    meta.isNeutralMultiplier,
    quantizeSteps,
  );

  // Micro-roughness driven from the same relief signal about the resolved canonical profile baseline.
  const mortarR = clampDryRoughness(DRY_ROUGHNESS_MAX - 0.01 - microSignal * 0.008);
  const stoneR = calibrateMicroRoughness(
    profile,
    microSignal,
    (0.5 - crown) * 0.03 + cellVar * 0.02,
    noiseScale,
  );
  const roughness = lerp(mortarR, stoneR, stoneMask);
  return { height, rgb, roughness };
};

/** Canonical straight-joint masonry unit sample (running-bond brick walls, C4 square slabs/caps). */
const sampleCoursedUnit = (
  u: number,
  v: number,
  cols: number,
  rows: number,
  stagger: number,
  c4: boolean,
  p: MasonryParams,
  ctx: MaterialContext,
): MaterialSample => {
  const { seed, size, colors, quantizeSteps, noiseScale } = ctx;
  const profile = resolveBoundProfile(ctx);
  const microSignal = sampleMicroRelief(u, v, seed, size, profile, c4);
  const microH = microSignalHeightDelta(microSignal, profile, ctx.reliefDepthM) * noiseScale;
  const yShift = v * rows;
  const row = wrapIdx(Math.floor(yShift), rows);
  const xShift = u * cols + (c4 ? 0 : stagger * (row % 2));
  const col = wrapIdx(Math.floor(xShift), cols);
  const edgeX = 0.5 - Math.abs(fract(xShift) - 0.5);
  const edgeY = 0.5 - Math.abs(fract(yShift) - 0.5);

  // Consistent physical mortar width in metres with sharp centered AA (zero warp/blobs).
  const mortarHalfM = Math.max(0.95 / size, Math.min(0.012, (p.widthPx / 256) * 0.42));
  const wx = mortarHalfM * cols;
  const wy = mortarHalfM * rows;
  const aaX = Math.max(1e-4, (0.9 * cols) / size);
  const aaY = Math.max(1e-4, (0.9 * rows) / size);
  const brickMask = Math.min(
    smoothstep(wx - aaX * 0.5, wx + aaX * 0.5, edgeX),
    smoothstep(wy - aaY * 0.5, wy + aaY * 0.5, edgeY),
  );

  // Sharp narrow chamfer lip catches backlit grazing daylight highlights (ref2).
  const bevelM = c4
    ? Math.min(0.018, Math.max(0.008, p.bevel * 0.14))
    : Math.max(0.007, p.bevel * 0.09);
  const bX = wx + bevelM * cols;
  const bY = wy + bevelM * rows;
  const chamfer = Math.pow(Math.min(smoothstep(wx, bX, edgeX), smoothstep(wy, bY, edgeY)), 0.72);
  const rimBand = clamp01(1 - Math.abs(chamfer - 0.45) * 3.4) * brickMask;

  const [cx, cy] = c4 ? c4CanonCell(col, row, cols) : [col, row];
  const cellVar = signedHash(cx, cy, seed + 41);
  const cellWarm = signedHash(cx, cy, seed + 83);

  const mortarH = Math.max(0.055, clamp01(lerp(0.36, 0.055, clamp01(p.jointDepth)) + microH * 0.5));
  const brickH = Math.min(0.945, clamp01(0.46 + chamfer * 0.34 + cellVar * 0.045 + microH));
  const height = clamp01(lerp(mortarH, brickH, brickMask));

  const meta = getRampMeta(colors);
  const clay = meta.isWarmClay;
  // Restrained per-unit mineral color correlated with the same band-limited micro-relief signal.
  const baseTone = sampleRamp(
    colors,
    clamp01(0.5 + (chamfer - 0.5) * 0.14 + cellVar * 0.08 + microSignal * 0.03),
    quantizeSteps,
  );
  const brickRgb = shiftRgbWarmth(baseTone, cellWarm * (clay ? 0.14 : 0.08), 1 + cellVar * 0.06);
  const sm = 1 + microSignal * 0.022 + rimBand * 0.04;
  const sr = clamp01(brickRgb[0] * sm);
  const sg = clamp01(brickRgb[1] * sm);
  const sb = clamp01(brickRgb[2] * sm);
  const mortarBase = mortarColorFor(colors, false);
  const mm = 0.95 + 0.04 * (microSignal * 0.25 + 1);
  const mr = clamp01(mortarBase[0] * mm);
  const mg = clamp01(mortarBase[1] * mm);
  const mb = clamp01(mortarBase[2] * mm);
  const rgb = finalizeRgb(
    mr + (sr - mr) * brickMask,
    mg + (sg - mg) * brickMask,
    mb + (sb - mb) * brickMask,
    meta.isNeutralMultiplier,
    quantizeSteps,
  );

  // Matte sandy mortar vs dressed stone/porous clay driven from the same micro-relief signal.
  const mortarR = clampDryRoughness(DRY_ROUGHNESS_MAX - 0.01 - microSignal * 0.008);
  const brickR = calibrateMicroRoughness(
    profile,
    microSignal,
    (0.25 - rimBand) * 0.04 - cellVar * 0.02,
    noiseScale,
  );
  const roughness = lerp(mortarR, brickR, brickMask);
  return { height, rgb, roughness };
};

export const sampleMasonry = (
  u: number,
  v: number,
  p: MasonryParams,
  ctx: MaterialContext,
): MaterialSample => {
  if (p.bevel >= 0.11) return sampleCobbleTile(u, v, p, ctx);
  const isNeutralSquare = p.cols === p.rows && p.stagger === 0;
  if (ctx.masonryCap) {
    return sampleCoursedUnit(u, v, p.cols, p.cols, 0, true, p, ctx);
  }
  return sampleCoursedUnit(u, v, p.cols, p.rows, p.stagger, isNeutralSquare, p, ctx);
};
