import { clamp, smoothstep } from '@ashfox/internal-contracts';
import type { TexelSample } from './contract';
import {
  fract,
  mixRgb,
  periodicFbm2,
  periodicVoronoi2,
  scaleRgb,
  shearedFieldUv,
  warpedFbm2,
} from './noise';
import { STONE_PALETTES as S } from './palette';
import { sampleCobbleKernel } from './structureBase';

const pebbleTint = (h: number) => {
  if (h < 0.22) return S.pebbleDark;
  if (h < 0.45) return S.pebbleSlate;
  if (h < 0.68) return S.pebbleWarm;
  if (h < 0.86) return S.pebbleCream;
  return S.pebbleQuartz;
};

/** Periodic dual-scale Voronoi river pebbles & cobbles matching shoreline target reference. */
export const sampleRiverbedPebble = (u: number, v: number): TexelSample => {
  const big = periodicVoronoi2(u, v, 6, 6, 0.85, 1103);
  const small = periodicVoronoi2(u + 0.19, v + 0.37, 11, 11, 0.88, 1151);
  const speck = periodicFbm2(u, v, 24, 24, 2, 1187);
  const bigMask = smoothstep(0.06, 0.16, big.edge);
  const smallMask = smoothstep(0.05, 0.15, small.edge);
  const useBig = bigMask >= 0.45 || big.f1 < small.f1 * 0.9;
  const active = useBig ? big : small;
  const mask = useBig ? bigMask : smallMask;
  const dome = Math.sqrt(clamp(1 - Math.pow(active.f1 / 0.56, 2), 0, 1));
  const baseTone = pebbleTint(active.cellHash);
  const stoneColor = mixRgb(baseTone, scaleRgb(baseTone, 1.08), speck * 0.4);
  const rgb = mixRgb(S.pebbleSilt, stoneColor, mask);
  const height = clamp(0.12 + mask * (0.28 + dome * 0.58) + speck * 0.05, 0, 1);
  const roughness = clamp(0.88 - mask * (0.14 + dome * 0.18), 0.52, 0.92);
  return { rgb, height, roughness, region: 'pebble' };
};

export const sampleCobbleRoad = (u: number, v: number): TexelSample => {
  const s = sampleCobbleKernel(u, v, 0, {
    dark: S.cobbleDark,
    mid: S.cobbleMid,
    light: S.cobbleLight,
    mortar: S.mortarDark,
    cells: 5,
    jitter: 0.68,
    baseSeed: 1213,
  });
  return { rgb: s.rgb, height: s.height, roughness: s.roughness, region: 'cobble' };
};

export const sampleAlpineRock = (u: number, v: number): TexelSample => {
  const mass = warpedFbm2(u + 0.11, v + 0.07, 4, 4, 0.1, 4, 1301);
  const vor = periodicVoronoi2(u + 0.11, v + 0.07, 5, 5, 0.85, 1327);
  const fracture = smoothstep(0.03, 0.12, vor.edge);
  const speck = periodicFbm2(u + 0.11, v + 0.07, 20, 20, 2, 1367);
  let rgb = mixRgb(S.rockDark, S.rockMid, smoothstep(0.22, 0.76, mass));
  rgb = mixRgb(rgb, S.rockLight, smoothstep(0.55, 0.92, mass * 0.65 + speck * 0.35) * 0.75);
  rgb = mixRgb(S.rockDark, rgb, 0.45 + 0.55 * fracture);
  const height = clamp(0.16 + fracture * (0.3 + mass * 0.45) + speck * 0.08, 0, 1);
  const roughness = clamp(0.88 - mass * 0.14 - (1 - fracture) * 0.05, 0.66, 0.92);
  return { rgb, height, roughness, region: 'rock' };
};

export const sampleVolcanicAsh = (u: number, v: number): TexelSample => {
  const cinder = warpedFbm2(u, v, 6, 6, 0.08, 4, 1409);
  const pits = periodicVoronoi2(u, v, 10, 10, 0.9, 1439);
  const ember = smoothstep(0.74, 0.96, cinder) * (pits.cellHash > 0.65 ? 1 : 0);
  let rgb = mixRgb(S.ashDark, S.ashMid, smoothstep(0.25, 0.78, cinder));
  rgb = mixRgb(rgb, S.ashRust, ember * 0.52);
  const pitDrop = (1 - smoothstep(0.08, 0.25, pits.f1)) * 0.22;
  const height = clamp(0.26 + cinder * 0.52 - pitDrop, 0, 1);
  const roughness = clamp(0.94 - cinder * 0.08, 0.82, 0.96);
  return { rgb, height, roughness, region: 'ash' };
};

