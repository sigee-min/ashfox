import { clamp01, lerp, smoothstep } from '@ashfox/internal-contracts';
import { hash2d } from '../../../math/noise';
import { fract } from '../../procedural/noise';
import {
  evalVoronoiGrid,
  finalizeRgb,
  getRampMeta,
  getVoronoiGrid,
  nyquistFreq,
  sampleRamp,
  tileNoiseInt,
  type MaterialContext,
  type MaterialSample,
  type VoronoiOut,
} from './shared';

interface BladeHit {
  height: number;
  tint: number;
  tip: number;
  dry: number;
  ridge: number;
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
      halfLen[idx] = (0.5 + 0.3 * hash2d(ix, iy, seed + 61)) * lenScale;
      bend[idx] = (hash2d(ix, iy, seed + 97) - 0.5) * 0.62;
      halfW[idx] = widthScale * (0.76 + 0.48 * hash2d(ix, iy, seed + 79));
      peak[idx] = 0.38 + 0.6 * hash2d(ix, iy, seed + 127);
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
  const baseCells = Math.max(9, Math.round(scale * 0.9));
  const resScale = size >= 512 ? 2 : 1;
  const thatchFreq = nyquistFreq(baseCells * 2 * resScale, size, 0.34);
  const gritF1 = nyquistFreq(baseCells * 3 * resScale, size, 0.32);
  const gritF2 = nyquistFreq(baseCells * 6 * resScale, size, 0.44);
  cachedGrassPlan = {
    scale,
    phase,
    seed,
    size,
    passes: [
      buildBladePass(Math.round(baseCells * 1.6), 0.25, 0.96, phase + 0.07, seed + 11),
      buildBladePass(Math.round(baseCells * 1.2), 0.23, 1.1, phase + 0.36, seed + 577),
      buildBladePass(baseCells, 0.21, 1.22, phase + 0.68, seed + 1153),
    ],
    thatchFreq,
    gritF1,
    gritF2,
    gritHasF2: gritF2 > gritF1,
  };
  return cachedGrassPlan;
};

const evalBladePassWrap = (
  gx: number,
  gy: number,
  cx0: number,
  cy0: number,
  pass: BladePassTable,
  out: BladeHit,
): void => {
  const { cells, pxOff, pyOff, ca, sa, halfLen, bend, halfW, peak, tint, dry } = pass;
  for (let oy = -1; oy <= 1; oy += 1) {
    const ry = cy0 + oy;
    const row = wrapNeighbor(ry, cells) * cells;
    for (let ox = -1; ox <= 1; ox += 1) {
      const rx = cx0 + ox;
      const idx = row + wrapNeighbor(rx, cells);
      const p = peak[idx]!;
      if (p <= out.height) continue;
      const c = ca[idx]!;
      const s = sa[idx]!;
      const dx = gx - (rx + pxOff[idx]!);
      const dy = gy - (ry + pyOff[idx]!);
      const hl = halfLen[idx]!;
      const along = dx * c + dy * s;
      if (along > hl || along < -hl) continue;
      const t = (along / hl + 1) * 0.5;
      const halfWidth = halfW[idx]!;
      const perp = -dx * s + dy * c - bend[idx]! * (t * t - 0.25) * hl;
      if (perp >= halfWidth || perp <= -halfWidth) continue;
      const wAt = halfWidth * smoothstep(0.0, 0.2, t) * (1 - t * Math.sqrt(t) * 0.92);
      if (wAt <= 1e-4 || perp >= wAt || perp <= -wAt) continue;
      const ridge = 1 - Math.abs(perp) / wAt;
      const h = p * (0.32 + 0.68 * t) * (0.45 + 0.55 * ridge);
      if (h > out.height) {
        out.height = h;
        out.tint = tint[idx]!;
        out.tip = t;
        out.dry = dry[idx]!;
        out.ridge = ridge;
      }
    }
  }
};

