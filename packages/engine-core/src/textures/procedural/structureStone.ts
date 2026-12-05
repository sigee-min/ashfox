import { clamp01 } from '@ashfox/internal-contracts';
import {
  lerp,
  mixRgb,
  periodicFbm2,
  periodicVoronoi2,
  scaleRgb,
  smoothstep,
  warpedFbm2,
} from './noise';
import {
  hex,
  sampleCobbleField,
  sampleMasonryCourse,
  texel,
  type StructureTileFn,
} from './structureBase';

export const sampleStonePlain: StructureTileFn = (u, v, seed, variant) => {
  const sOff = (variant & 3) * 0.25 + (seed % 53) * 0.017;
  const f1 = warpedFbm2(u + sOff, v, 5, 5, 0.09, 4, 4101);
  const vor = periodicVoronoi2(u + sOff, v, 6, 6, 0.86, 4127);
  const crack = smoothstep(0.02, 0.09, vor.edge);
  const speck = periodicFbm2(u, v, 24, 24, 2, 4153);
  let rgb = mixRgb(hex('#666c74'), hex('#7c828b'), smoothstep(0.2, 0.78, f1));
  rgb = mixRgb(rgb, hex('#8f959e'), smoothstep(0.55, 0.92, f1 * 0.65 + speck * 0.35) * 0.65);
  rgb = mixRgb(hex('#52575e'), rgb, 0.55 + 0.45 * crack);
  return texel(rgb, 0.22 + crack * (0.28 + f1 * 0.38) + speck * 0.08, 0.88 - f1 * 0.1);
};

export const sampleSmoothStone: StructureTileFn = (u, v, _seed, _variant) => {
  const edge = Math.min(Math.min(u, 1 - u), Math.min(v, 1 - v));
  const bevel = smoothstep(0.025, 0.075, edge);
  const grain = periodicFbm2(u, v, 10, 10, 3, 4201);
  const band = Math.sin(v * Math.PI * 2) * 0.05 + 0.5;
  const face = mixRgb(hex('#8a9099'), hex('#a2a8b0'), grain * 0.65 + band * 0.35);
  const rgb = mixRgb(hex('#636870'), face, bevel);
  return texel(rgb, 0.26 + bevel * (0.46 + grain * 0.16), 0.54 - bevel * 0.1);
};

export const sampleTuff: StructureTileFn = (u, v, seed, variant) => {
  const sOff = (variant & 3) * 0.25 + (seed % 47) * 0.015;
  const ash = warpedFbm2(u + sOff, v, 6, 6, 0.1, 4, 4253);
  const pits = periodicVoronoi2(u + sOff, v, 9, 9, 0.9, 4289);
  const pitDrop = (1 - smoothstep(0.07, 0.24, pits.f1)) * 0.18;
  const rgb = mixRgb(hex('#5b5c54'), hex('#75766c'), smoothstep(0.25, 0.82, ash));
  return texel(scaleRgb(rgb, 1 - pitDrop * 0.35), 0.32 + ash * 0.48 - pitDrop, 0.91 - ash * 0.06);
};

export const sampleCobblestone: StructureTileFn = (u, v, seed, variant) =>
  sampleCobbleField(u, v, seed, variant, {
    dark: hex('#5c6066'),
    mid: hex('#73787f'),
    light: hex('#8a8f96'),
    mortar: hex('#464a50'),
    cells: 5,
    baseSeed: 4301,
  });

export const sampleMossyCobblestone: StructureTileFn = (u, v, seed, variant) =>
  sampleCobbleField(u, v, seed, variant, {
    dark: hex('#5a6063'),
    mid: hex('#6f7678'),
    light: hex('#858c8b'),
    mortar: hex('#434947'),
    cells: 5,
    moss: true,
    baseSeed: 4349,
  });

export const sampleStoneBricks: StructureTileFn = (u, v, seed, variant) =>
  sampleMasonryCourse(u, v, seed, variant, {
    dark: hex('#696e75'),
    mid: hex('#7b8088'),
    light: hex('#8e939b'),
    mortar: hex('#4d525a'),
    courses: 4,
    cols: 2,
    mortarWidth: 0.04,
    roughBase: 0.88,
    baseSeed: 4409,
  });

export const sampleMossyStoneBricks: StructureTileFn = (u, v, seed, variant) =>
  sampleMasonryCourse(u, v, seed, variant, {
    dark: hex('#646a6f'),
    mid: hex('#767d80'),
    light: hex('#888f90'),
    mortar: hex('#49504e'),
    courses: 4,
    cols: 2,
    mortarWidth: 0.04,
    moss: true,
    roughBase: 0.89,
    baseSeed: 4451,
  });

export const sampleWeatheredStone: StructureTileFn = (u, v, seed, variant) =>
  sampleMasonryCourse(u, v, seed, variant, {
    dark: hex('#52565c'),
    mid: hex('#646970'),
    light: hex('#767b82'),
    mortar: hex('#3b3f45'),
    courses: 4,
    cols: 2,
    mortarWidth: 0.045,
    moss: true,
    roughBase: 0.9,
    baseSeed: 4507,
  });

export const sampleDeepslateBricks: StructureTileFn = (u, v, seed, variant) =>
  sampleMasonryCourse(u, v, seed, variant, {
    dark: hex('#383d45'),
    mid: hex('#474d56'),
    light: hex('#585f69'),
    mortar: hex('#262a31'),
    courses: 4,
    cols: 2,
    mortarWidth: 0.038,
    roughBase: 0.86,
    baseSeed: 4561,
  });

