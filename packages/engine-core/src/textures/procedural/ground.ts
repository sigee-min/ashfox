import { clamp, smoothstep } from '@ashfox/internal-contracts';
import type { TexelSample } from './contract';
import { mixRgb, periodicFbm2, periodicVoronoi2, scaleRgb, warpedFbm2 } from './noise';
import { GROUND_PALETTES as P } from './palette';

export const sampleGrassTop = (u: number, v: number): TexelSample => {
  const macro = periodicFbm2(u, v, 16, 16, 2, 101);
  const grain = periodicFbm2(u + 0.13, v + 0.29, 32, 32, 2, 137);
  const cross = periodicFbm2(u - v, v + u, 24, 24, 2, 151);
  const blades = clamp(macro * 0.35 + grain * 0.4 + cross * 0.25, 0, 1);
  const tuftMask = smoothstep(0.32, 0.72, blades);
  let rgb = mixRgb(P.grassDeep, P.grassMid, clamp(0.32 + blades * 0.58, 0, 1));
  rgb = mixRgb(rgb, P.grassLight, tuftMask * 0.65);
  const sunlit = smoothstep(0.62, 0.84, grain * 0.65 + cross * 0.35);
  rgb = mixRgb(rgb, P.grassClover, sunlit * 0.35);
  rgb = mixRgb(rgb, P.grassDry, smoothstep(0.7, 0.92, cross) * 0.14);
  const height = clamp(0.3 + blades * 0.56, 0, 1);
  const roughness = clamp(0.9 - tuftMask * 0.12, 0.75, 0.94);
  return { rgb, height, roughness, region: 'turf' };
};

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