const evalBladePassTable = (u: number, v: number, pass: BladePassTable, out: BladeHit): void => {
  const { cells, pxOff, pyOff, ca, sa, halfLen, bend, halfW, peak, tint, dry } = pass;
  const gx = u * cells;
  const gy = v * cells;
  const cx0 = gx | 0;
  const cy0 = gy | 0;
  if (cx0 <= 0 || cx0 + 1 >= cells || cy0 <= 0 || cy0 + 1 >= cells) {
    evalBladePassWrap(gx, gy, cx0, cy0, pass, out);
    return;
  }
  for (let oy = -1; oy <= 1; oy += 1) {
    const ry = cy0 + oy;
    const row = ry * cells;
    for (let ox = -1; ox <= 1; ox += 1) {
      const rx = cx0 + ox;
      const idx = row + rx;
      const p = peak[idx]!;
      if (p <= out.height) continue;
      const c = ca[idx]!;
      const s = sa[idx]!;
      const dx = gx - (rx + pxOff[idx]!);
      const dy = gy - (ry + pyOff[idx]!);
      const hl = halfLen[idx]!;
      const along = dx * c + dy * s;
      if (Math.abs(along) > hl) continue;
      const t = (along / hl + 1) * 0.5;
      const baseT = p * (0.32 + 0.68 * t);
      if (baseT <= out.height) continue;
      const halfWidth = halfW[idx]!;
      const perp = -dx * s + dy * c - bend[idx]! * (t * t - 0.25) * hl;
      if (Math.abs(perp) >= halfWidth) continue;
      const wAt = halfWidth * smoothstep(0.0, 0.2, t) * (1 - t * Math.sqrt(t) * 0.92);
      if (wAt <= 1e-4 || Math.abs(perp) >= wAt) continue;
      const ridge = 1 - Math.abs(perp) / wAt;
      const h = baseT * (0.45 + 0.55 * ridge);
      if (h > out.height) {
        out.height = h;
        out.tint = tint[idx]!;
        out.tip = t;
        out.dry = dry[idx]!;
        out.ridge = ridge;
      }
    }
  }
};

/** Dense multi-layer overlapping arched grass blades over a deep shaded root bed. */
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
  const plan = getGrassPlan(scale, phase, seed, size);
  const thatch = tileNoiseInt(fu, fv, plan.thatchFreq, plan.thatchFreq, seed + 131);
  const n1 = tileNoiseInt(fu, fv, plan.gritF1, plan.gritF1, seed + 257);
  const grit = plan.gritHasF2
    ? (n1 * 0.62 + tileNoiseInt(fu, fv, plan.gritF2, plan.gritF2, seed + 330) * 0.38 - 0.5) *
      2 *
      noiseScale
    : (n1 - 0.5) * 2 * noiseScale;
  const baseH = 0.16 + thatch * 0.14 + grit * 0.03;

  // 3 dense wide-coverage overlapping strata for crisp readability at both near and mid range.
  const hit: BladeHit = { height: 0, tint: 0.5, tip: 0, dry: 0, ridge: 0 };
  const passes = plan.passes;
  evalBladePassTable(fu, fv, passes[0], hit);
  evalBladePassTable(fu, fv, passes[1], hit);
  evalBladePassTable(fu, fv, passes[2], hit);

  const hasBlade = hit.height > baseH;
  const height = clamp01(hasBlade ? 0.22 + hit.height * 0.74 + grit * 0.025 : baseH);

  const toneT = clamp01(
    hasBlade
      ? 0.2 + hit.tip * 0.68 + (hit.tint - 0.5) * 0.32 + (hit.ridge - 0.5) * 0.14
      : 0.1 + thatch * 0.16,
  );
  const q = quantizeSteps > 0 ? Math.round(toneT * quantizeSteps) / quantizeSteps : toneT;
  const scaled = q * (colors.length - 1);
  const lo = Math.min(Math.floor(scaled), colors.length - 2);
  const fracT = scaled - lo;
  const c0 = colors[lo]!;
  const c1 = colors[lo + 1]!;
  let r = c0[0] + (c1[0] - c0[0]) * fracT;
  let g = c0[1] + (c1[1] - c0[1]) * fracT;
  let b = c0[2] + (c1[2] - c0[2]) * fracT;
  if (hasBlade && hit.dry > 0) {
    const dt = hit.tip * 0.55;
    r += (r * 1.28 + 0.02 - r) * dt;
    g += (g * 1.32 + 0.025 - g) * dt;
    b += (b * 0.55 - b) * dt;
  }
  const shadow = hasBlade ? 0.72 + hit.tip * 0.44 : 0.52 + thatch * 0.22;
  const rgb = finalizeRgb(
    clamp01(r * shadow),
    clamp01(g * shadow),
    clamp01(b * shadow),
    getRampMeta(colors).isNeutralMultiplier,
    quantizeSteps,
  );

  const roughness = clamp01(hasBlade ? 0.86 - hit.tip * 0.18 - hit.ridge * 0.05 : 0.96);
  return { height, rgb, roughness };
};

