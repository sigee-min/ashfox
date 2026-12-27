import { lerp, smoothstep } from '@ashfox/internal-contracts';
import { hash2d } from '../../../math/noise';
import { fract } from '../../procedural/noise';
import { nyquistFreq, tileNoiseInt, type MaterialContext } from './shared';
import { compose, natural, type Geometry } from './compose';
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

export const buildGrass = (scale: number, phase: number, width: number, ctx: MaterialContext) => {
  const { seed, size, noiseScale } = ctx;
  const baseCells = Math.max(1, Math.round(scale * 0.8));
  const thatchFreq = nyquistFreq(baseCells * 2, size, 0.34);
  const gritF1 = nyquistFreq(baseCells * 3, size, 0.36);
  const gritF2 = nyquistFreq(baseCells * 6, size, 0.42);

  const passes = [
    buildBladePass(Math.round(baseCells * 1.5), 0.19 * width, 0.72, phase + 0.07, seed + 11),
    buildBladePass(Math.round(baseCells * 1.25), 0.175 * width, 0.8, phase + 0.36, seed + 577),
    buildBladePass(baseCells, 0.16 * width, 0.88, phase + 0.68, seed + 1153),
  ] as const;
  const sampleDenseGrass = (u: number, v: number): Geometry => {
    const fu = fract(u),
      fv = fract(v);
    const thatch = tileNoiseInt(fu, fv, thatchFreq, thatchFreq, seed + 131);
    const n1 = tileNoiseInt(fu, fv, gritF1, gritF1, seed + 257);
    const grit =
      gritF2 > gritF1
        ? (n1 * 0.62 + tileNoiseInt(fu, fv, gritF2, gritF2, seed + 330) * 0.38 - 0.5) *
          2 *
          noiseScale
        : (n1 - 0.5) * 2 * noiseScale;
    const baseH = 0.22 + thatch * 0.08 - 0.23 * (1 - smoothstep(0.05, 0.25, thatch)) + grit * 0.018;

    const acc: BladeAccum = { cov: 0, height: 0, tint: 0, tip: 0, dry: 0 };

    evalBladePassTable(fu, fv, passes[0], acc);
    evalBladePassTable(fu, fv, passes[1], acc);
    evalBladePassTable(fu, fv, passes[2], acc);

    const cov = smoothstep(0.08, 0.72, acc.cov);
    const inv = acc.cov > 1e-5 ? 1 / acc.cov : 0;
    const bH = acc.height * inv;
    const bTint = inv > 0 ? acc.tint * inv : 0.5;
    const bTip = acc.tip * inv;
    const bDry = acc.dry * inv;
    return {
      floor: baseH,
      face: cov,
      elevation: 0.3 + Math.pow(bH, 1.6) * 1.2,
      detail:
        Math.round(lerp(-0.38 + thatch * 0.32, bTip * 0.56 - 0.15 + (bTint - 0.5) * 0.5, cov) * 8) /
        8,
      grain: bDry * cov * bTip * 0.4,
    };
  };
  return compose(
    ctx,
    false,
    { ...natural, joint: 0, detailGain: 0.76, contrast: 0.22 },
    sampleDenseGrass,
  );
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
