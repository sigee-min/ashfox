import { clamp01, lerp, smoothstep } from '@ashfox/internal-contracts';
import { hash2d } from '../../../math/noise';
import { fract, periodicFbm2 } from '../../procedural/noise';
import {
  edgeDist,
  finalizeRgb,
  getRampMeta,
  microGrit,
  microWear,
  nyquistFreq,
  sampleRamp,
  shiftRgbWarmth,
  signedHash,
  tileNoiseInt,
  wrapIdx,
  type MaterialContext,
  type MaterialSample,
} from './shared';

interface WoodParams {
  readonly rows: number;
  readonly stagger: number;
  readonly widthPx: number;
  readonly jointDepth: number;
  readonly nails: boolean;
}

const sampleKnot = (
  ux: number,
  vy: number,
  knotU: number,
  knotV: number,
  rx: number,
  ry: number,
): { readonly mask: number; readonly warp: number; readonly rings: number } => {
  const dx = (ux - knotU) / rx;
  const dy = (vy - knotV) / ry;
  const d = Math.hypot(dx, dy);
  if (d > 2.6) return { mask: 0, warp: 0, rings: 0 };
  const warp = Math.exp(-d * d * 0.65) * Math.sign(dy || 1) * 0.28;
  const mask = 1 - smoothstep(0.62, 1.05, d);
  const rings = 0.5 + 0.5 * Math.cos(d * Math.PI * 5.2);
  return { mask, warp, rings };
};

const sampleFasteners = (
  ux: number,
  vy: number,
  rows: number,
): {
  readonly mask: number;
  readonly recess: number;
  readonly head: number;
  readonly glint: number;
} => {
  const dxNail = Math.min(Math.abs(ux - 0.048), Math.abs(ux - 0.952));
  if (dxNail > 0.04) return { mask: 0, recess: 0, head: 0, glint: 0 };
  let mask = 0;
  let recess = 0;
  let head = 0;
  let glint = 0;
  for (const ny of [0.26, 0.74] as const) {
    const d = Math.hypot(dxNail * rows * 1.15, (vy - ny) * 1.15);
    const r = 1 - smoothstep(0.055, 0.115, d);
    const h = 1 - smoothstep(0.025, 0.068, d);
    const dome = h * Math.sqrt(Math.max(0, 1 - Math.min(1, d / 0.068) ** 2));
    mask = Math.max(mask, h);
    recess = Math.max(recess, r);
    head = Math.max(head, dome);
    glint = Math.max(glint, h * (0.4 + 0.6 * dome));
  }
  return { mask, recess, head, glint };
};

interface WoodRowTable {
  readonly rawRows: number;
  readonly stagger: number;
  readonly widthPx: number;
  readonly seed: number;
  readonly size: number;
  readonly rows: number;
  readonly plankSeed: Int32Array;
  readonly buttOffset: Float64Array;
  readonly plankVar: Float64Array;
  readonly plankWarm: Float64Array;
  readonly hasKnot: Uint8Array;
  readonly kU: Float64Array;
  readonly kV: Float64Array;
  readonly kRx: Float64Array;
  readonly kRy: Float64Array;
  readonly ringFreq: Float64Array;
  readonly fiberPy: number;
  readonly streakPy: number;
  readonly checkPy: number;
  readonly wLong: number;
  readonly wButt: number;
  readonly resScale: number;
}

let cachedWoodTable: WoodRowTable | undefined;

