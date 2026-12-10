import { clamp01, lerp, smoothstep } from '@ashfox/internal-contracts';
import { hash2d } from '../../math/noise';
import type { LinearTriple } from './contract';
import { mixRgb, periodicFbm2, periodicVoronoi2, scaleRgb } from './noise';
import { hex, sampleWoodPlanks, texel, type StructureTileFn } from './structureBase';

export const sampleOakPlanks: StructureTileFn = (u, v, seed) =>
  sampleWoodPlanks(u, v, seed, {
    dark: hex('#8a6337'),
    mid: hex('#a67b48'),
    light: hex('#bd9159'),
    seam: hex('#5a3e1f'),
    planks: 4,
    baseSeed: 5101,
  });

export const sampleSprucePlanks: StructureTileFn = (u, v, seed) =>
  sampleWoodPlanks(u, v, seed, {
    dark: hex('#56381e'),
    mid: hex('#6b4728'),
    light: hex('#825936'),
    seam: hex('#3b2513'),
    planks: 4,
    baseSeed: 5147,
  });

export const sampleDarkOakPlanks: StructureTileFn = (u, v, seed) =>
  sampleWoodPlanks(u, v, seed, {
    dark: hex('#342012'),
    mid: hex('#452b18'),
    light: hex('#593921'),
    seam: hex('#22140b'),
    planks: 4,
    baseSeed: 5189,
  });

export const sampleBirchPlanks: StructureTileFn = (u, v, seed) =>
  sampleWoodPlanks(u, v, seed, {
    dark: hex('#b5a173'),
    mid: hex('#cbb88a'),
    light: hex('#ddd0a8'),
    seam: hex('#86744e'),
    planks: 4,
    baseSeed: 5231,
  });

export const sampleCherryPlanks: StructureTileFn = (u, v, seed) =>
  sampleWoodPlanks(u, v, seed, {
    dark: hex('#c99489'),
    mid: hex('#e0afa3'),
    light: hex('#ecc4b9'),
    seam: hex('#996b62'),
    planks: 4,
    baseSeed: 5279,
  });

/** Heavy adze-hewn structural timber beam with chamfered arris edges & axial checks. */
export const sampleTimberTrim: StructureTileFn = (u, v) => {
  const edgeV = Math.min(v, 1 - v);
  const edgeU = Math.min(u, 1 - u);
  const chamfer = smoothstep(0.04, 0.14, edgeV) * smoothstep(0.015, 0.055, edgeU);
  const warp = (periodicFbm2(u, v, 4, 10, 2, 5309) - 0.5) * 0.16;
  const ring = Math.sin((v * 5 + warp * 5.2) * Math.PI * 2) * 0.5 + 0.5;
  const check = smoothstep(0.02, 0.08, periodicVoronoi2(u, v, 3, 12, 0.7, 5347).edge);
  const peg = Math.min(Math.hypot(u - 0.12, v - 0.5), Math.hypot(u - 0.88, v - 0.5));
  const isPeg = peg < 0.045;
  let rgb = mixRgb(hex('#472e1b'), hex('#634329'), ring * 0.6 + check * 0.4);
  rgb = mixRgb(hex('#332012'), rgb, chamfer);
  if (isPeg) rgb = hex('#2d3138');
  const h = isPeg ? 0.88 : chamfer * (0.55 + ring * 0.28 + check * 0.17);
  return texel(rgb, h, isPeg ? 0.38 : 0.82 - ring * 0.08, isPeg ? 0.8 : 0);
};

const sampleLogSide =
  (dark: LinearTriple, mid: LinearTriple, light: LinearTriple, baseSeed: number): StructureTileFn =>
  (u, v, seed) => {
    const sOff = (seed % 37) * 0.017;
    const warp = (periodicFbm2(u + sOff, v, 8, 4, 3, baseSeed) - 0.5) * 0.11;
    const plates = periodicVoronoi2(u + sOff + warp * 0.45, v, 12, 3, 0.78, baseSeed + 31);
    const groove = smoothstep(0.025, 0.13, plates.edge);
    const ridge = Math.sin((u * 12 + warp * 9) * Math.PI * 2) * 0.5 + 0.5;
    const fiber = periodicFbm2(u + sOff, v, 32, 6, 3, baseSeed + 67);
    const crest = clamp01(groove * 0.55 + ridge * 0.25 + fiber * 0.2);
    const rgb = mixRgb(dark, mixRgb(mid, light, ridge), crest);
    return texel(rgb, groove * (0.62 + ridge * 0.3 + fiber * 0.08), 0.94 - crest * 0.14);
  };

