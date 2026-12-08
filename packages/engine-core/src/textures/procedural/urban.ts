import { clamp, lerp, smoothstep } from '@ashfox/internal-contracts';
import type { TexelSample } from './contract';
import { fract, mixRgb, periodicFbm2, warpedFbm2 } from './noise';
import { STONE_PALETTES as S } from './palette';
import { sampleAsphaltRoad } from './stone';

const paintBlend = (
  base: TexelSample,
  paintMask: number,
  u: number,
  v: number,
  seed: number,
  region: string,
): TexelSample => {
  const scuff = periodicFbm2(u, v, 14, 14, 2, seed);
  const wear = smoothstep(0.2, 0.85, scuff);
  const effective = paintMask * (0.68 + 0.32 * wear);
  const paintCol = mixRgb(S.asphaltPaintWorn, S.asphaltPaint, wear);
  const rgb = mixRgb(base.rgb, paintCol, effective);
  const height = clamp(base.height + effective * 0.05, 0, 1);
  const roughness = clamp(lerp(base.roughness, 0.64, effective), 0.56, 0.92);
  return { rgb, height, roughness, region };
};

/** Weathered asphalt carriageway with a worn thermoplastic center lane dash. */
export const sampleAsphaltLaneDashed = (u: number, v: number): TexelSample => {
  const base = sampleAsphaltRoad(u, v);
  const liftedBase: TexelSample = {
    ...base,
    rgb: mixRgb(base.rgb, S.asphaltWear, 0.35),
  };
  const inX = 1 - smoothstep(0.055, 0.085, Math.abs(u - 0.5));
  const inY = smoothstep(0.14, 0.2, v) * (1 - smoothstep(0.8, 0.86, v));
  return paintBlend(liftedBase, inX * inY, u, v, 2203, 'asphalt_lane');
};

/** High-contrast worn zebra crosswalk stripes over weathered asphalt. */
export const sampleAsphaltCrosswalk = (u: number, v: number): TexelSample => {
  const base = sampleAsphaltRoad(u, v);
  const liftedBase: TexelSample = {
    ...base,
    rgb: mixRgb(base.rgb, S.asphaltWear, 0.4),
  };
  const stripeA = smoothstep(0.12, 0.16, u) * (1 - smoothstep(0.36, 0.4, u));
  const stripeB = smoothstep(0.6, 0.64, u) * (1 - smoothstep(0.84, 0.88, u));
  const inY = smoothstep(0.08, 0.13, v) * (1 - smoothstep(0.87, 0.92, v));
  const mask = Math.max(stripeA, stripeB) * inY;
  return paintBlend(liftedBase, mask, u, v, 2237, 'asphalt_crosswalk');
};

/** Modular 2x2 concrete sidewalk paver grid with subtle per-block tonal shift and joint wear. */
export const sampleSidewalkPaver = (u: number, v: number): TexelSample => {
  const su = fract(u * 2 + 0.25);
  const sv = fract(v * 2 + 0.25);
  const col = Math.floor(fract(u + 0.125) * 2);
  const row = Math.floor(fract(v + 0.125) * 2);
  const seam = smoothstep(0.025, 0.075, Math.min(Math.min(su, 1 - su), Math.min(sv, 1 - sv)));
  const grain = warpedFbm2(u, v, 6, 6, 0.05, 3, 2311);
  const fine = periodicFbm2(u, v, 24, 24, 2, 2347);
  const blockTone = (col * 3 + row * 5) % 3 === 0 ? S.paverDark : S.paverMid;
  let face = mixRgb(blockTone, S.paverLight, smoothstep(0.35, 0.85, grain * 0.65 + fine * 0.35));
  face = mixRgb(face, S.concreteWarm, ((col + row) % 2) * 0.18);
  const rgb = mixRgb(S.paverJoint, face, 0.35 + 0.65 * seam);
  const height = clamp(0.22 + seam * (0.42 + grain * 0.18 + fine * 0.1), 0, 1);
  const roughness = clamp(0.86 - seam * 0.1 - fine * 0.06, 0.64, 0.92);
  return { rgb, height, roughness, region: 'sidewalk' };
};

/** Dressed beveled granite/concrete curb block with transverse joints and shoulder wear. */
export const sampleCurbStone = (u: number, v: number): TexelSample => {
  const su = fract(u * 2 + 0.25);
  const jointU = smoothstep(0.025, 0.07, Math.min(su, 1 - su));
  const band = 1 - smoothstep(0.28, 0.44, Math.abs(v - 0.5));
  const bevel = 1 - smoothstep(0.02, 0.06, Math.abs(Math.abs(v - 0.5) - 0.28));
  const grain = warpedFbm2(u, v, 8, 6, 0.05, 3, 2411);
  const speck = periodicFbm2(u, v, 26, 26, 2, 2447);
  let stone = mixRgb(S.curbShadow, S.curbMid, smoothstep(0.2, 0.8, grain));
  stone = mixRgb(stone, S.curbLight, band * 0.38 + smoothstep(0.6, 0.92, speck) * 0.24);
  stone = mixRgb(stone, S.curbShadow, bevel * 0.28);
  const rgb = mixRgb(S.curbJoint, stone, 0.35 + 0.65 * jointU);
  const height = clamp(0.24 + jointU * (0.34 + band * 0.26 + grain * 0.1 - bevel * 0.08), 0, 1);
  const roughness = clamp(0.84 - band * 0.1 - speck * 0.06, 0.62, 0.9);
  return { rgb, height, roughness, region: 'curb' };
};

