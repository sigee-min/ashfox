import { clamp01, lerp, smoothstep } from '@ashfox/internal-contracts';
import { hash2d } from '../../../math/noise';
import { fract } from '../../procedural/noise';
import {
  DRY_ROUGHNESS_MAX,
  calibrateMicroRoughness,
  finalizeRgb,
  getRampMeta,
  microSignalHeightDelta,
  nyquistFreq,
  resolveBoundProfile,
  sampleMicroRelief,
  tileNoiseInt,
  type MaterialContext,
  type MaterialSample,
} from './shared';

interface BladeAccum {
  cov: number;
  height: number;
  tint: number;
  tip: number;
  dry: number;
}

interface BladePassTable {
  readonly cells: number;
  readonly pxOff: Float64Array;
  readonly pyOff: Float64Array;
  readonly ca: Float64Array;
  readonly sa: Float64Array;
  readonly halfLen: Float64Array;
  readonly bend: Float64Array;
  readonly halfW: Float64Array;
  readonly peak: Float64Array;
  readonly tint: Float64Array;
  readonly dry: Uint8Array;
}

interface GrassTilePlan {
  readonly scale: number;
  readonly phase: number;
  readonly seed: number;
  readonly size: number;
  readonly passes: readonly [BladePassTable, BladePassTable, BladePassTable];
  readonly thatchFreq: number;
  readonly gritF1: number;
  readonly gritF2: number;
  readonly gritHasF2: boolean;
}

const TWO_PI = Math.PI * 2;
const wrapNeighbor = (v: number, n: number): number => (v < 0 ? v + n : v >= n ? v - n : v);

const buildBladePass = (
  cells: number,
  widthScale: number,
  lenScale: number,
  phase: number,
  seed: number,
): BladePassTable => {
  const count = cells * cells;
  const pxOff = new Float64Array(count);
  const pyOff = new Float64Array(count);
  const ca = new Float64Array(count);
  const sa = new Float64Array(count);
  const halfLen = new Float64Array(count);
  const bend = new Float64Array(count);
  const halfW = new Float64Array(count);
  const peak = new Float64Array(count);
  const tint = new Float64Array(count);
  const dry = new Uint8Array(count);
  for (let iy = 0; iy < cells; iy += 1) {
    const row = iy * cells;
    for (let ix = 0; ix < cells; ix += 1) {
      const idx = row + ix;
      pxOff[idx] = 0.5 + (hash2d(ix, iy, seed) - 0.5) * 0.92;
      pyOff[idx] = 0.5 + (hash2d(ix, iy, seed + 19) - 0.5) * 0.92;
      const angle = (hash2d(ix, iy, seed + 37) + phase) * TWO_PI;
      ca[idx] = Math.cos(angle);
      sa[idx] = Math.sin(angle);
      halfLen[idx] = (0.34 + 0.14 * hash2d(ix, iy, seed + 61)) * lenScale;
      bend[idx] = (hash2d(ix, iy, seed + 97) - 0.5) * 0.18;
      halfW[idx] = widthScale * (0.78 + 0.42 * hash2d(ix, iy, seed + 79));
      peak[idx] = 0.35 + 0.6 * hash2d(ix, iy, seed + 127);
      tint[idx] = hash2d(ix, iy, seed + 163);
      dry[idx] = hash2d(ix, iy, seed + 211) > 0.9 ? 1 : 0;
    }
  }
  return { cells, pxOff, pyOff, ca, sa, halfLen, bend, halfW, peak, tint, dry };
};

// Bound grass tile plan cache to one entry (matches sequential per-tile bake order).
let cachedGrassPlan: GrassTilePlan | undefined;

const getGrassPlan = (scale: number, phase: number, seed: number, size: number): GrassTilePlan => {
  const c = cachedGrassPlan;
  if (c && c.scale === scale && c.phase === phase && c.seed === seed && c.size === size) return c;
  const baseCells = Math.max(14, Math.round(scale * 1.3));
  const thatchFreq = nyquistFreq(baseCells * 2, size, 0.34);
  const gritF1 = nyquistFreq(baseCells * 3, size, 0.36);
  const gritF2 = nyquistFreq(baseCells * 6, size, 0.42);
  cachedGrassPlan = {
    scale,
    phase,
    seed,
    size,
    passes: [
      buildBladePass(Math.round(baseCells * 1.5), 0.19, 0.72, phase + 0.07, seed + 11),
      buildBladePass(Math.round(baseCells * 1.25), 0.175, 0.8, phase + 0.36, seed + 577),
      buildBladePass(baseCells, 0.16, 0.88, phase + 0.68, seed + 1153),
    ],
    thatchFreq,
    gritF1,
    gritF2,
    gritHasF2: gritF2 > gritF1,
  };
  return cachedGrassPlan;
};

