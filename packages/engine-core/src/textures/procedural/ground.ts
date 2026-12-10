import { clamp, smoothstep } from '@ashfox/internal-contracts';
import type { TexelSample } from './contract';
import { mixRgb, periodicFbm2, periodicVoronoi2, warpedFbm2 } from './noise';
import { GROUND_PALETTES as P } from './palette';

const sampleTurf = (u: number, v: number, damp: boolean): TexelSample => {
  const undergrowth = warpedFbm2(u, v, 6, 7, 0.12, 3, damp ? 701 : 101);
  const bend = (undergrowth - 0.5) * 0.035;
  const blade = periodicFbm2(u + v + bend, v, 42, 14, 2, 137);
  const crossBlade = periodicFbm2(u - v, v + u + bend, 34, 19, 2, 151);
  const thatch = periodicFbm2(u, v, 55, 51, 2, 173);
  const strokes = Math.max(blade, crossBlade);
  const leaf = smoothstep(0.48, 0.91, strokes);
  const tuft = smoothstep(0.23, 0.77, undergrowth);
  let rgb = mixRgb(damp ? P.mossDeep : P.grassDeep, damp ? P.mossMid : P.grassMid, tuft);
  rgb = mixRgb(rgb, damp ? P.mossLight : P.grassLight, leaf * 0.64);
  rgb = mixRgb(rgb, P.grassClover, smoothstep(0.72, 0.96, crossBlade) * 0.18);
  rgb = mixRgb(rgb, damp ? P.soilDark : P.grassDry, smoothstep(0.65, 0.94, thatch) * 0.26);
  return {
    rgb,
    height: tuft * 0.45 + leaf * 0.55,
    roughness: 0.92 - leaf * 0.07 - thatch * 0.04,
    region: damp ? 'moss' : 'turf',
  };
};

export const sampleGrassTop = (u: number, v: number): TexelSample => sampleTurf(u, v, false);

export const sampleDirt = (u: number, v: number): TexelSample => {
  const clod = warpedFbm2(u, v, 5, 5, 0.09, 4, 211);
  const grit = periodicVoronoi2(u, v, 14, 14, 0.88, 241);
  const fine = periodicFbm2(u, v, 16, 16, 2, 277);
  let rgb = mixRgb(P.soilDark, P.soilMid, smoothstep(0.24, 0.74, clod));
  rgb = mixRgb(rgb, P.soilWarm, smoothstep(0.55, 0.9, clod) * 0.65);
  if (grit.f1 < 0.26 && grit.cellHash > 0.7) {
    rgb = mixRgb(rgb, P.soilPodzol, 0.35);
  }
  const height = clamp(
    0.28 + clod * 0.42 + fine * 0.22 - (1 - smoothstep(0.18, 0.35, grit.f1)) * 0.08,
    0,
    1,
  );
  const roughness = clamp(0.94 - fine * 0.06, 0.84, 0.97);
  return { rgb, height, roughness, region: 'soil' };
};

export const GRASS_RELIEF_DEPTH_M = 0.01;
export const DIRT_RELIEF_DEPTH_M = 0.02;
export const GRASS_SIDE_RELIEF_DEPTH_M = Math.max(GRASS_RELIEF_DEPTH_M, DIRT_RELIEF_DEPTH_M);

export const sampleGrassSide = (u: number, v: number): TexelSample => {
  const rootLine = 0.18 + periodicFbm2(u, 0, 13, 1, 3, 197) * 0.13;
  const cover = 1 - smoothstep(rootLine - 0.015, rootLine + 0.025, v);
  const grass = sampleGrassTop(u, v);
  const dirt = sampleDirt(u, v);
  const heightM =
    dirt.height * DIRT_RELIEF_DEPTH_M * (1 - cover) + grass.height * GRASS_RELIEF_DEPTH_M * cover;
  return {
    rgb: mixRgb(dirt.rgb, grass.rgb, cover),
    height: heightM / GRASS_SIDE_RELIEF_DEPTH_M,
    roughness: dirt.roughness * (1 - cover) + grass.roughness * cover,
    region: cover > 0.5 ? 'turf' : 'soil',
  };
};