export const sampleOakLogSide = sampleLogSide(hex('#3d2b18'), hex('#5c4328'), hex('#735736'), 5407);
export const sampleSpruceLogSide = sampleLogSide(
  hex('#26190e'),
  hex('#3b2817'),
  hex('#4f3722'),
  5441,
);
export const sampleDarkOakLogSide = sampleLogSide(
  hex('#1f140d'),
  hex('#322116'),
  hex('#452e20'),
  5479,
);

/** Scots pine: deep cinnamon-orange plated bark. */
export const samplePineBarkSide = sampleLogSide(
  hex('#4a2614'),
  hex('#7a3f20'),
  hex('#a35a30'),
  5519,
);
/** Weeping willow: grey-brown, deeply furrowed ridged bark. */
export const sampleWillowBarkSide = sampleLogSide(
  hex('#2e2820'),
  hex('#4c4334'),
  hex('#6a604c'),
  5527,
);
/** Silver-grey bleached alpine snag deadwood with weathered checking. */
export const sampleDeadwoodBarkSide = sampleLogSide(
  hex('#5a5650'),
  hex('#8a857c'),
  hex('#b4aea2'),
  5531,
);

/** Glossy red-brown cherry bark with horizontal lenticel bands. */
export const sampleCherryBarkSide: StructureTileFn = (u, v, seed) => {
  const sOff = (seed % 37) * 0.017;
  const streak = periodicFbm2(u + sOff, v, 4, 16, 2, 5539);
  const band = Math.sin((v * 10 + streak * 0.6) * Math.PI * 2) * 0.5 + 0.5;
  const lenticel = smoothstep(0.78, 0.96, band) * smoothstep(0.35, 0.6, streak);
  const base = mixRgb(hex('#4a1f18'), hex('#6e3226'), clamp01(0.4 + streak * 0.6));
  const rgb = mixRgb(base, hex('#9a6a52'), lenticel);
  return texel(rgb, clamp01(0.3 + streak * 0.4 - lenticel * 0.2), lerp(0.62, 0.86, lenticel));
};

/** Chalk-white birch bark with dark horizontal lenticels and papery peel lines. */
export const sampleBirchLogSide: StructureTileFn = (u, v, seed) => {
  const sOff = (seed % 37) * 0.019;
  const band = Math.sin(v * 8 * Math.PI * 2) * 0.03;
  const lent = periodicVoronoi2(u + sOff, v, 2, 16, 0.82, 5483);
  const streak = periodicFbm2(u + sOff, v, 3, 24, 2, 5491);
  const horiz = Math.sin(v * 24 * Math.PI * 2 + streak * 2.1) * 0.5 + 0.5;
  const darkMark =
    smoothstep(0.28, 0.08, lent.f1) * (lent.cellHash > 0.54 ? 1 : 0) * smoothstep(0.32, 0.7, horiz);
  const base = mixRgb(hex('#cfc8ba'), hex('#eae5da'), clamp01(0.5 + band + streak * 0.4));
  const rgb = mixRgb(base, hex('#332c24'), darkMark);
  return texel(
    rgb,
    clamp01(lerp(0.74, 0.14, darkMark) + streak * 0.14),
    lerp(0.76, 0.94, darkMark),
  );
};

/** Ringed tropical palm trunk bark with horizontal leaf-scar ridges. */
export const samplePalmLogSide: StructureTileFn = (u, v, seed) => {
  const sOff = (seed % 37) * 0.013;
  const warp = (periodicFbm2(u + sOff, v, 6, 6, 2, 5497) - 0.5) * 0.08;
  const ring = Math.sin((v * 7 + warp * 4) * Math.PI * 2) * 0.5 + 0.5;
  const fiber = periodicFbm2(u + sOff, v, 24, 8, 3, 5503);
  const ridge = smoothstep(0.22, 0.78, ring) * 0.68 + fiber * 0.32;
  const rgb = mixRgb(hex('#4e341e'), mixRgb(hex('#755132'), hex('#966d46'), fiber), ridge);
  return texel(rgb, clamp01(0.16 + ridge * 0.76), clamp01(0.92 - ridge * 0.16));
};