/** Cast-iron curb-side storm drain grate inset into a weathered asphalt surround. */
export const sampleStormDrainGrate = (u: number, v: number): TexelSample => {
  const base = sampleAsphaltRoad(u, v);
  const dx = Math.abs(u - 0.5);
  const dy = Math.abs(v - 0.5);
  const outerBox = (1 - smoothstep(0.32, 0.36, dx)) * (1 - smoothstep(0.32, 0.36, dy));
  const innerBox = (1 - smoothstep(0.26, 0.29, dx)) * (1 - smoothstep(0.26, 0.29, dy));
  const barPhase = Math.abs(fract(u * 8 + 0.5) - 0.5);
  const barMask = smoothstep(0.14, 0.24, barPhase);
  const crossRib = 1 - smoothstep(0.03, 0.06, dy);
  const ironSolid = Math.max(outerBox * (1 - innerBox), innerBox * Math.max(barMask, crossRib));
  const patina = periodicFbm2(u, v, 16, 16, 2, 2503);
  const ironCol = mixRgb(S.ironMid, S.ironLight, smoothstep(0.3, 0.85, patina));
  const slotCol = mixRgb(S.ironDark, S.asphaltDark, 0.5);
  let rgb = mixRgb(base.rgb, slotCol, innerBox * (1 - ironSolid));
  rgb = mixRgb(rgb, ironCol, ironSolid);
  const height = clamp(
    lerp(base.height, 0.16, innerBox * (1 - ironSolid)) + ironSolid * (0.36 + patina * 0.08),
    0,
    1,
  );
  const roughness = clamp(lerp(base.roughness, 0.46 + patina * 0.12, ironSolid), 0.38, 0.92);
  return { rgb, height, roughness, region: 'storm_drain' };
};

/** Circular cast-iron municipal manhole cover with collar ring and diamond tread inset in asphalt. */
export const sampleManholeCover = (u: number, v: number): TexelSample => {
  const base = sampleAsphaltRoad(u, v);
  const du = u - 0.5;
  const dv = v - 0.5;
  const r = Math.hypot(du, dv);
  const disc = 1 - smoothstep(0.32, 0.355, r);
  const ring = (1 - smoothstep(0.02, 0.045, Math.abs(r - 0.29))) * disc;
  const groove = (1 - smoothstep(0.014, 0.032, Math.abs(r - 0.23))) * disc;
  const tread = Math.sin((u + v) * 14 * Math.PI) * Math.sin((u - v) * 14 * Math.PI) * 0.5 + 0.5;
  const patina = periodicFbm2(u, v, 14, 14, 2, 2609);
  let iron = mixRgb(S.ironDark, S.ironMid, 0.35 + 0.45 * patina + tread * 0.2);
  iron = mixRgb(iron, S.ironLight, ring * 0.45 + tread * 0.22);
  iron = mixRgb(iron, S.ironDark, groove * 0.55);
  const rgb = mixRgb(base.rgb, iron, disc);
  const height = clamp(
    lerp(base.height, 0.56 + tread * 0.16 + ring * 0.12 - groove * 0.22, disc),
    0,
    1,
  );
  const roughness = clamp(lerp(base.roughness, 0.48 + patina * 0.12, disc), 0.38, 0.92);
  return { rgb, height, roughness, region: 'manhole' };
};

/** Recessed cast-iron urban street-tree pit surround framed by concrete sidewalk pavers. */
export const sampleTreeGrate = (u: number, v: number): TexelSample => {
  const base = sampleSidewalkPaver(u, v);
  const dx = Math.abs(u - 0.5);
  const dy = Math.abs(v - 0.5);
  const r = Math.hypot(u - 0.5, v - 0.5);
  const outer = (1 - smoothstep(0.34, 0.37, dx)) * (1 - smoothstep(0.34, 0.37, dy));
  const pit = 1 - smoothstep(0.14, 0.175, r);
  const grateArea = outer * (1 - pit);
  const radRing = 1 - smoothstep(0.018, 0.036, Math.abs(fract(r * 7) - 0.5));
  const spokes = 1 - smoothstep(0.025, 0.055, Math.min(dx, dy));
  const border = outer * (1 - (1 - smoothstep(0.29, 0.32, dx)) * (1 - smoothstep(0.29, 0.32, dy)));
  const metalMask = grateArea * Math.max(border, Math.max(radRing, spokes));
  const grain = periodicFbm2(u, v, 16, 16, 2, 2711);
  const soil = mixRgb(S.pitSoil, S.ironLight, 0.52 + grain * 0.25);
  const iron = mixRgb(S.ironMid, S.ironLight, 0.45 + grain * 0.45);
  const rim = mixRgb(base.rgb, S.paverJoint, 0.45);
  let rgb = mixRgb(rim, soil, Math.max(pit, grateArea * (1 - metalMask)));
  rgb = mixRgb(rgb, iron, metalMask);
  const height = clamp(
    lerp(base.height, 0.2 + grain * 0.12, Math.max(pit, grateArea)) + metalMask * 0.38,
    0,
    1,
  );
  const roughness = clamp(lerp(base.roughness, 0.52 + grain * 0.1, metalMask), 0.42, 0.92);
  return { rgb, height, roughness, region: 'tree_grate' };
};