const getWoodRowTable = (p: WoodParams, seed: number, size: number): WoodRowTable => {
  const c = cachedWoodTable;
  if (
    c &&
    c.rawRows === p.rows &&
    c.stagger === p.stagger &&
    c.widthPx === p.widthPx &&
    c.seed === seed &&
    c.size === size
  ) {
    return c;
  }
  const rows = Math.max(1, Math.round(p.rows));
  const resScale = size >= 512 ? 2 : 1;
  const plankSeed = new Int32Array(rows);
  const buttOffset = new Float64Array(rows);
  const plankVar = new Float64Array(rows);
  const plankWarm = new Float64Array(rows);
  const hasKnot = new Uint8Array(rows);
  const kU = new Float64Array(rows);
  const kV = new Float64Array(rows);
  const kRx = new Float64Array(rows);
  const kRy = new Float64Array(rows);
  const ringFreq = new Float64Array(rows);
  for (let row = 0; row < rows; row += 1) {
    plankSeed[row] = seed + row * 97;
    buttOffset[row] = (row % 2) * p.stagger + hash2d(0, row, seed + 13) * 0.42;
    plankVar[row] = signedHash(0, row, seed + 59);
    plankWarm[row] = signedHash(0, row, seed + 127);
    hasKnot[row] = hash2d(0, row, seed + 211) > 0.34 ? 1 : 0;
    kU[row] = 0.24 + hash2d(0, row, seed + 223) * 0.52;
    kV[row] = 0.3 + hash2d(0, row, seed + 239) * 0.4;
    kRx[row] = 0.055 + hash2d(0, row, seed + 251) * 0.025;
    kRy[row] = 0.14 + hash2d(1, row, seed + 257) * 0.05;
    ringFreq[row] = 4.8 + hash2d(0, row, seed + 53) * 2.6;
  }
  cachedWoodTable = {
    rawRows: p.rows,
    stagger: p.stagger,
    widthPx: p.widthPx,
    seed,
    size,
    rows,
    plankSeed,
    buttOffset,
    plankVar,
    plankWarm,
    hasKnot,
    kU,
    kV,
    kRx,
    kRy,
    ringFreq,
    fiberPy: nyquistFreq(rows * 32 * resScale, size, 0.34),
    streakPy: nyquistFreq(rows * 52 * resScale, size, 0.36),
    checkPy: nyquistFreq(rows * 28 * resScale, size, 0.32),
    wLong: Math.max(0.016, (p.widthPx * rows) / size),
    wButt: Math.max(0.004, p.widthPx / size),
    resScale,
  };
  return cachedWoodTable;
};