const sampleLogTop =
  (
    bark: LinearTriple,
    coreDark: LinearTriple,
    coreLight: LinearTriple,
    baseSeed: number,
  ): StructureTileFn =>
  (u, v) => {
    const dx = u - 0.5;
    const dy = v - 0.5;
    const warp = (periodicFbm2(u, v, 6, 6, 3, baseSeed) - 0.5) * 0.04;
    const r = Math.hypot(dx, dy) + warp;
    const ring = Math.sin(r * 24 * Math.PI * 2) * 0.5 + 0.5;
    const ray = Math.sin(Math.atan2(dy, dx) * 16 + warp * 22) * 0.5 + 0.5;
    const collar = smoothstep(0.4, 0.44, r);
    const heart = mixRgb(coreDark, coreLight, ring * 0.68 + ray * 0.18 + 0.14);
    const rgb = mixRgb(heart, bark, collar);
    const h = lerp(0.54 + ring * 0.3, 0.28 + ray * 0.25, collar);
    return texel(rgb, h, lerp(0.74 + (1 - ring) * 0.14, 0.92, collar));
  };

export const sampleOakLogTop = sampleLogTop(hex('#4d3820'), hex('#856036'), hex('#ab824e'), 5501);
export const sampleSpruceLogTop = sampleLogTop(
  hex('#332111'),
  hex('#593a1f'),
  hex('#785231'),
  5531,
);
export const sampleDarkOakLogTop = sampleLogTop(
  hex('#26180f'),
  hex('#382313'),
  hex('#4e321d'),
  5563,
);

const sampleDoorWood =
  (
    dark: LinearTriple,
    mid: LinearTriple,
    light: LinearTriple,
    brass: LinearTriple,
    baseSeed: number,
  ): StructureTileFn =>
  (u, v, seed) => {
    const inPaneL = u >= 0.22 && u <= 0.43 && v >= 0.14 && v <= 0.36;
    const inPaneR = u >= 0.57 && u <= 0.78 && v >= 0.14 && v <= 0.36;
    if (inPaneL || inPaneR) return texel(hex('#9ec9d9'), 0.2, 0.12, 0, 0);
    const inHandle = Math.hypot(u - 0.8, v - 0.48) < 0.06;
    if (inHandle) return texel(brass, 0.92, 0.26, 0.9);
    const border = smoothstep(0.04, 0.08, Math.min(Math.min(u, 1 - u), Math.min(v, 1 - v)));
    const recess = u >= 0.19 && u <= 0.81 && v >= 0.5 && v <= 0.84;
    const plank = sampleWoodPlanks(u, v, seed, {
      dark,
      mid,
      light,
      seam: scaleRgb(dark, 0.7),
      planks: 4,
      vertical: true,
      baseSeed,
    });
    const tone = scaleRgb(plank.rgb, border * (recess ? 0.88 : 1) + (1 - border) * 0.65);
    return texel(tone, plank.height * (recess ? 0.75 : 1) * (0.6 + 0.4 * border), plank.roughness);
  };

export const sampleOakDoor = sampleDoorWood(
  hex('#75522a'),
  hex('#9c7240'),
  hex('#b38854'),
  hex('#e0b34c'),
  5623,
);
export const sampleSpruceDoor = sampleDoorWood(
  hex('#4e321a'),
  hex('#694526'),
  hex('#7d5432'),
  hex('#c7ccd4'),
  5651,
);

export const sampleOakTrapdoor: StructureTileFn = (u, v, seed) => {
  const holeL = (u >= 0.14 && u <= 0.43) || (u >= 0.57 && u <= 0.86);
  const holeV = (v >= 0.14 && v <= 0.43) || (v >= 0.57 && v <= 0.86);
  if (holeL && holeV) return texel(hex('#000000'), 0.1, 0.8, 0, 0);
  return sampleOakPlanks(u, v, seed);
};

export const sampleSpruceTrapdoor: StructureTileFn = (u, v, seed) => {
  const frame = smoothstep(0.08, 0.14, Math.min(Math.min(u, 1 - u), Math.min(v, 1 - v)));
  const plank = sampleSprucePlanks(u, v, seed);
  return texel(
    scaleRgb(plank.rgb, 0.75 + 0.25 * frame),
    plank.height * (0.7 + 0.3 * frame),
    plank.roughness,
  );
};