export const samplePolishedAndesite: StructureTileFn = (u, v, seed, variant) =>
  sampleMasonryCourse(u, v, seed, variant, {
    dark: hex('#767a80'),
    mid: hex('#878b91'),
    light: hex('#999da3'),
    mortar: hex('#5e6268'),
    courses: 2,
    cols: 2,
    mortarWidth: 0.028,
    roughBase: 0.56,
    baseSeed: 4603,
  });

/** Dressed quoin / chiseled ashlar stone block with nested chamfered moldings. */
export const sampleChiseledStoneBricks: StructureTileFn = (u, v, _seed, _variant) => {
  const dx = Math.abs(u - 0.5);
  const dy = Math.abs(v - 0.5);
  const ring = Math.max(dx, dy);
  const outer = smoothstep(0.45, 0.48, ring);
  const grooveA = 1 - smoothstep(0.015, 0.038, Math.abs(ring - 0.34));
  const grooveB = 1 - smoothstep(0.015, 0.038, Math.abs(ring - 0.18));
  const chisel = periodicFbm2(u, v, 14, 14, 3, 4649);
  let rgb = mixRgb(hex('#757a82'), hex('#8e949c'), chisel);
  rgb = mixRgb(rgb, hex('#a2a8b0'), smoothstep(0.18, 0.06, ring) * 0.45);
  rgb = mixRgb(rgb, hex('#4f545c'), Math.max(outer, Math.max(grooveA, grooveB)) * 0.82);
  const h = clamp01(0.68 + chisel * 0.16 - outer * 0.35 - Math.max(grooveA, grooveB) * 0.3);
  return texel(rgb, h, 0.54 + Math.max(grooveA, grooveB) * 0.24 - chisel * 0.06);
};

export const sampleBricks: StructureTileFn = (u, v, seed, variant) =>
  sampleMasonryCourse(u, v, seed, variant, {
    dark: hex('#7d3e2e'),
    mid: hex('#964d3a'),
    light: hex('#b06149'),
    mortar: hex('#afa392'),
    courses: 6,
    cols: 3,
    mortarWidth: 0.052,
    roughBase: 0.91,
    baseSeed: 4703,
  });

export const sampleRedNetherBricks: StructureTileFn = (u, v, seed, variant) =>
  sampleMasonryCourse(u, v, seed, variant, {
    dark: hex('#461315'),
    mid: hex('#5b1a1c'),
    light: hex('#702426'),
    mortar: hex('#2d0c0e'),
    courses: 4,
    cols: 2,
    mortarWidth: 0.045,
    roughBase: 0.88,
    baseSeed: 4751,
  });

export const samplePurpur: StructureTileFn = (u, v, seed, variant) =>
  sampleMasonryCourse(u, v, seed, variant, {
    dark: hex('#8a658a'),
    mid: hex('#a47ba4'),
    light: hex('#b992b9'),
    mortar: hex('#6c4e6c'),
    courses: 4,
    cols: 2,
    mortarWidth: 0.036,
    roughBase: 0.72,
    baseSeed: 4801,
  });

export const sampleHearthEmber: StructureTileFn = (u, v, _seed, variant) => {
  const shift = (variant & 1) * 0.06;
  const dist = Math.hypot(u - 0.5 - shift * 0.3, v - 0.54);
  const crack = periodicVoronoi2(u, v, 8, 8, 0.85, 4861);
  const glow = clamp01(
    1 - smoothstep(0.12, 0.44, dist) + (1 - smoothstep(0.03, 0.14, crack.edge)) * 0.35,
  );
  const coal = mixRgb(hex('#291912'), hex('#462619'), periodicFbm2(u, v, 12, 12, 2, 4889));
  const fire = mixRgb(hex('#ff6b1a'), hex('#ffe278'), clamp01(1 - dist * 2.2));
  const rgb = mixRgb(coal, fire, smoothstep(0.25, 0.82, glow));
  return texel(rgb, 0.25 + (1 - glow) * 0.45, lerp(0.92, 0.22, glow));
};

export const sampleFurnace =
  (lit: boolean): StructureTileFn =>
  (u, v, seed, variant) => {
    const inHood = u >= 0.24 && u <= 0.76 && v >= 0.12 && v <= 0.31;
    const inFire = u >= 0.24 && u <= 0.76 && v >= 0.56 && v <= 0.88;
    if (inHood) return texel(hex('#25272b'), 0.15, 0.85);
    if (inFire) {
      if (!lit) return texel(hex('#1e2024'), 0.12, 0.88);
      const glow = clamp01(1 - Math.hypot((u - 0.5) * 2.4, (v - 0.72) * 3.5));
      return texel(mixRgb(hex('#ff7019'), hex('#ffe46e'), glow), 0.18 + glow * 0.25, 0.2);
    }
    return sampleStoneBricks(u, v, seed, variant);
  };

export const sampleCampfire: StructureTileFn = (u, v, _seed, _variant) => {
  const dx = Math.abs(u - 0.5);
  const dy = Math.abs(v - 0.5);
  const isLog = v > 0.62 || v < 0.16;
  if (isLog) {
    const wood = mixRgb(hex('#3a2515'), hex('#563820'), periodicFbm2(u, v, 10, 6, 2, 4919));
    return texel(wood, 0.68, 0.88);
  }
  const flame = clamp01(1 - Math.hypot(dx * 2.3, dy * 2.1));
  return texel(mixRgb(hex('#ff8524'), hex('#ffe87a'), flame), 0.3 + flame * 0.4, 0.35);
};