export const sampleDirtPath = (u: number, v: number): TexelSample => {
  const tread = warpedFbm2(u, v, 4, 6, 0.07, 4, 307);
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

export const sampleGrassLip = (u: number, v: number): TexelSample => {
  const macroNoise = periodicFbm2(u, 0.25, 8, 2, 2, 401);
  const bladeTeeth = periodicFbm2(u + 0.17, 0.5, 16, 2, 2, 419);
  const stepped = Math.round(clamp(macroNoise * 0.45 + bladeTeeth * 0.55, 0, 1) * 7) / 7;
  const drape = 0.58 + stepped * 0.14;
  if (v <= drape) {
    const turf = sampleGrassTop(u, v);
    const lipRim = smoothstep(drape - 0.035, drape, v);
    return {
      rgb: scaleRgb(turf.rgb, 1 - lipRim * 0.14),
      height: clamp(turf.height + 0.14 - lipRim * 0.18, 0, 1),
      roughness: turf.roughness,
      region: 'cap',
    };
  }
  const soil = sampleDirt(u, v);
  const overhangShadow = 1 - (1 - smoothstep(drape, drape + 0.055, v)) * 0.24;
  return {
    rgb: scaleRgb(soil.rgb, overhangShadow),
    height: clamp(soil.height * 0.85, 0, 1),
    roughness: soil.roughness,
    region: 'soil',
  };
};

export const sampleBeachSand = (u: number, v: number): TexelSample => {
  const warp = periodicFbm2(u, v, 4, 4, 3, 503) - 0.5;
  const ripple = Math.sin((u * 3 + v * 2 + warp * 0.45) * Math.PI * 2) * 0.5 + 0.5;
  const grain = periodicFbm2(u, v, 20, 20, 2, 541);
  const shell = periodicVoronoi2(u, v, 16, 16, 0.9, 577);
  let rgb = mixRgb(P.sandShadow, P.sandMid, smoothstep(0.2, 0.8, ripple * 0.7 + grain * 0.3));
  rgb = mixRgb(rgb, P.sandLight, smoothstep(0.55, 0.95, ripple) * 0.65);
  if (shell.f1 < 0.14 && shell.cellHash > 0.86) rgb = mixRgb(rgb, P.sandShell, 0.45);
  const height = clamp(0.28 + ripple * 0.46 + grain * 0.18, 0, 1);
  const roughness = clamp(0.84 - ripple * 0.08, 0.7, 0.9);
  return { rgb, height, roughness, region: 'sand' };
};

export const sampleTerracotta = (u: number, v: number): TexelSample => {
  const warp = (periodicFbm2(u, v, 4, 4, 3, 607) - 0.5) * 0.14;
  const strata = Math.sin((v * 5 + warp * 3.5) * Math.PI * 2) * 0.5 + 0.5;
  const grain = warpedFbm2(u, v, 8, 8, 0.06, 3, 641);
  let rgb = mixRgb(P.terraDeep, P.terraMid, smoothstep(0.2, 0.8, strata));
  rgb = mixRgb(rgb, P.terraOchre, smoothstep(0.55, 0.92, strata * 0.65 + grain * 0.35) * 0.75);
  rgb = mixRgb(rgb, P.terraPale, smoothstep(0.75, 0.98, grain) * 0.35);
  const height = clamp(0.24 + strata * 0.44 + grain * 0.28, 0, 1);
  const roughness = clamp(0.88 - strata * 0.08, 0.74, 0.93);
  return { rgb, height, roughness, region: 'terracotta' };
};

export const sampleMoss = (u: number, v: number): TexelSample => {
  const cushion = periodicVoronoi2(u, v, 6, 6, 0.8, 701);
  const velvet = periodicFbm2(u, v, 16, 16, 3, 739);
  const mound = smoothstep(0.62, 0.06, cushion.f1);
  let rgb = mixRgb(P.mossDeep, P.mossMid, clamp(mound * 0.7 + velvet * 0.35, 0, 1));
  rgb = mixRgb(rgb, P.mossLight, smoothstep(0.45, 0.95, mound) * 0.6);
  const height = clamp(0.22 + mound * 0.55 + velvet * 0.2, 0, 1);
  const roughness = clamp(0.93 - mound * 0.07, 0.82, 0.96);
  return { rgb, height, roughness, region: 'moss' };
};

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
  const drift = warpedFbm2(u, v, 3, 3, 0.12, 4, 907);
  const wind = Math.sin((u * 2 + v + drift * 0.35) * Math.PI * 2) * 0.5 + 0.5;
  const sparkle = periodicFbm2(u, v, 24, 24, 2, 941);
  let rgb = mixRgb(P.snowShadow, P.snowMid, smoothstep(0.2, 0.78, drift * 0.65 + wind * 0.35));
  rgb = mixRgb(rgb, P.snowBright, smoothstep(0.55, 0.92, drift) * 0.75);
  const height = clamp(0.25 + drift * 0.52 + wind * 0.18, 0, 1);
  const roughness = clamp(0.68 - sparkle * 0.16, 0.48, 0.74);
  return { rgb, height, roughness, region: 'snow' };
};

export const sampleSnowLip = (u: number, v: number): TexelSample => {
  const edgeNoise = periodicFbm2(u, 0.2, 6, 2, 3, 977);
  const drape = 0.24 + edgeNoise * 0.13;
  if (v <= drape) {
    const snow = sampleSnowTop(u, v);
    const lipRim = smoothstep(drape - 0.05, drape, v);
    return {
      rgb: mixRgb(snow.rgb, P.snowShadow, lipRim * 0.45),
      height: clamp(snow.height + 0.14 - lipRim * 0.18, 0, 1),
      roughness: snow.roughness,
      region: 'cap',
    };
  }
  const earth = sampleDirt(u, v);
  const shadow = 1 - (1 - smoothstep(drape, drape + 0.06, v)) * 0.16;
  return {
    rgb: scaleRgb(earth.rgb, shadow),
    height: clamp(earth.height * 0.85, 0, 1),
    roughness: earth.roughness,
    region: 'soil',
  };
};