const soilVorOut: VoronoiOut = { f1Sq: 0, f2Sq: 0, f1: 0, edge: 0, cellHash: 0, cellHash2: 0 };

/** Rich crumbly organic soil with angular gravel chips, humus crumbs & crisp mineral grit (no polka dots). */
export const sampleStructuredSoil = (
  u: number,
  v: number,
  scale: number,
  ctx: MaterialContext,
): MaterialSample => {
  const { seed, size, colors, quantizeSteps, noiseScale } = ctx;
  const resScale = size >= 512 ? 2 : 1;
  const pebFreq = Math.max(12, Math.round(scale * 0.36));
  const wxFreq = pebFreq * 2;
  const wx = (tileNoiseInt(u, v, wxFreq, wxFreq, seed + 37) - 0.5) * 0.024;
  const wy = (tileNoiseInt(u, v, wxFreq, wxFreq, seed + 71) - 0.5) * 0.024;
  evalVoronoiGrid(
    fract(u + wx),
    fract(v + wy),
    getVoronoiGrid(pebFreq, pebFreq, 0.94, seed + 83),
    soilVorOut,
    true,
  );
  const vPeb = soilVorOut;
  const crumb = tileNoiseInt(u, v, 12, 12, seed + 17);
  const midFreq = nyquistFreq(34 * resScale, size, 0.28);
  const midCrumb = tileNoiseInt(u, v, midFreq, midFreq, seed + 59);
  const gritF1 = nyquistFreq(52 * resScale, size, 0.32);
  const gritF2 = nyquistFreq(104 * resScale, size, 0.44);
  const gn1 = tileNoiseInt(u, v, gritF1, gritF1, seed + 179);
  const grit =
    (gritF2 > gritF1
      ? gn1 * 0.62 + tileNoiseInt(u, v, gritF2, gritF2, seed + 252) * 0.38 - 0.5
      : gn1 - 0.5) *
    2 *
    noiseScale;
  const fineFreq = nyquistFreq(108 * resScale, size, 0.36);
  const fine = tileNoiseInt(u, v, fineFreq, fineFreq, seed + 263) - 0.5;
  const isNeutral = getRampMeta(colors).isNeutralMultiplier;

  const mid = colors[Math.floor(colors.length / 2)]!;
  const isBrightMineral = 0.2126 * mid[0] + 0.7152 * mid[1] + 0.0722 * mid[2] > 0.42;
  if (isBrightMineral) {
    const drift = tileNoiseInt(u, v, 6, 6, seed + 17) * 0.52 + crumb * 0.28 + midCrumb * 0.2;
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

  // Irregular chipped mineral gravel & humus clods (avoid soft circular dots).
  const isPebble = vPeb.cellHash > 0.78 && vPeb.f1 < 0.24;
  const pebMask = isPebble ? smoothstep(0.24, 0.12, vPeb.f1) : 0;
  const pebCrown = pebMask * (0.45 + 0.55 * vPeb.cellHash2);
  const height = clamp01(
    0.26 + crumb * 0.24 + midCrumb * 0.2 + grit * 0.13 + fine * 0.09 + pebCrown * 0.22,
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
    const ps = 0.88 + vPeb.cellHash2 * 0.24;
    const pm = pebMask * 0.58;
    r += (clamp01(cLast[0] * ps) - r) * pm;
    g += (clamp01(cLast[1] * ps) - g) * pm;
    b += (clamp01(cLast[2] * ps) - b) * pm;
  }
  const s = 1 + grit * 0.1 + fine * 0.1;
  const rgb = finalizeRgb(clamp01(r * s), clamp01(g * s), clamp01(b * s), isNeutral, quantizeSteps);
  const roughness = clamp01(lerp(0.96 - midCrumb * 0.08 + grit * 0.05, 0.7, pebMask));
  return { height, rgb, roughness };
};
