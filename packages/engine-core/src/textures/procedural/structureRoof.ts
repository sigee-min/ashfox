import { clamp01 } from '@ashfox/internal-contracts';
import type { LinearTriple } from './contract';
import {
  fract,
  lerp,
  mixRgb,
  periodicFbm2,
  periodicVoronoi2,
  scaleRgb,
  smoothstep,
  warpedFbm2,
} from './noise';
import { hashTileCell, hex, texel, type StructureTileFn } from './structureBase';

/**
 * Overlapping slate shingles / deepslate tiles with beveled course lips,
 * underside course drop shadows, cleavage grain, and subtle lichen speckles.
 */
const sampleShingles =
  (dark: LinearTriple, mid: LinearTriple, light: LinearTriple, baseSeed: number): StructureTileFn =>
  (u, v, seed, variant) => {
    const courses = 4;
    const cols = 3;
    const sOff = (variant & 3) * 0.25 + (seed % 73) * 0.013;
    const row = Math.floor(v * courses);
    const shiftedU = fract(u + (row % 2) * (0.5 / cols) + sOff);
    const col = Math.floor(shiftedU * cols);
    const lu = fract(shiftedU * cols);
    const lv = fract(v * courses);

    // Overlap drop shadow right below the course lip (lv in [0..0.22])
    const underShadow = smoothstep(0.0, 0.22, lv);
    // Raised beveled course lip at bottom of each shingle (lv near 1)
    const courseGap = smoothstep(0.03, 0.1, 1 - lv);
    const sideGap = smoothstep(0.025, 0.08, Math.min(lu, 1 - lu));
    const mask = courseGap * sideGap;

    const cleave = warpedFbm2(u + sOff, v, 8, 12, 0.06, 3, baseSeed + 19);
    const rand = hashTileCell(col + variant * 7, row, seed + baseSeed);
    let tone = mixRgb(dark, mid, smoothstep(0.15, 0.85, rand * 0.6 + cleave * 0.4));
    tone = mixRgb(tone, light, smoothstep(0.55, 0.92, cleave) * 0.45);
    // Crisp sunlit lip just above the bottom edge + underside drop shadow below
    const lipHighlight = smoothstep(0.76, 0.9, lv) * (1 - smoothstep(0.92, 0.99, lv));
    tone = scaleRgb(tone, (0.68 + 0.32 * underShadow) * (1 + lipHighlight * 0.18));
    const rgb = mixRgb(hex('#23272e'), tone, mask);

    const h = clamp01(0.14 + mask * (0.28 + lv * 0.46 + cleave * 0.12));
    const r = lerp(0.88, 0.68 - cleave * 0.08, mask);
    return texel(rgb, h, r);
  };

export const sampleDeepslateTiles = sampleShingles(
  hex('#393f49'),
  hex('#49505b'),
  hex('#5c6470'),
  6101,
);

export const sampleSlateShingles = sampleShingles(
  hex('#434954'),
  hex('#545b67'),
  hex('#68707d'),
  6151,
);

export const sampleHaySide: StructureTileFn = (u, v, seed, variant) => {
  const isBand = (v >= 0.24 && v <= 0.34) || (v >= 0.68 && v <= 0.78);
  if (isBand) {
    const weave = periodicFbm2(u, v, 20, 8, 2, 6203);
    return texel(mixRgb(hex('#752621'), hex('#96352e'), weave), 0.82, 0.88);
  }
  const bundle = Math.floor(u * 8);
  const lu = fract(u * 8);
  const lv = fract(v * 2 + (bundle % 2) * 0.5);
  const seam =
    smoothstep(0.04, 0.12, Math.min(lu, 1 - lu)) * smoothstep(0.03, 0.1, Math.min(lv, 1 - lv));
  const straw = periodicFbm2(u + (variant & 1) * 0.25, v, 28, 6, 3, 6247 + (seed % 31));
  const rgb = mixRgb(hex('#9c7e22'), hex('#d6b647'), seam * (0.45 + straw * 0.55));
  return texel(rgb, 0.18 + seam * (0.42 + straw * 0.32), 0.94 - straw * 0.08);
};

export const sampleLeaves: StructureTileFn = (u, v, seed, variant) => {
  const sOff = (variant & 3) * 0.25 + (seed % 43) * 0.017;
  const vor = periodicVoronoi2(u + sOff, v + sOff * 0.5, 5, 5, 0.85, 6301);
  const vein = periodicFbm2(u, v, 16, 16, 3, 6337);
  const dome = smoothstep(0.54, 0.08, vor.f1);
  const alpha: 0 | 255 = vor.edge > 0.065 || vor.f1 < 0.38 ? 255 : 0;
  const tone = mixRgb(hex('#2f5a21'), hex('#568f3c'), clamp01(dome * 0.65 + vein * 0.35));
  return texel(tone, 0.2 + dome * 0.72, 0.86 - dome * 0.16, 0, alpha);
};

export const sampleDirt: StructureTileFn = (u, v, seed, variant) => {
  const sOff = (variant & 3) * 0.25 + (seed % 37) * 0.019;
  const clod = warpedFbm2(u + sOff, v, 7, 7, 0.09, 4, 6403);
  const grit = periodicVoronoi2(u + sOff, v, 10, 10, 0.9, 6449);
  const rgb = mixRgb(hex('#5f422c'), hex('#845d3f'), smoothstep(0.2, 0.85, clod));
  const h = 0.22 + clod * 0.48 + (1 - smoothstep(0.05, 0.28, grit.f1)) * 0.22;
  return texel(rgb, h, 0.94 - clod * 0.08);
};

export const sampleGrassTop: StructureTileFn = (u, v, seed, variant) => {
  const sOff = (variant & 3) * 0.25 + (seed % 41) * 0.017;
  const blade = periodicFbm2(u + sOff, v, 18, 18, 3, 6509);
  const patch = warpedFbm2(u + sOff, v, 5, 5, 0.08, 3, 6547);
  const rgb = mixRgb(
    hex('#42662f'),
    hex('#638c46'),
    smoothstep(0.22, 0.82, patch * 0.6 + blade * 0.4),
  );
  return texel(rgb, 0.26 + blade * 0.52 + patch * 0.14, 0.9 - blade * 0.1);
};

export const sampleGrassSide: StructureTileFn = (u, v, seed, variant) => {
  const edge = 0.24 + (periodicFbm2(u, 0.1, 8, 2, 2, 6581) - 0.5) * 0.12;
  if (v <= edge) return sampleGrassTop(u, v, seed, variant);
  return sampleDirt(u, v, seed, variant);
};