export const sampleBridgeArch = (u: number, v: number): TexelSample => {
  const row = Math.floor(v * 4);
  const shiftedU = (u + (row % 2) * 0.5) % 1;
  const col = Math.floor(shiftedU * 2);
  const edgeU = Math.min(shiftedU * 2 - col, 1 - (shiftedU * 2 - col)) * 2;
  const edgeV = Math.min(v * 4 - row, 1 - (v * 4 - row));
  const mask = smoothstep(0.04, 0.11, Math.min(edgeU, edgeV));
  const chisel = warpedFbm2(u, v, 6, 6, 0.06, 3, 1511);
  const tone = (row * 7 + col * 13) % 3 === 0 ? S.archDark : S.archMid;
  const blockCol = mixRgb(tone, S.archLight, smoothstep(0.4, 0.88, chisel) * 0.65);
  const rgb = mixRgb(S.archMortar, blockCol, mask);
  const height = clamp(0.16 + mask * (0.45 + chisel * 0.35), 0, 1);
  const roughness = clamp(0.9 - mask * 0.14 - chisel * 0.06, 0.68, 0.94);
  return { rgb, height, roughness, region: 'masonry' };
};

export const sampleBridgeTimber = (u: number, v: number): TexelSample => {
  const plankCount = 4;
  const su = fract(u + 0.125);
  const plankIdx = Math.floor(su * plankCount);
  const localU = su * plankCount - plankIdx;
  const seamU = Math.min(localU, 1 - localU);
  const endV = (v + plankIdx * 0.37) % 1;
  const seamV = Math.min(endV, 1 - endV) * 2;
  const seam = smoothstep(0.03, 0.09, Math.min(seamU, seamV));
  const warp = (periodicFbm2(su, v, 4, 4, 2, 1601) - 0.5) * 0.15;
  const grain = Math.sin((localU * 3.5 + warp * 4) * Math.PI * 2) * 0.5 + 0.5;
  const fiber = periodicFbm2(su, v, 16, 4, 3, 1637);
  const plankCol = mixRgb(
    S.timberDark,
    S.timberMid,
    smoothstep(0.2, 0.8, grain * 0.6 + fiber * 0.4),
  );
  const rgb = mixRgb(S.timberSeam, mixRgb(plankCol, S.timberLight, grain * 0.35), seam);
  const height = clamp(0.14 + seam * (0.44 + grain * 0.28 + fiber * 0.12), 0, 1);
  const roughness = clamp(0.88 - seam * 0.1 - grain * 0.06, 0.68, 0.92);
  return { rgb, height, roughness, region: 'timber' };
};

/** Continuous 4-window sheared canyon limestone & alpine slate strata. */
export const sampleAlpineCliff =
  (windowIdx: number) =>
  (u: number, v: number): TexelSample => {
    const [fx, fy] = shearedFieldUv(windowIdx, u, v);
    const warp = (periodicFbm2(fx, fy, 16, 4, 3, 1709) - 0.5) * 0.14;
    const strata = Math.sin((fy + warp) * 5 * Math.PI * 2) * 0.5 + 0.5;
    const joint = periodicVoronoi2(fx, fy, 12, 4, 0.65, 1741);
    const jointMask = smoothstep(0.03, 0.1, joint.edge);
    const detail = periodicFbm2(fx, fy, 32, 8, 3, 1783);
    let rgb = mixRgb(
      S.cliffShadow,
      S.cliffSlate,
      smoothstep(0.2, 0.78, strata * 0.6 + detail * 0.4),
    );
    rgb = mixRgb(rgb, S.cliffLimestone, smoothstep(0.48, 0.92, strata) * 0.72);
    rgb = mixRgb(rgb, S.cliffOchre, smoothstep(0.65, 0.95, detail) * 0.42);
    rgb = mixRgb(S.cliffShadow, rgb, 0.45 + 0.55 * jointMask);
    const height = clamp(0.14 + jointMask * (0.28 + strata * 0.38 + detail * 0.18), 0, 1);
    const roughness = clamp(0.88 - strata * 0.12 - (1 - jointMask) * 0.05, 0.68, 0.93);
    return { rgb, height, roughness, region: 'cliff' };
  };

/** Continuous 4-window sheared columnar volcanic basalt. */
export const sampleDarkBasalt =
  (windowIdx: number) =>
  (u: number, v: number): TexelSample => {
    const [fx, fy] = shearedFieldUv(windowIdx, u, v);
    const warp = (periodicFbm2(fx, fy, 16, 4, 2, 1811) - 0.5) * 0.08;
    const col = periodicVoronoi2(fx + warp, fy, 16, 1, 0.45, 1847);
    const colMask = smoothstep(0.035, 0.12, col.edge);
    const grain = periodicFbm2(fx, fy, 32, 8, 3, 1879);
    let rgb = mixRgb(S.basaltDeep, S.basaltMid, smoothstep(0.25, 0.78, grain));
    rgb = mixRgb(rgb, S.basaltLight, smoothstep(0.6, 0.94, grain) * 0.55);
    rgb = mixRgb(S.basaltDeep, rgb, 0.4 + 0.6 * colMask);
    const height = clamp(0.14 + colMask * (0.36 + grain * 0.42), 0, 1);
    const roughness = clamp(0.86 - colMask * 0.12 - grain * 0.06, 0.66, 0.92);
    return { rgb, height, roughness, region: 'basalt' };
  };

