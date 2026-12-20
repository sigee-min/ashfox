import { clamp01, lerp, smoothstep } from '@ashfox/internal-contracts';
import { hash2d } from '../../../math/noise';
import type { LinearTriple } from '../../procedural/contract';
import { fract, mixRgb, periodicVoronoi2 } from '../../procedural/noise';
import {
  calibrateDiffuse,
  clampRgb,
  microGrit,
  nyquistFreq,
  quantizeRgb,
  sampleRamp,
  scaleRgb,
  tileValueNoise,
  type MaterialContext,
  type MaterialSample,
} from './shared';

interface BladeHit {
  height: number;
  tint: number;
  tip: number;
  dry: number;
  ridge: number;
}

const TWO_PI = Math.PI * 2;
const wrapNeighbor = (v: number, n: number): number => (v < 0 ? v + n : v >= n ? v - n : v);

const evalBladePass = (
  u: number,
  v: number,
  cells: number,
  widthScale: number,
  lenScale: number,
  phase: number,
  seed: number,
  out: BladeHit,
): void => {
  const gx = u * cells;
  const gy = v * cells;
  const cx0 = Math.floor(gx);
  const cy0 = Math.floor(gy);
  for (let oy = -1; oy <= 1; oy += 1) {
    const ry = cy0 + oy;
    const iy = wrapNeighbor(ry, cells);
    for (let ox = -1; ox <= 1; ox += 1) {
      const rx = cx0 + ox;
      const ix = wrapNeighbor(rx, cells);
      const px = rx + 0.5 + (hash2d(ix, iy, seed) - 0.5) * 0.92;
      const py = ry + 0.5 + (hash2d(ix, iy, seed + 19) - 0.5) * 0.92;
      const angle = (hash2d(ix, iy, seed + 37) + phase) * TWO_PI;
      const ca = Math.cos(angle);
      const sa = Math.sin(angle);
      const dx = gx - px;
      const dy = gy - py;
      const halfLen = (0.5 + 0.3 * hash2d(ix, iy, seed + 61)) * lenScale;
      const along = dx * ca + dy * sa;
      if (Math.abs(along) > halfLen) continue;
      const t = (along / halfLen + 1) * 0.5;
      const bend = (hash2d(ix, iy, seed + 97) - 0.5) * 0.62;
      const perp = -dx * sa + dy * ca - bend * (t * t - 0.25) * halfLen;
      const halfW = widthScale * (0.76 + 0.48 * hash2d(ix, iy, seed + 79));
      const wAt = halfW * smoothstep(0.0, 0.2, t) * (1 - Math.pow(t, 1.5) * 0.92);
      if (wAt <= 1e-4 || Math.abs(perp) >= wAt) continue;
      const ridge = 1 - Math.abs(perp) / wAt;
      const peak = 0.38 + 0.6 * hash2d(ix, iy, seed + 127);
      const h = peak * (0.32 + 0.68 * t) * (0.45 + 0.55 * ridge);
      if (h > out.height) {
        out.height = h;
        out.tint = hash2d(ix, iy, seed + 163);
        out.tip = t;
        out.dry = hash2d(ix, iy, seed + 211) > 0.9 ? 1 : 0;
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
  const baseCells = Math.max(9, Math.round(scale * 0.9));

  const resScale = size >= 512 ? 2 : 1;
  const thatchFreq = nyquistFreq(baseCells * 2 * resScale, size, 0.34);
  const thatch = tileValueNoise(fu, fv, thatchFreq, thatchFreq, seed + 131);
  const grit = microGrit(fu, fv, baseCells * 3 * resScale, seed + 257, size) * noiseScale;
  const baseH = 0.16 + thatch * 0.14 + grit * 0.03;

  // 3 dense wide-coverage overlapping strata for crisp readability at both near and mid range.
  const hit: BladeHit = { height: 0, tint: 0.5, tip: 0, dry: 0, ridge: 0 };
  evalBladePass(fu, fv, Math.round(baseCells * 1.6), 0.25, 0.96, phase + 0.07, seed + 11, hit);
  evalBladePass(fu, fv, Math.round(baseCells * 1.2), 0.23, 1.1, phase + 0.36, seed + 577, hit);
  evalBladePass(fu, fv, baseCells, 0.21, 1.22, phase + 0.68, seed + 1153, hit);

  const hasBlade = hit.height > baseH;
  const height = clamp01(hasBlade ? 0.22 + hit.height * 0.74 + grit * 0.025 : baseH);

  const toneT = clamp01(
    hasBlade
      ? 0.2 + hit.tip * 0.68 + (hit.tint - 0.5) * 0.32 + (hit.ridge - 0.5) * 0.14
      : 0.1 + thatch * 0.16,
  );
  const baseRgb = sampleRamp(colors, toneT, quantizeSteps);
  const dryTint: LinearTriple = [
    baseRgb[0] * 1.28 + 0.02,
    baseRgb[1] * 1.32 + 0.025,
    baseRgb[2] * 0.55,
  ];
  const tinted = hasBlade && hit.dry > 0 ? mixRgb(baseRgb, dryTint, hit.tip * 0.55) : baseRgb;
  const shadow = hasBlade ? 0.72 + hit.tip * 0.44 : 0.52 + thatch * 0.22;
  const rgb = calibrateDiffuse(
    quantizeRgb(
      clampRgb(tinted[0] * shadow, tinted[1] * shadow, tinted[2] * shadow),
      quantizeSteps,
    ),
    colors,
  );

  const roughness = clamp01(hasBlade ? 0.86 - hit.tip * 0.18 - hit.ridge * 0.05 : 0.96);
  return { height, rgb, roughness };
};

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
  const wx = (tileValueNoise(u, v, pebFreq * 2, pebFreq * 2, seed + 37) - 0.5) * 0.024;
  const wy = (tileValueNoise(u, v, pebFreq * 2, pebFreq * 2, seed + 71) - 0.5) * 0.024;
  const vPeb = periodicVoronoi2(fract(u + wx), fract(v + wy), pebFreq, pebFreq, 0.94, seed + 83);
  const crumb = tileValueNoise(u, v, 12, 12, seed + 17);
  const midCrumb = tileValueNoise(
    u,
    v,
    nyquistFreq(34 * resScale, size, 0.28),
    nyquistFreq(34 * resScale, size, 0.28),
    seed + 59,
  );
  const grit = microGrit(u, v, 52 * resScale, seed + 179, size) * noiseScale;
  const fineFreq = nyquistFreq(108 * resScale, size, 0.36);
  const fine = tileValueNoise(u, v, fineFreq, fineFreq, seed + 263) - 0.5;

  const mid = colors[Math.floor(colors.length / 2)]!;
  const isBrightMineral = 0.2126 * mid[0] + 0.7152 * mid[1] + 0.0722 * mid[2] > 0.42;
  if (isBrightMineral) {
    const drift = tileValueNoise(u, v, 6, 6, seed + 17) * 0.52 + crumb * 0.28 + midCrumb * 0.2;
    const height = clamp01(0.38 + drift * 0.36 + grit * 0.055 + fine * 0.038);
    const base = sampleRamp(colors, clamp01(0.3 + drift * 0.55 + grit * 0.09), quantizeSteps);
    const rgb = calibrateDiffuse(
      quantizeRgb(scaleRgb(base, 0.95 + drift * 0.09 + fine * 0.045), quantizeSteps),
      colors,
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
  const darkHumus = scaleRgb(colors[0]!, 0.72);
  const earthRgb = mixRgb(darkHumus, base, 0.45 + crumb * 0.55);
  const pebRgb = scaleRgb(colors[colors.length - 1]!, 0.88 + vPeb.cellHash2 * 0.24);
  const rgb = calibrateDiffuse(
    quantizeRgb(
      scaleRgb(mixRgb(earthRgb, pebRgb, pebMask * 0.58), 1 + grit * 0.1 + fine * 0.1),
      quantizeSteps,
    ),
    colors,
  );
  const roughness = clamp01(lerp(0.96 - midCrumb * 0.08 + grit * 0.05, 0.7, pebMask));
  return { height, rgb, roughness };
};
