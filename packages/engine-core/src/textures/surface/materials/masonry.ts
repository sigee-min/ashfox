import { clamp01, lerp, smoothstep } from '@ashfox/internal-contracts';
import type { LinearTriple } from '../../procedural/contract';
import { fract } from '../../procedural/noise';
import {
  c4CanonCell,
  evalVoronoiGrid,
  finalizeRgb,
  getRampMeta,
  getVoronoiGrid,
  microWear,
  mineralAggregate,
  nyquistFreq,
  rgbLuma,
  sampleRamp,
  shiftRgbWarmth,
  signedHash,
  tileNoiseInt,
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
  const mid = colors[Math.floor(colors.length / 2)]!;
  const dark = colors[0]!;
  if (isCobble) {
    // Earthy damp charcoal-brown mortar between rounded worn cobbles (ref1).
    const base = Math.max(0.02, rgbLuma(dark) * 0.52);
    return [base * 1.04, base * 0.99, base * 0.92];
  }
  if (getRampMeta(colors).isWarmClay) {
    // Recessed cool-warm sandy lime mortar framing fired clay bricks (ref2).
    const luma = Math.max(0.11, Math.min(0.24, rgbLuma(mid) * 0.92));
    return [luma * 1.02, luma * 0.99, luma * 0.93];
  }
  // Balanced cool-warm recessed sandy mortar for dressed stone/slate masonry.
  const luma = Math.max(0.038, Math.min(0.145, rgbLuma(dark) * 0.54 + 0.018));
  return [luma * 1.0, luma * 0.99, luma * 0.96];
};

const fineClayGrain = (u: number, v: number, seed: number, size: number, c4: boolean): number => {
  // 1-3 px isotropic clay/mineral grains at 512px with zero mid-scale cloudy blobs.
  const f1 = nyquistFreq(Math.round(size * 0.22), size, 0.3);
  const f2 = nyquistFreq(Math.round(size * 0.4), size, 0.44);
  const n1 = tileNoiseInt(u, v, f1, f1, seed + 239, c4) - 0.5;
  const n2 = tileNoiseInt(u, v, f2, f2, seed + 307, c4) - 0.5;
  return (n1 * 0.58 + n2 * 0.42) * 2;
};

/** Exact C4-symmetric rounded interlocking cobblestones (ref1 wet contrast, zero streaks). */
const sampleCobbleTile = (
  u: number,
  v: number,
  p: MasonryParams,
  ctx: MaterialContext,
): MaterialSample => {
  const { seed, size, colors, quantizeSteps, noiseScale } = ctx;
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
  const grain = fineClayGrain(u, v, seed + 41, size, true) * noiseScale;

  const mortarH = Math.max(
    0.055,
    clamp01(lerp(0.34, 0.055, clamp01(p.jointDepth)) + 0.038 * grain),
  );
  const stoneH = Math.min(
    0.945,
    clamp01(0.34 + crown * 0.5 + cellVar * 0.075 + agg * 0.048 + wear * 0.034 + grain * 0.044),
  );
  const height = clamp01(lerp(mortarH, stoneH, stoneMask));

  const baseTone = sampleRamp(
    colors,
    clamp01(0.46 + crown * 0.4 + agg * 0.14 + wear * 0.08 + grain * 0.08),
    quantizeSteps,
  );
  const stoneRgb = shiftRgbWarmth(
    baseTone,
    cellWarm * 0.32,
    0.98 + cellVar * 0.22 + (crown - 0.5) * 0.18,
  );
  const pm = 1 + agg * 0.09 + grain * 0.11 + wear * 0.06;
  const pr = clamp01(stoneRgb[0] * pm);
  const pg = clamp01(stoneRgb[1] * pm);
  const pb = clamp01(stoneRgb[2] * pm);
  const meta = getRampMeta(colors);
  const mortarBase = mortarColorFor(colors, true);
  const mm = 0.85 + 0.24 * (grain * 0.5 + 0.5);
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

  // Wet-ready cobble contrast (ref1): worn glossy domes vs rough gritty recessed mortar.
  const mortarR = clamp01(0.96 + grain * 0.02);
  const stoneR = clamp01(0.5 - crown * 0.2 + cellVar * 0.06 - agg * 0.05 - wear * 0.04);
  const roughness = clamp01(lerp(mortarR, stoneR, stoneMask));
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
  const grain = fineClayGrain(u, v, seed, size, c4) * noiseScale;

  const mortarH = Math.max(
    0.055,
    clamp01(lerp(0.36, 0.055, clamp01(p.jointDepth)) + grain * 0.022),
  );
  const brickH = Math.min(0.945, clamp01(0.46 + chamfer * 0.34 + cellVar * 0.045 + grain * 0.036));
  const height = clamp01(lerp(mortarH, brickH, brickMask));

  const meta = getRampMeta(colors);
  const clay = meta.isWarmClay;
  // Restrained per-unit mineral color with crisp 1-3 px clay/mineral micrograin at 512px.
  const baseTone = sampleRamp(
    colors,
    clamp01(0.48 + chamfer * 0.18 + cellVar * 0.14 + grain * 0.1),
    quantizeSteps,
  );
  const brickRgb = shiftRgbWarmth(
    baseTone,
    cellWarm * (clay ? 0.28 : 0.16),
    1 + cellVar * (clay ? 0.14 : 0.12),
  );
  const sm = 1 + grain * 0.1 + rimBand * 0.1;
  const sr = clamp01(brickRgb[0] * sm);
  const sg = clamp01(brickRgb[1] * sm);
  const sb = clamp01(brickRgb[2] * sm);
  const mortarBase = mortarColorFor(colors, false);
  const mm = 0.92 + 0.16 * (grain * 0.5 + 0.5);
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

  // Rough matte sandy mortar vs clay/dressed stone face with subtle smoother chamfer rim.
  const mortarR = clamp01(0.95 + grain * 0.02);
  const baseBrickR = clay ? 0.76 : 0.72;
  const brickR = clamp01(baseBrickR - rimBand * 0.16 - cellVar * 0.04 + grain * 0.045);
  const roughness = clamp01(lerp(mortarR, brickR, brickMask));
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
