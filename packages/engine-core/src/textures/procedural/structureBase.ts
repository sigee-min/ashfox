import { clamp01, lerp, smoothstep } from '@ashfox/internal-contracts';
import { hash2d } from '../../math/noise';
import { hexToLinear } from '../colorSpace';
import type { LinearTriple } from './contract';
import { fract, mixRgb, periodicFbm2, periodicVoronoi2, scaleRgb, warpedFbm2 } from './noise';

export interface StructureTexel {
  readonly rgb: LinearTriple;
  readonly height: number;
  readonly roughness: number;
  readonly metallic?: number;
  readonly alpha?: 0 | 255;
}

export type StructureTileFn = (u: number, v: number, seed: number) => StructureTexel;

const clampUnit = (v: number): number => (v < 0 ? 0 : v > 1 ? 1 : v);
const clampRough = (v: number): number => (v < 0.04 ? 0.04 : v > 1 ? 1 : v);

export const texel = (
  rgb: LinearTriple,
  height: number,
  roughness: number,
  metallic?: number,
  alpha: 0 | 255 = 255,
): StructureTexel => ({
  rgb,
  height: clampUnit(height),
  roughness: clampRough(roughness),
  metallic,
  alpha,
});

const HEX_LINEAR_CACHE = new Map<string, LinearTriple>();

export const hex = (code: string): LinearTriple => {
  let hit = HEX_LINEAR_CACHE.get(code);
  if (!hit) {
    hit = hexToLinear(code);
    if (HEX_LINEAR_CACHE.size < 512) HEX_LINEAR_CACHE.set(code, hit);
  }
  return hit;
};

interface MasonryParams {
  readonly dark: LinearTriple;
  readonly mid: LinearTriple;
  readonly light: LinearTriple;
  readonly mortar: LinearTriple;
  readonly courses: number;
  readonly cols: number;
  readonly mortarWidth: number;
  readonly moss?: boolean;
  readonly roughBase: number;
  readonly metallic?: number;
  readonly baseSeed: number;
}

/** Shared running-bond cut stone / brick masonry sampler with bevelled faces and micro-pitting. */
export const sampleMasonryCourse = (
  u: number,
  v: number,
  seed: number,
  p: MasonryParams,
): StructureTexel => {
  const sOff = (seed % 97) * 0.013;
  const warpU = (periodicFbm2(u + sOff, v, 8, 8, 2, p.baseSeed + 11) - 0.5) * 0.016;
  const warpV = (periodicFbm2(u, v + sOff, 8, 8, 2, p.baseSeed + 23) - 0.5) * 0.014;
  const wu = fract(u + warpU);
  const wv = fract(v + warpV);
  const row = Math.floor(wv * p.courses);
  const rowU = fract(wu + (row % 2) * (0.5 / p.cols));
  const col = Math.floor(rowU * p.cols);
  const localU = fract(rowU * p.cols);
  const localV = fract(wv * p.courses);
  const edge = Math.min(
    Math.min(localU, 1 - localU) * (p.courses / p.cols),
    Math.min(localV, 1 - localV),
  );
  const bevel = smoothstep(p.mortarWidth, p.mortarWidth + 0.085, edge);
  const faceFlat = smoothstep(p.mortarWidth + 0.04, p.mortarWidth + 0.19, edge);

  const cellRand = hash2d(col, row, seed + p.baseSeed);
  const grain = warpedFbm2(u + sOff, v, 10, 10, 0.07, 3, p.baseSeed + 41);
  const pit = periodicVoronoi2(u, v, 14, 14, 0.85, p.baseSeed + 71);
  const pitDip = (1 - smoothstep(0.06, 0.22, pit.f1)) * (pit.cellHash > 0.62 ? 0.14 : 0);

  let stone = mixRgb(p.dark, p.mid, smoothstep(0.15, 0.85, cellRand * 0.65 + grain * 0.35));
  stone = mixRgb(stone, p.light, smoothstep(0.5, 0.92, grain) * 0.52);
  stone = scaleRgb(stone, 0.92 + 0.1 * faceFlat - pitDip * 0.35);

  let rgb = mixRgb(p.mortar, stone, bevel);
  let h =
    bevel *
    (0.55 +
      faceFlat * 0.1 +
      grain * 0.12 -
      pitDip +
      0.32 * Math.sin(localU * Math.PI * 10 + grain * 5) * Math.cos(localV * Math.PI * 6));
  let r = p.roughBase - bevel * 0.1 - grain * 0.06 + pitDip * 0.15;

  if (p.moss) {
    const mossF = periodicFbm2(u + 0.3, v + 0.2, 6, 6, 3, p.baseSeed + 97);
    const mossMask = smoothstep(0.56, 0.82, mossF + (1 - bevel) * 0.24);
    const mossCol = mixRgb(hex('#3e5d2c'), hex('#567a3b'), grain);
    rgb = mixRgb(rgb, mossCol, mossMask * 0.82);
    h = lerp(h, clamp01(h + 0.08), mossMask);
    r = lerp(r, 0.93, mossMask);
  }
  return texel(rgb, h, r, p.metallic);
};