export const sampleDirtPath = (u: number, v: number): TexelSample => {
  const tread = warpedFbm2(u, v, 5, 5, 0.07, 4, 307);
  const stone = periodicVoronoi2(u, v, 10, 10, 0.9, 337);
  const fine = periodicFbm2(u, v, 16, 16, 2, 367);
  let rgb = mixRgb(P.pathDark, P.pathMid, smoothstep(0.25, 0.78, tread));
  rgb = mixRgb(rgb, P.pathLight, smoothstep(0.55, 0.92, tread) * 0.55);
  const isGrit = stone.f1 < 0.24 && stone.cellHash > 0.66;
  if (isGrit) rgb = mixRgb(rgb, P.pathGrit, 0.52);
  const dome = isGrit ? 0.14 * (1 - stone.f1 / 0.24) : 0;
  const height = clamp(0.32 + tread * 0.32 + fine * 0.16 + dome, 0, 1);
  const roughness = clamp(isGrit ? 0.76 : 0.9 - tread * 0.06, 0.72, 0.94);
  return { rgb, height, roughness, region: 'path' };
};

export const sampleBeachSand = (u: number, v: number): TexelSample => {
  const dune = warpedFbm2(u, v, 4, 4, 0.09, 4, 503);
  const micro = periodicFbm2(u, v, 18, 18, 3, 541);
  const grain = periodicVoronoi2(u, v, 16, 16, 0.9, 577);
  const blend = clamp(dune * 0.65 + micro * 0.35, 0, 1);
  let rgb = mixRgb(P.sandShadow, P.sandMid, smoothstep(0.2, 0.8, blend));
  rgb = mixRgb(rgb, P.sandLight, smoothstep(0.52, 0.9, blend) * 0.65);
  if (grain.f1 < 0.16 && grain.cellHash > 0.84) rgb = mixRgb(rgb, P.sandShell, 0.42);
  const shellLift = (1 - smoothstep(0.12, 0.28, grain.f1)) * 0.06;
  const height = clamp(0.28 + dune * 0.44 + micro * 0.22 + shellLift, 0, 1);
  const roughness = clamp(0.84 - dune * 0.08, 0.7, 0.9);
  return { rgb, height, roughness, region: 'sand' };
};

export const sampleTerracotta = (u: number, v: number): TexelSample => {
  const clay = warpedFbm2(u, v, 5, 5, 0.11, 4, 607);
  const mineral = periodicVoronoi2(u, v, 10, 10, 0.85, 629);
  const grain = periodicFbm2(u, v, 16, 16, 3, 641);
  const tone = clamp(clay * 0.62 + grain * 0.38, 0, 1);
  let rgb = mixRgb(P.terraDeep, P.terraMid, smoothstep(0.22, 0.78, tone));
  rgb = mixRgb(
    rgb,
    P.terraOchre,
    smoothstep(0.52, 0.9, clay * 0.6 + mineral.cellHash * 0.4) * 0.72,
  );
  rgb = mixRgb(rgb, P.terraPale, smoothstep(0.72, 0.96, grain) * 0.35);
  const pit = (1 - smoothstep(0.08, 0.24, mineral.f1)) * 0.12;
  const height = clamp(0.26 + clay * 0.44 + grain * 0.24 - pit, 0, 1);
  const roughness = clamp(0.88 - clay * 0.08, 0.74, 0.93);
  return { rgb, height, roughness, region: 'terracotta' };
};

export const sampleMoss = (u: number, v: number): TexelSample => sampleTurf(u, v, true);

export const sampleTundraLichen = (u: number, v: number): TexelSample => {
  const mat = warpedFbm2(u, v, 5, 5, 0.1, 4, 809);
  const tuft = periodicVoronoi2(u, v, 9, 9, 0.85, 839);
  let rgb = mixRgb(P.lichenDark, P.lichenMid, smoothstep(0.25, 0.75, mat));
  const crust = smoothstep(0.35, 0.08, tuft.f1) * (tuft.cellHash > 0.5 ? 1 : 0.4);
  rgb = mixRgb(rgb, P.lichenWarm, crust * 0.55);
  const height = clamp(0.24 + mat * 0.42 + crust * 0.28, 0, 1);
  const roughness = clamp(0.91 - crust * 0.06, 0.8, 0.95);
  return { rgb, height, roughness, region: 'lichen' };
};

export const sampleSnowTop = (u: number, v: number): TexelSample => {
  const drift = warpedFbm2(u, v, 5, 5, 0.12, 4, 907);
  const powder = periodicFbm2(u, v, 8, 8, 3, 929);
  const sparkle = periodicFbm2(u, v, 24, 24, 2, 941);
  const blend = drift * 0.65 + powder * 0.35;
  let rgb = mixRgb(P.snowShadow, P.snowMid, smoothstep(0.2, 0.78, blend));
  rgb = mixRgb(rgb, P.snowBright, smoothstep(0.55, 0.92, drift) * 0.75);
  const height = clamp(0.25 + drift * 0.52 + powder * 0.18, 0, 1);
  const roughness = clamp(0.68 - sparkle * 0.16, 0.48, 0.74);
  return { rgb, height, roughness, region: 'snow' };
};