export const sampleWoodPlanks = (
  u: number,
  v: number,
  p: WoodParams,
  ctx: MaterialContext,
): MaterialSample => {
  const { seed, size, colors, quantizeSteps, noiseScale } = ctx;
  const tab = getWoodRowTable(p, seed, size);
  const { rows, resScale, wLong, wButt } = tab;
  const y = v * rows;
  const row = wrapIdx(Math.floor(y), rows);
  const x = u + tab.buttOffset[row]!;
  const ux = fract(x);
  const vy = fract(y);
  // Period-1 horizontal wrap guarantees zero vertical brightness seam at u = 0 / 1.
  const plankSeed = tab.plankSeed[row]!;

  // Deep crisp plank seams & staggered butt joints (ref1).
  const distLong = edgeDist(y);
  const distButt = edgeDist(x);
  const seamLong = smoothstep(0, wLong, distLong);
  const seamButt = smoothstep(0, wButt, distButt);
  const seamMask = Math.min(seamLong, seamButt);

  const bevelLong = smoothstep(wLong, wLong + 0.085, distLong);
  const bevelButt = smoothstep(wButt, wButt + 0.022, distButt);
  const chamfer = Math.min(bevelLong, bevelButt);

  // Per-plank personality: color warmth, value contrast, slight board cup/bow.
  const plankVar = tab.plankVar[row]!;
  const plankWarm = tab.plankWarm[row]!;
  const cup = 1 - Math.abs(vy - 0.5) * 2;

  // Deterministic oval wood knots placed cleanly inside plank faces.
  const knot = tab.hasKnot[row]
    ? sampleKnot(ux, vy, tab.kU[row]!, tab.kV[row]!, tab.kRx[row]!, tab.kRy[row]!)
    : { mask: 0, warp: 0, rings: 0 };

  // Subtle cathedral growth rings + crisp parallel fibrous wood grain & split checks (ref1).
  const ringWarp = (periodicFbm2(u, v, 2, rows * 2, 2, plankSeed + 19) - 0.5) * 0.18 + knot.warp;
  const ringCoord = (vy + ringWarp) * tab.ringFreq[row]!;
  const ringSin = 0.5 + 0.5 * Math.sin(ringCoord * Math.PI * 2);
  const latewood = smoothstep(0.28, 0.8, ringSin);
  const fineFiber = tileNoiseInt(
    u,
    v + knot.warp * 0.12,
    6 * resScale,
    tab.fiberPy,
    plankSeed + 71,
  );
  const streak = tileNoiseInt(u, v + knot.warp * 0.06, 3 * resScale, tab.streakPy, plankSeed + 89);
  const splitCheck =
    smoothstep(0.83, 0.95, tileNoiseInt(u, v, 3 * resScale, tab.checkPy, plankSeed + 157)) *
    noiseScale;
  const grit = microGrit(u, v, 32 * resScale, plankSeed + 131, size) * noiseScale;
  const wear = microWear(u, v, plankSeed + 173, size) * noiseScale;

  // Strong height contrast: recessed dark seams, raised latewood fibers, split checks, iron nails.
  const grainRelief =
    (latewood - 0.5) * 0.1 +
    (fineFiber - 0.5) * 0.14 +
    (streak - 0.5) * 0.09 +
    wear * 0.025 -
    splitCheck * 0.18;
  const knotRelief = knot.mask * (-0.12 + knot.rings * 0.065);
  let woodH = 0.44 + chamfer * 0.27 + cup * 0.05 + plankVar * 0.08 + grainRelief + knotRelief;

  const fasteners =
    p.nails && seamMask > 0.45
      ? sampleFasteners(ux, vy, rows)
      : { mask: 0, recess: 0, head: 0, glint: 0 };
  woodH = woodH - fasteners.recess * 0.18 + fasteners.head * 0.18;
  const seamFloor = clamp01(lerp(clamp01(woodH), 0.02, clamp01(p.jointDepth)) + grit * 0.02);
  const height = clamp01(lerp(seamFloor, clamp01(woodH), seamMask));

  // Preserve authored timber ramp chroma with crisp grain, checks & dark forged nails (ref1).
  const toneT = clamp01(
    0.46 +
      (latewood - 0.5) * 0.28 +
      (fineFiber - 0.5) * 0.36 +
      (streak - 0.5) * 0.26 +
      (chamfer - 0.5) * 0.16 +
      wear * 0.06 -
      splitCheck * 0.32 -
      knot.mask * (0.44 - knot.rings * 0.14),
  );
  const plankTone = sampleRamp(colors, toneT, quantizeSteps);
  const woodRgb = shiftRgbWarmth(plankTone, plankWarm * 0.42, 0.98 + plankVar * 0.22);
  const c0 = colors[0]!;
  const sr = clamp01(c0[0] * 0.3);
  const sg = clamp01(c0[1] * 0.3);
  const sb = clamp01(c0[2] * 0.3);
  const ironHalo = 1 - clamp01(fasteners.recess * 0.28);
  let r = clamp01((sr + (woodRgb[0] - sr) * seamMask) * ironHalo);
  let g = clamp01((sg + (woodRgb[1] - sg) * seamMask) * ironHalo);
  let b = clamp01((sb + (woodRgb[2] - sb) * seamMask) * ironHalo);
  if (fasteners.mask > 0) {
    const nm = 0.78 + fasteners.glint * 0.62;
    r += (clamp01(0.075 * nm) - r) * fasteners.mask;
    g += (clamp01(0.08 * nm) - g) * fasteners.mask;
    b += (clamp01(0.09 * nm) - b) * fasteners.mask;
  }
  const rgb = finalizeRgb(
    r,
    g,
    b,
    getRampMeta(colors).isNeutralMultiplier,
    quantizeSteps,
    0.68,
    0.02,
  );

  // Calibrated timber PBR contrast (ref1): satin latewood streaks & metallic fasteners vs matte seams/checks.
  const seamR = 0.96;
  const woodR = clamp01(
    0.72 -
      latewood * 0.22 -
      (fineFiber - 0.5) * 0.14 +
      splitCheck * 0.24 +
      knot.mask * 0.12 +
      (1 - chamfer) * 0.1 +
      grit * 0.03 +
      wear * 0.025,
  );
  const rawR = lerp(seamR, woodR, seamMask);
  const roughness = clamp01(lerp(rawR, 0.26, fasteners.mask));
  return { height, rgb, roughness };
};