/** Continuous 4-window sheared damp cavern shale. */
export const sampleCaveStone =
  (windowIdx: number) =>
  (u: number, v: number): TexelSample => {
    const [fx, fy] = shearedFieldUv(windowIdx, u, v);
    const bedding = warpedFbm2(fx, fy, 16, 4, 0.08, 4, 1907);
    const slab = Math.sin((fy + bedding * 0.16) * 4 * Math.PI * 2) * 0.5 + 0.5;
    let rgb = mixRgb(S.caveDark, S.caveMid, smoothstep(0.22, 0.78, slab * 0.55 + bedding * 0.45));
    rgb = mixRgb(rgb, S.caveLight, smoothstep(0.62, 0.95, bedding) * 0.55);
    const height = clamp(0.18 + slab * 0.42 + bedding * 0.34, 0, 1);
    const roughness = clamp(0.76 - slab * 0.16 - bedding * 0.1, 0.48, 0.84);
    return { rgb, height, roughness, region: 'cave' };
  };

/** Seamless 1x1 toroidal asphalt carriageway with weathered wear patches, mineral aggregate, and micro-relief. */
export const sampleAsphaltRoad = (u: number, v: number): TexelSample => {
  const macro = warpedFbm2(u, v, 3, 3, 0.08, 3, 2003);
  const wear = periodicFbm2(u + 0.23, v + 0.41, 6, 6, 2, 2017);
  const grit = periodicVoronoi2(u, v, 16, 16, 0.86, 2029);
  const speck = periodicFbm2(u, v, 28, 28, 2, 2053);
  const crack = periodicVoronoi2(u + 0.13, v + 0.29, 4, 4, 0.9, 2081);
  const hairline = (1 - smoothstep(0.014, 0.042, crack.edge)) * (crack.cellHash > 0.58 ? 0.14 : 0);
  const agg = smoothstep(0.58, 0.88, speck) * (grit.cellHash > 0.42 ? 1 : 0);
  let rgb = mixRgb(S.asphaltDark, S.asphaltMid, smoothstep(0.2, 0.78, macro));
  rgb = mixRgb(rgb, S.asphaltWear, smoothstep(0.45, 0.85, wear) * 0.42);
  rgb = mixRgb(rgb, S.asphaltAgg, agg * 0.54);
  rgb = scaleRgb(rgb, 1 - hairline * 0.55);
  const height = clamp(
    0.3 + macro * 0.16 + wear * 0.08 + grit.f1 * 0.14 + agg * 0.22 - hairline * 0.8,
    0,
    1,
  );
  const roughness = clamp(0.86 - agg * 0.12 - wear * 0.08 + hairline * 0.08, 0.62, 0.92);
  return { rgb, height, roughness, region: 'asphalt' };
};

/** Seamless 1x1 toroidal poured architectural concrete slab with mineral mottling, pores, and expansion joints. */
export const sampleConcreteSlab = (u: number, v: number): TexelSample => {
  const trowel = warpedFbm2(u, v, 4, 4, 0.06, 3, 2111);
  const mottle = periodicFbm2(u + 0.31, v + 0.17, 7, 7, 2, 2129);
  const grain = periodicFbm2(u, v, 22, 22, 2, 2137);
  const pore = periodicVoronoi2(u, v, 14, 14, 0.88, 2153);
  const pitDip = (1 - smoothstep(0.04, 0.18, pore.f1)) * (pore.cellHash > 0.72 ? 0.1 : 0);
  const cellU = fract(u * 2 + 0.35 + (trowel - 0.5) * 0.025);
  const cellV = fract(v * 2 + 0.35 + (grain - 0.5) * 0.025);
  const seam = smoothstep(
    0.02,
    0.075,
    Math.min(Math.min(cellU, 1 - cellU), Math.min(cellV, 1 - cellV)),
  );
  let slab = mixRgb(S.concreteShadow, S.concreteMid, smoothstep(0.2, 0.78, trowel));
  slab = mixRgb(slab, S.concreteWarm, smoothstep(0.42, 0.84, mottle) * 0.32);
  const toned = mixRgb(slab, S.concreteLight, smoothstep(0.55, 0.92, grain) * 0.44);
  const rgb = mixRgb(toned, S.concreteSeam, (1 - seam) * 0.36 + pitDip * 0.45);
  const height = clamp(0.5 - (1 - seam) * 0.18 + trowel * 0.18 + grain * 0.12 - pitDip, 0, 1);
  const roughness = clamp(0.84 - seam * 0.08 - grain * 0.06 + pitDip * 0.1, 0.62, 0.9);
  return { rgb, height, roughness, region: 'concrete' };
};
