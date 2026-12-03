import { clamp01 } from '@ashfox/internal-contracts';
import { hexToOklch, oklchToHex } from './oklch';

export interface CurvatureRegionSpec {
  readonly x: number;
  readonly y: number;
  readonly width: number;
  readonly height: number;
  readonly isBoxFace: boolean;
  readonly density?: number;
}

export interface ChartCurvatureMask {
  readonly convex: Float32Array;
  readonly concave: Float32Array;
}

const wearChipWeight = (x: number, y: number, w: number, h: number): number => {
  let v =
    (Math.imul(x + 17, 0x9e3779b1) ^
      Math.imul(y + 31, 0x85ebca6b) ^
      Math.imul(w * 29 + h, 0xc2b2ae35)) >>>
    0;
  v ^= v >>> 15;
  v = Math.imul(v, 0x2c1b3c6d) >>> 0;
  const norm = ((v ^ (v >>> 12)) & 0xffff) / 0xffff;
  return 0.55 + 0.45 * norm;
};

const rawConvexEdgeWeight = (lx: number, ly: number, region: CurvatureRegionSpec): number => {
  const { width, height, isBoxFace } = region;
  if (width < 2 || height < 2) return 0;
  const dist = Math.min(lx, ly, width - 1 - lx, height - 1 - ly);
  const reach = (region.density ?? 1) >= 2 && width >= 4 && height >= 4 ? 1 : 0;
  if (dist > reach) return 0;
  const base = dist === 0 ? (isBoxFace ? 1.0 : 0.55) : 0.4;
  return base * wearChipWeight(lx, ly, width, height);
};

const bakeRegionCurvature = (
  region: CurvatureRegionSpec,
  chartWidth: number,
  aoGrid: Uint8Array,
  bentAo: Float32Array | undefined,
  mask: ChartCurvatureMask,
): void => {
  for (let ly = 0; ly < region.height; ly += 1) {
    for (let lx = 0; lx < region.width; lx += 1) {
      const idx = (region.y + ly) * chartWidth + (region.x + lx);
      const aoStep = aoGrid[idx] ?? 0;
      const bent = bentAo?.[idx] ?? 0;
      const concave = clamp01(Math.max(bent, aoStep * 0.45));
      const convex = clamp01(rawConvexEdgeWeight(lx, ly, region) * (1 - concave));
      if (convex > mask.convex[idx]!) mask.convex[idx] = convex;
      if (concave > mask.concave[idx]!) mask.concave[idx] = concave;
    }
  }
};

/**
 * Project 3D dihedral convex edge weights and concave Bent-AO crease masks
 * onto a chart's texture grid.
 */
export const bakeChartCurvatureMask = (
  chartWidth: number,
  chartHeight: number,
  regions: readonly CurvatureRegionSpec[],
  aoGrid: Uint8Array,
  bentAo?: Float32Array,
): ChartCurvatureMask => {
  const len = chartWidth * chartHeight;
  const mask: ChartCurvatureMask = {
    convex: new Float32Array(len),
    concave: new Float32Array(len),
  };
  for (const region of regions) {
    bakeRegionCurvature(region, chartWidth, aoGrid, bentAo, mask);
  }
  return mask;
};

/** Apply convex edge-wear OKLCH lightness lift and concave Bent-AO darkening to a hex color. */
export const applyCurvatureOklch = (
  hex: string,
  convex: number,
  concave: number,
  edgeWear: number,
): string => {
  if (edgeWear <= 0 || (convex <= 0 && concave <= 0)) return hex;
  const color = hexToOklch(hex);
  const lLift = 0.085 * edgeWear * convex;
  const lDrop = 0.055 * edgeWear * concave;
  const cScale = 1 - 0.1 * edgeWear * convex;
  return oklchToHex({
    l: clamp01(color.l + lLift - lDrop),
    c: Math.max(0, color.c * cScale),
    h: color.h,
  });
};

/** Adjust roughness and AO byte from convex edge wear and concave Bent-AO crease mask. */
export const applyCurvaturePbr = (
  roughness: number,
  aoByte: number,
  convex: number,
  concave: number,
  edgeWear: number,
): Readonly<{ readonly roughness: number; readonly aoByte: number }> => {
  const nextRoughness = clamp01(roughness - 0.18 * edgeWear * convex + 0.12 * concave);
  const bentAoByte = Math.round(255 * (1 - 0.42 * concave));
  return { roughness: nextRoughness, aoByte: Math.min(aoByte, bentAoByte) };
};