export const sampleLadder: StructureTileFn = (u, v) => {
  const rail = (u >= 0.12 && u <= 0.25) || (u >= 0.75 && u <= 0.88);
  const rung = u >= 0.15 && u <= 0.85 && (v * 4) % 1 >= 0.35 && (v * 4) % 1 <= 0.65;
  if (!rail && !rung) return texel(hex('#000000'), 0.1, 0.8, 0, 0);
  const grain = periodicFbm2(u, v, 8, 16, 2, 5701);
  return texel(mixRgb(hex('#7c552e'), hex('#b07d4b'), grain), rail ? 0.78 : 0.66, 0.82);
};

export const sampleBarrelSide: StructureTileFn = (u, v, seed) => {
  const isBand = (v >= 0.18 && v <= 0.3) || (v >= 0.68 && v <= 0.8);
  if (isBand) {
    const brush = periodicFbm2(u, v, 16, 4, 2, 5741);
    return texel(mixRgb(hex('#333840'), hex('#4e5560'), brush), 0.88, 0.34, 0.88);
  }
  return sampleWoodPlanks(u, v, seed, {
    dark: hex('#5b3d22'),
    mid: hex('#785130'),
    light: hex('#8f643e'),
    seam: hex('#3b2613'),
    planks: 4,
    vertical: true,
    baseSeed: 5779,
  });
};

export const sampleChest: StructureTileFn = (u, v, seed) => {
  const isLock = u >= 0.38 && u <= 0.62 && v >= 0.26 && v <= 0.48;
  if (isLock) return texel(hex('#d9b54c'), 0.94, 0.26, 0.92);
  const isRim = u < 0.08 || u > 0.92 || v < 0.08 || v > 0.92 || (v >= 0.32 && v <= 0.42);
  if (isRim) return texel(hex('#362211'), 0.4, 0.84);
  return sampleOakPlanks(u, v, seed);
};

export const sampleBookshelf: StructureTileFn = (u, v, seed) => {
  const inRowA = u >= 0.08 && u <= 0.92 && v >= 0.12 && v <= 0.44;
  const inRowB = u >= 0.08 && u <= 0.92 && v >= 0.56 && v <= 0.88;
  if (!inRowA && !inRowB) return sampleOakPlanks(u, v, seed);
  const row = inRowA ? 0 : 1;
  const bookCol = Math.floor(u * 9);
  const topGap = hash2d(bookCol + 3, row, 5813) * 0.08;
  const rowTop = inRowA ? 0.12 : 0.56;
  if (v < rowTop + topGap) return texel(hex('#22150c'), 0.16, 0.92);
  const spines = [hex('#a33430'), hex('#326391'), hex('#427c44'), hex('#c29132'), hex('#7a4586')];
  const spine = spines[Math.floor(hash2d(bookCol, row, seed + 5843) * spines.length)!]!;
  const edge = smoothstep(0.05, 0.18, Math.min((u * 9) % 1, 1 - ((u * 9) % 1)));
  return texel(scaleRgb(spine, 0.72 + 0.28 * edge), 0.45 + 0.32 * edge, 0.74);
};

export const sampleCraftingSide: StructureTileFn = (u, v, seed) => {
  const isToolA = u >= 0.18 && u <= 0.36 && v >= 0.2 && v <= 0.62;
  const isToolB = u >= 0.62 && u <= 0.76 && v >= 0.22 && v <= 0.68;
  if (isToolA) return texel(hex('#a3adb8'), 0.84, 0.3, 0.88);
  if (isToolB) return texel(hex('#54351e'), 0.8, 0.78);
  return sampleSprucePlanks(u, v, seed);
};

export const sampleCraftingTop: StructureTileFn = (u, v, seed) => {
  const inGrid = u >= 0.08 && u <= 0.92 && v >= 0.08 && v <= 0.92;
  if (!inGrid) return sampleSprucePlanks(u, v, seed);
  const gu = (u - 0.08) / 0.84;
  const gv = (v - 0.08) / 0.84;
  const line = Math.min((gu * 3) % 1, 1 - ((gu * 3) % 1), (gv * 3) % 1, 1 - ((gv * 3) % 1));
  const seam = smoothstep(0.03, 0.09, line);
  const wood = sampleOakPlanks(u, v, seed);
  return texel(mixRgb(hex('#52341a'), wood.rgb, seam), 0.34 + seam * 0.5, wood.roughness);
};
