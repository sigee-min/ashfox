import { smoothstep } from '@ashfox/internal-contracts';
import { hash2d } from '../../../math/noise';
import { fract } from '../../procedural/noise';
import type { Geometry } from './compose';
import {
  c4Fbm2,
  evalVoronoiGrid,
  getVoronoiGrid,
  nyquistFreq,
  signedHash,
  tileNoiseInt,
  wrapIdx,
  type MaterialContext,
  type VoronoiOut,
} from './shared';
const rockVor1: VoronoiOut = { f1Sq: 0, f2Sq: 0, f1: 0, edge: 0, cellHash: 0, cellHash2: 0 };
const rockVor2: VoronoiOut = { f1Sq: 0, f2Sq: 0, f1: 0, edge: 0, cellHash: 0, cellHash2: 0 };

/** Stepped sedimentary bedding planes with angular shelf ledges, cleavage fractures and joint masks. */
export const sampleStratifiedRock = (
  u: number,
  v: number,
  scale: number,
  ctx: MaterialContext,
): Geometry => {
  const { seed, size } = ctx;
  const strata = Math.max(4, Math.round(scale * 1.4));
  // Subtle irregular cliff drift breaks uniform stripes while staying toroidal.
  const warp =
    (tileNoiseInt(u, v, 3, 2, seed + 17) - 0.5) * 0.11 +
    (tileNoiseInt(u, v, 7, 4, seed + 43) - 0.5) * 0.055;
  const sv = fract(v + warp) * strata;
  const band = wrapIdx(Math.floor(sv), strata);
  const f = fract(sv);

  const shelfEdge = smoothstep(0.015, 0.13, f);
  const shelfDrop = smoothstep(0.84, 0.99, f);
  const shelfMask = shelfEdge * (1 - shelfDrop * 0.55);
  const bandH = signedHash(0, band, seed + 71) * 0.18;
  const grain = signedHash(0, band, seed + 109);

  const cols = Math.max(2, Math.round(strata * 0.45));
  const jx =
    (u +
      hash2d(0, band, seed + 131) * 0.92 +
      (tileNoiseInt(u, v, 4, strata, seed + 149) - 0.5) * 0.24) *
    cols;
  const jCol = wrapIdx(Math.floor(jx), cols);
  const jEdge = Math.min(fract(jx), 1 - fract(jx));
  const crackJitter = (tileNoiseInt(u, v, cols * 6, strata * 3, seed + 163) - 0.5) * 0.05;
  const hasJoint = hash2d(jCol, band, seed + 193) > 0.58 ? 1 : 0;
  const jointMask = hasJoint * (1 - smoothstep(0.008, 0.032, jEdge + crackJitter));

  const lam = tileNoiseInt(u, v, 6, nyquistFreq(strata * 10, size, 0.34), seed + 227);
  const blockTilt = signedHash(jCol, band, seed + 281) * 0.06 * (fract(jx) - 0.5);

  return {
    elevation: 0.34 + bandH + blockTilt + (lam - 0.5) * 0.12,
    slope: shelfMask,
    unit: bandH / 0.18,
    grain,
    face: 1 - jointMask * 0.78,
    floor: 0.16,
    detail: lam - 0.5,
  };
};

/** Exact C4-symmetric angular fractured rock facets with worn mineral aggregate (zero streaks). */
export const sampleFracturedRock = (
  u: number,
  v: number,
  scale: number,
  ctx: MaterialContext,
  width = 0.053,
  depth = 0.45,
): Geometry => {
  const { seed } = ctx;
  const cells = Math.max(3, Math.round(scale));
  const c2 = cells * 2;
  evalVoronoiGrid(u, v, getVoronoiGrid(cells, cells, 0.86, seed, true), rockVor1);
  evalVoronoiGrid(u, v, getVoronoiGrid(c2, c2, 0.9, seed + 139, true), rockVor2);
  const primary = rockVor1;
  const secondary = rockVor2;
  const meso = tileNoiseInt(u, v, cells * 3, cells * 3, seed + 191, true);

  const isStrongSeam = primary.cellHash > 0.66 ? 0.72 : 0.08;
  const edgeMask = width > 0 ? smoothstep(0, width, primary.edge) : 1;
  const seamWeight = (1 - edgeMask) * isStrongSeam;
  const bevel = Math.pow(smoothstep(0.01, 0.24, primary.edge), 0.72);
  const subCrack =
    (1 - smoothstep(0.006, 0.03, secondary.edge)) * (secondary.cellHash > 0.72 ? 0.26 : 0);

  const plateVar = primary.cellHash * 2 - 1;
  const plateWarm = primary.cellHash2 * 2 - 1;
  const facet = (Math.floor(primary.cellHash * 4) / 4 - 0.375) * 0.24;

  return {
    elevation: 0.36 + plateVar * 0.08 + facet + (meso - 0.5) * 0.12 - subCrack * 0.12,
    unit: plateVar,
    grain: plateWarm,
    slope: bevel,
    detail: meso - 0.5 - seamWeight * 0.65,
    face: 1 - seamWeight * depth,
  };
};

/** Exact C4-symmetric stone / plaster / concrete / clay with isotropic mineral grain (zero streaks). */
export const sampleMineralSurface = (
  u: number,
  v: number,
  scale: number,
  octaves: number,
  ctx: MaterialContext,
): Geometry => {
  const { seed, noiseScale } = ctx;

  const cells = Math.round(scale * 9) + 1;
  const meso = (tileNoiseInt(u, v, cells, cells, seed + 149, true) - 0.5) * noiseScale;
  const trowel = (c4Fbm2(u, v, cells + 6, octaves, seed + 53) - 0.5) * noiseScale;

  return {
    elevation: 0.5 + meso * 0.035 + trowel * 0.045,
    detail: Math.round((meso * 0.68 + trowel * 0.55) * 5) / 5,
    grain: trowel * 0.5,
  };
};

/** Crumbly soil, asphalt, snow & ash with mineral grit and chipped gravel. */
export const sampleSoil = (
  c4: boolean,
  bright: boolean,
  u: number,
  v: number,
  scale: number,
  ctx: MaterialContext,
): Geometry => {
  const { seed, size, noiseScale } = ctx;
  const pebFreq = Math.max(3, Math.round(scale * 0.36));
  const crumb = tileNoiseInt(u, v, pebFreq, pebFreq, seed + 17, c4);
  const midFreq = nyquistFreq(34, size, 0.28);
  const mid = tileNoiseInt(u, v, midFreq, midFreq, seed + 59, c4);
  const f = nyquistFreq(104, size, 0.42);
  const grit = (tileNoiseInt(u, v, f, f, seed + 179, c4) - 0.5) * 2 * noiseScale;
  if (bright) {
    const drift = tileNoiseInt(u, v, 6, 6, seed + 17, c4) * 0.52 + crumb * 0.28 + mid * 0.2;
    return {
      elevation: 0.38 + drift * 0.36 + grit * 0.02,
      detail: drift - 0.35 + grit * 0.2,
    };
  }
  evalVoronoiGrid(u, v, getVoronoiGrid(pebFreq, pebFreq, 0.94, seed + 83, c4), rockVor1, true);
  const pebble = rockVor1.cellHash > 0.82 ? 1 - smoothstep(0.08, 0.2, rockVor1.f1) : 0;
  return {
    elevation: 0.26 + crumb * 0.24 + mid * 0.2 + grit * 0.06 + pebble * 0.1,
    detail: crumb - 0.83 + mid * 0.67 + grit * 0.42 + pebble * 0.67,
  };
};
