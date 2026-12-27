import type { Geometry } from './compose';
import { lerp, smoothstep } from '@ashfox/internal-contracts';

import { fract, periodicFbm2 } from '../../procedural/noise';
import {
  edgeDist,
  evalVoronoiGrid,
  getVoronoiGrid,
  nyquistFreq,
  signedHash,
  tileNoiseInt,
  wrapIdx,
  type MaterialContext,
  type VoronoiOut,
} from './shared';

const sandVorOut: VoronoiOut = { f1Sq: 0, f2Sq: 0, f1: 0, edge: 0, cellHash: 0, cellHash2: 0 };

export const sampleRoofTiles = (
  u: number,
  v: number,
  scale: number,
  widthPx: number,
  clay: boolean,
  { size, seed }: MaterialContext,
): Geometry => {
  const cells = Math.max(2, Math.round(scale * 2));
  const y = v * cells;
  const row = wrapIdx(Math.floor(y), cells);
  const x = u * cells + (row % 2) * 0.5;
  const col = wrapIdx(Math.floor(x), cells);
  const fx = fract(x),
    fy = fract(y);
  const barrel = clay ? Math.pow(Math.sin(fx * Math.PI), 0.7) * 0.42 : 0;
  const slope = lerp(0.76, 0.26, fy) + barrel;
  const tilt = signedHash(col, row, seed + 131) * 0.055 * (fx - 0.5);
  return {
    edge: (Math.min(edgeDist(x), fy) * size) / cells - widthPx * 0.5,
    bevel: (0.11 * size) / cells,
    elevation: slope + tilt,
    texture: (slope - 0.5) * 0.16,
    unit: signedHash(col, row, seed + 41),
    grain: signedHash(col, row, seed + 97),
  };
};

/** Exact C4-symmetric sand with isotropic multi-scale mineral grains and soft quartz micro-glint. */
export const sampleSandRipples = (
  u: number,
  v: number,
  scale: number,
  ctx: MaterialContext,
): Geometry => {
  const { seed, size } = ctx;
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

  const macro = hollow * 0.46 + meso * 0.34 + cluster * 0.2;
  return {
    elevation: 0.32 + macro * 0.34 + grainBump * 0.08,
    texture: -0.04 + macro * 0.14 + (grainBump - 0.35) * 0.04,
    grain: (grains.cellHash2 + cluster - 1) * 0.28,
  };
};

/** Deeply furrowed elongated vertical fibrous tree bark ridges (zero Voronoi polygon webs). */
export const sampleBarkPlates = (
  u: number,
  v: number,
  scale: number,
  ctx: MaterialContext,
): Geometry => {
  const { seed, size } = ctx;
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
  const ridges = (fiber - 0.5) * 0.18 + (flake - 0.5) * 0.12;
  return {
    elevation: 0.26 + ridgeMask * 0.46 + ridges,
    face: ridgeMask,
    floor: 0.05 + subRidge * 0.14,
    texture: -0.08 + ridgeMask * 0.24 + (ridges * 2) / 3,
  };
};

/** Bundled oriented fibers for thatch, cloth, and raw timber grain. */
export const sampleFiberBundles = (
  u: number,
  v: number,
  scale: number,
  ctx: MaterialContext,
): Geometry => {
  const { seed, size } = ctx;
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
  return {
    elevation: 0.2 + groove * 0.48 + (fine - 0.5) * 0.14,
    texture: -0.1 + groove * 0.26 + (fine - 0.5) * 0.1,
  };
};

/** Crisp carved architectural ashlar / coffered molding frame with mortar/groove contrast. */
export const sampleFrame = (
  u: number,
  v: number,
  border: number,
  recess: number,
  grooveWidthUv: number,
  jointDepth: number,
  scale: number,
): Geometry => {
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
  return { elevation: h, texture: -0.08 + h * 0.24, face: 1 - grooveMask, floor: h };
};