const accumulateBlade = (
  gx: number,
  gy: number,
  rx: number,
  ry: number,
  idx: number,
  pass: BladePassTable,
  out: BladeAccum,
): void => {
  const c = pass.ca[idx]!;
  const s = pass.sa[idx]!;
  const dx = gx - (rx + pass.pxOff[idx]!);
  const dy = gy - (ry + pass.pyOff[idx]!);
  const hl = pass.halfLen[idx]!;
  const along = dx * c + dy * s;
  if (along > hl || along < -hl) return;
  const t = (along / hl + 1) * 0.5;
  const halfWidth = pass.halfW[idx]!;
  const perp = -dx * s + dy * c - pass.bend[idx]! * (t * t - 0.25) * hl;
  if (perp >= halfWidth || perp <= -halfWidth) return;
  const wAt = halfWidth * smoothstep(0.0, 0.22, t) * (1 - t * Math.sqrt(t) * 0.88);
  if (wAt <= 1e-4 || perp >= wAt || perp <= -wAt) return;
  const uPerp = perp / wAt;
  const crown = 1 - uPerp * uPerp;
  const cov = smoothstep(0.0, 0.45, crown) * smoothstep(0.0, 0.14, t) * (1 - t * 0.16);
  if (cov <= 1e-4) return;
  const p = pass.peak[idx]!;
  const weight = cov * (0.5 + 0.5 * p);
  out.cov += weight;
  out.height += p * (0.35 + 0.65 * t) * (0.55 + 0.45 * crown) * weight;
  out.tint += pass.tint[idx]! * weight;
  out.tip += t * weight;
  out.dry += pass.dry[idx]! * weight;
};

const evalBladePassTable = (u: number, v: number, pass: BladePassTable, out: BladeAccum): void => {
  const { cells } = pass;
  const gx = u * cells;
  const gy = v * cells;
  const cx0 = gx | 0;
  const cy0 = gy | 0;
  const wrap = cx0 <= 0 || cx0 + 1 >= cells || cy0 <= 0 || cy0 + 1 >= cells;
  for (let oy = -1; oy <= 1; oy += 1) {
    const ry = cy0 + oy;
    const row = (wrap ? wrapNeighbor(ry, cells) : ry) * cells;
    for (let ox = -1; ox <= 1; ox += 1) {
      const rx = cx0 + ox;
      const idx = row + (wrap ? wrapNeighbor(rx, cells) : rx);
      accumulateBlade(gx, gy, rx, ry, idx, pass, out);
    }
  }
};

/** Dense multi-layer short independent grass blades over a cohesive shaded root bed. */
export const sampleDenseGrass = (
  u: number,
  v: number,
  scale: number,
  phase: number,
  ctx: MaterialContext,
): MaterialSample => {
  const { seed, size, colors, quantizeSteps, noiseScale } = ctx;
  const fu = fract(u);
  const fv = fract(v);
  const profile = resolveBoundProfile(ctx);
  const microSignal = sampleMicroRelief(fu, fv, seed, size, profile, false, noiseScale);
  const microH = microSignalHeightDelta(microSignal, profile, ctx.reliefDepthM);
  const plan = getGrassPlan(scale, phase, seed, size);
  const thatch = tileNoiseInt(fu, fv, plan.thatchFreq, plan.thatchFreq, seed + 131);
  const n1 = tileNoiseInt(fu, fv, plan.gritF1, plan.gritF1, seed + 257);
  const grit = plan.gritHasF2
    ? (n1 * 0.62 + tileNoiseInt(fu, fv, plan.gritF2, plan.gritF2, seed + 330) * 0.38 - 0.5) *
      2 *
      noiseScale
    : (n1 - 0.5) * 2 * noiseScale;
  const baseH = 0.24 + thatch * 0.12 + grit * 0.018 + microH * 0.5;

  const acc: BladeAccum = { cov: 0, height: 0, tint: 0, tip: 0, dry: 0 };
  const passes = plan.passes;
  evalBladePassTable(fu, fv, passes[0], acc);
  evalBladePassTable(fu, fv, passes[1], acc);
  evalBladePassTable(fu, fv, passes[2], acc);

  const cov = smoothstep(0.08, 0.72, acc.cov);
  const inv = acc.cov > 1e-5 ? 1 / acc.cov : 0;
  const bH = acc.height * inv;
  const bTint = inv > 0 ? acc.tint * inv : 0.5;
  const bTip = acc.tip * inv;
  const bDry = acc.dry * inv;
  const height = clamp01(lerp(baseH, 0.32 + bH * 0.46 + microH, cov));

  // Quiet turf value group; root-bed occlusion lives in height/normal/AO.
  const toneT = clamp01(lerp(0.32 + thatch * 0.1, 0.48 + bTip * 0.24 + (bTint - 0.5) * 0.14, cov));
  const q = quantizeSteps > 0 ? Math.round(toneT * quantizeSteps) / quantizeSteps : toneT;
  const scaled = q * (colors.length - 1);
  const lo = Math.min(Math.floor(scaled), colors.length - 2);
  const fracT = scaled - lo;
  const c0 = colors[lo]!;
  const c1 = colors[lo + 1]!;
  let r = c0[0] + (c1[0] - c0[0]) * fracT;
  let g = c0[1] + (c1[1] - c0[1]) * fracT;
  let b = c0[2] + (c1[2] - c0[2]) * fracT;
  const dt = bDry * cov * bTip * 0.28;
  if (dt > 0) {
    r += (r * 1.15 - r) * dt;
    g += (g * 1.18 - g) * dt;
    b += (b * 0.78 - b) * dt;
  }
  const shadow = lerp(0.9 + thatch * 0.06, 0.96 + bTip * 0.08, cov);
  const rgb = finalizeRgb(
    clamp01(r * shadow),
    clamp01(g * shadow),
    clamp01(b * shadow),
    getRampMeta(colors).isNeutralMultiplier,
    quantizeSteps,
  );

  const roughness = lerp(
    DRY_ROUGHNESS_MAX,
    calibrateMicroRoughness(profile, microSignal, (0.5 - bTip) * 0.04),
    cov,
  );
  return { height, rgb, roughness };
};