interface CobbleKernelParams {
  readonly dark: LinearTriple;
  readonly mid: LinearTriple;
  readonly light: LinearTriple;
  readonly mortar: LinearTriple;
  readonly cells: number;
  readonly jitter?: number;
  readonly moss?: boolean;
  readonly baseSeed: number;
}

/**
 * Canonical toroidal border-safe Voronoi cobble kernel shared by structure cobblestone,
 * mossy cobblestone, and world cobble roads.
 */
export const sampleCobbleKernel = (
  u: number,
  v: number,
  seed: number,
  p: CobbleKernelParams,
): StructureTexel => {
  const vor = periodicVoronoi2(
    u,
    v,
    p.cells,
    p.cells,
    p.jitter ?? 0.78,
    p.baseSeed + (seed | 0),
    true,
  );
  const grain = warpedFbm2(u, v, 10, 10, 0.06, 3, p.baseSeed + 37);
  const mask = smoothstep(0.05, 0.15, vor.edge);
  const dome = Math.sqrt(clamp01(1 - Math.pow(vor.f1 / 0.58, 2)));
  const stoneTone = vor.cellHash < 0.32 ? p.dark : vor.cellHash < 0.72 ? p.mid : p.light;
  const stone = scaleRgb(mixRgb(stoneTone, p.light, grain * 0.28), 0.86 + dome * 0.18);
  let rgb = mixRgb(p.mortar, stone, mask);
  const h = mask * (0.08 + dome * 0.82 + grain * 0.15);
  let r = 0.93 - mask * (0.12 + dome * 0.08) - grain * 0.04;

  if (p.moss) {
    const mossN = periodicFbm2(u + 0.17, v + 0.43, 6, 6, 3, p.baseSeed + 83);
    const crevice = clamp01(1 - mask * (0.35 + 0.65 * dome));
    const mossMask = smoothstep(0.5, 0.78, mossN * 0.55 + crevice * 0.65);
    rgb = mixRgb(rgb, mixRgb(hex('#3d5e2b'), hex('#567b3c'), grain), mossMask * 0.84);
    r = lerp(r, 0.94, mossMask);
  }
  return texel(rgb, h, r);
};

/** Shared Voronoi fieldstone cobble sampler with domed stones and lime mortar beds. */
export const sampleCobbleField = (
  u: number,
  v: number,
  seed: number,
  p: CobbleKernelParams,
): StructureTexel => sampleCobbleKernel(u, v, seed, p);

interface PlankParams {
  readonly dark: LinearTriple;
  readonly mid: LinearTriple;
  readonly light: LinearTriple;
  readonly seam: LinearTriple;
  readonly planks: number;
  readonly vertical?: boolean;
  readonly baseSeed: number;
}

/** Shared domain-warped timber plank sampler with butt joints and chamfered seams. */
export const sampleWoodPlanks = (
  u: number,
  v: number,
  seed: number,
  p: PlankParams,
): StructureTexel => {
  const au = p.vertical ? v : u;
  const av = p.vertical ? u : v;
  const sOff = (seed % 61) * 0.019;
  const plankIdx = Math.floor(av * p.planks);
  const localV = fract(av * p.planks);
  const jointShift = 0.12 + hash2d(plankIdx, 0, seed + p.baseSeed) * 0.76;
  const localU = fract(au + jointShift);
  const seamV = Math.min(localV, 1 - localV);
  const seamU = Math.min(localU, 1 - localU) / p.planks;
  const seam = smoothstep(0.028, 0.085, Math.min(seamV, seamU));

  const warp = (periodicFbm2(au + sOff, av, 4, 12, 2, p.baseSeed + 17) - 0.5) * 0.18;
  const ring = Math.sin((localV * 3.2 + warp * 4.5) * Math.PI * 2) * 0.5 + 0.5;
  const fiber = periodicFbm2(au + sOff, av, 4, 28, 3, p.baseSeed + 43);
  const plankTone = hash2d(plankIdx + 11, 0, seed + p.baseSeed + 5);
  const base = mixRgb(p.dark, p.mid, 0.35 + plankTone * 0.65);
  const grained = mixRgb(base, p.light, smoothstep(0.22, 0.88, ring * 0.58 + fiber * 0.42) * 0.48);

  const rgb = mixRgb(p.seam, grained, seam);
  const h = seam * (0.63 + ring * 0.3 + fiber * 0.07);
  const r = 0.88 - seam * 0.1 - ring * 0.06;
  return texel(rgb, h, r);
};
