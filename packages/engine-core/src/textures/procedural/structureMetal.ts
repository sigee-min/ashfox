import { clamp01 } from '@ashfox/internal-contracts';
import type { LinearTriple } from './contract';
import { fract, lerp, mixRgb, periodicFbm2, periodicVoronoi2, scaleRgb, smoothstep } from './noise';
import { hex, sampleMasonryCourse, texel, type StructureTileFn } from './structureBase';

export const sampleIronBlock: StructureTileFn = (u, v, seed, variant) =>
  sampleMasonryCourse(u, v, seed, variant, {
    dark: hex('#9ea7b1'),
    mid: hex('#b8c0c9'),
    light: hex('#d0d7df'),
    mortar: hex('#737b85'),
    courses: 2,
    cols: 2,
    mortarWidth: 0.03,
    roughBase: 0.3,
    metallic: 0.9,
    baseSeed: 8101,
  });

export const sampleGoldBlock: StructureTileFn = (u, v, seed, variant) =>
  sampleMasonryCourse(u, v, seed, variant, {
    dark: hex('#bd8c22'),
    mid: hex('#e0aa32'),
    light: hex('#f2c754'),
    mortar: hex('#8a6014'),
    courses: 2,
    cols: 2,
    mortarWidth: 0.03,
    roughBase: 0.24,
    metallic: 0.94,
    baseSeed: 8147,
  });

const sampleCopperStage =
  (
    dark: LinearTriple,
    mid: LinearTriple,
    light: LinearTriple,
    seam: LinearTriple,
    rough: number,
    metal: number,
    baseSeed: number,
  ): StructureTileFn =>
  (u, v, seed, variant) =>
    sampleMasonryCourse(u, v, seed, variant, {
      dark,
      mid,
      light,
      mortar: seam,
      courses: 2,
      cols: 2,
      mortarWidth: 0.032,
      roughBase: rough,
      metallic: metal,
      baseSeed,
    });

export const sampleCopperBlock = sampleCopperStage(
  hex('#a85738'),
  hex('#c46c47'),
  hex('#db845e'),
  hex('#753a22'),
  0.28,
  0.9,
  8201,
);
export const sampleExposedCopper = sampleCopperStage(
  hex('#8c573d'),
  hex('#a86b4c'),
  hex('#bd7f5e'),
  hex('#623d2b'),
  0.44,
  0.78,
  8237,
);
export const sampleWeatheredCopper = sampleCopperStage(
  hex('#588069'),
  hex('#6c9980'),
  hex('#80ad94'),
  hex('#42614f'),
  0.62,
  0.45,
  8273,
);
export const sampleOxidizedCopper = sampleCopperStage(
  hex('#3d7d6c'),
  hex('#4e9985'),
  hex('#63ad9a'),
  hex('#2d5c50'),
  0.76,
  0.2,
  8311,
);

export const sampleBrushedMetal =
  (baseHex: string, rough: number, metal: number, baseSeed: number): StructureTileFn =>
  (u, v, _seed, variant) => {
    const base = hex(baseHex);
    const edge = smoothstep(0.025, 0.075, Math.min(Math.min(u, 1 - u), Math.min(v, 1 - v)));
    const streak = periodicFbm2(u + (variant & 1) * 0.25, v, 3, 28, 3, baseSeed);
    const tone = scaleRgb(base, (0.82 + 0.3 * streak) * (0.7 + 0.3 * edge));
    return texel(tone, 0.22 + edge * (0.48 + streak * 0.2), rough - streak * 0.08, metal);
  };

export const sampleAnodizedMetal =
  (baseHex: string, baseSeed: number): StructureTileFn =>
  (u, v, _seed, _variant) => {
    const base = hex(baseHex);
    const edge = smoothstep(0.03, 0.09, Math.min(Math.min(u, 1 - u), Math.min(v, 1 - v)));
    const micro = periodicFbm2(u, v, 14, 14, 2, baseSeed);
    return texel(
      scaleRgb(base, (0.72 + 0.28 * edge) * (0.92 + 0.14 * micro)),
      0.28 + edge * 0.52,
      0.42 - micro * 0.06,
      0.82,
    );
  };

export const sampleCorrugatedMetal =
  (baseHex: string, rusty: boolean, baseSeed: number): StructureTileFn =>
  (u, v, _seed, variant) => {
    const base = hex(baseHex);
    const wave = Math.sin(u * 4 * Math.PI * 2) * 0.5 + 0.5;
    const seamV = smoothstep(0.02, 0.06, Math.min(fract(v * 2), 1 - fract(v * 2)));
    const rivet = Math.min(
      Math.hypot(fract(u * 4) - 0.5, fract(v * 2) - 0.14),
      Math.hypot(fract(u * 4) - 0.5, fract(v * 2) - 0.86),
    );
    const isRivet = rivet < 0.045;
    let rgb = scaleRgb(base, (0.74 + wave * 0.34) * (0.72 + 0.28 * seamV));
    let rough = 0.48 - wave * 0.1;
    let metal = 0.82;
    if (rusty) {
      const rustN = periodicFbm2(u + (variant & 1) * 0.25, v, 7, 7, 3, baseSeed + 41);
      const rMask = smoothstep(0.5, 0.82, rustN);
      rgb = mixRgb(rgb, hex('#874626'), rMask * 0.78);
      rough = lerp(rough, 0.9, rMask);
      metal = lerp(metal, 0.18, rMask);
    }
    if (isRivet) return texel(scaleRgb(base, 1.2), 0.92, 0.34, 0.88);
    return texel(rgb, 0.22 + seamV * (0.2 + wave * 0.45), rough, metal);
  };

export const sampleIronFlue: StructureTileFn = (u, v, _seed, variant) => {
  const wave = Math.sin((u + (variant & 1) * 0.1) * 3 * Math.PI * 2) * 0.5 + 0.5;
  const band = smoothstep(0.03, 0.08, Math.min(Math.abs(v - 0.22), Math.abs(v - 0.78)));
  const soot = periodicFbm2(u, v, 10, 10, 2, 8419);
  const rgb = scaleRgb(
    hex('#464c56'),
    (0.76 + wave * 0.24) * (0.68 + 0.32 * band) * (0.88 + 0.16 * soot),
  );
  return texel(rgb, 0.3 + band * (0.22 + wave * 0.35), 0.58 - wave * 0.08, 0.74);
};

export const sampleIronDoor: StructureTileFn = (u, v, _seed, _variant) => {
  if (
    (u >= 0.22 && u <= 0.43 && v >= 0.14 && v <= 0.36) ||
    (u >= 0.57 && u <= 0.78 && v >= 0.14 && v <= 0.36)
  ) {
    return texel(hex('#9ec9d9'), 0.2, 0.12, 0, 0);
  }
  const recess = u >= 0.2 && u <= 0.8 && v >= 0.5 && v <= 0.84;
  const brush = periodicFbm2(u, v, 4, 24, 2, 8501);
  return texel(
    scaleRgb(hex('#b2bac4'), (recess ? 0.82 : 1) * (0.9 + 0.16 * brush)),
    recess ? 0.45 : 0.76,
    0.3,
    0.9,
  );
};

export const sampleIronBars: StructureTileFn = (u, v, _seed, _variant) => {
  const vert = (u >= 0.12 && u <= 0.25) || (u >= 0.44 && u <= 0.56) || (u >= 0.75 && u <= 0.88);
  const horiz = (v >= 0.18 && v <= 0.3) || (v >= 0.68 && v <= 0.8);
  if (!vert && !horiz) return texel(hex('#000000'), 0.1, 0.8, 0, 0);
  const streak = periodicFbm2(u, v, 12, 12, 2, 8543);
  return texel(mixRgb(hex('#424954'), hex('#6b7482'), streak), vert ? 0.82 : 0.68, 0.38, 0.88);
};

export const sampleGlass: StructureTileFn = (u, v, _seed, _variant) => {
  const frame = u < 0.07 || u > 0.93 || v < 0.07 || v > 0.93;
  const glint = Math.abs(u - v) < 0.04 && u > 0.16 && u < 0.42;
  if (!frame && !glint) return texel(hex('#9ad6eb'), 0.4, 0.08, 0, 0);
  return texel(glint ? hex('#e3f5fc') : hex('#7ebbd1'), frame ? 0.78 : 0.52, 0.1, 0, 255);
};

export const sampleStainedGlass: StructureTileFn = (u, v, _seed, _variant) => {
  const frame = smoothstep(0.05, 0.1, Math.min(Math.min(u, 1 - u), Math.min(v, 1 - v)));
  const glint = Math.max(0, 1 - Math.hypot(u - 0.28, v - 0.24) * 3.5) * 0.25;
  const rgb = mixRgb(hex('#cfe7f5'), hex('#f5fbff'), frame * 0.85 + glint);
  return texel(rgb, 0.45 + frame * 0.35, 0.08);
};

export const sampleWindowGlow: StructureTileFn = (u, v, _seed, _variant) => {
  const frame =
    u < 0.11 ||
    u > 0.89 ||
    v < 0.11 ||
    v > 0.89 ||
    Math.abs(u - 0.5) < 0.045 ||
    Math.abs(v - 0.5) < 0.045;
  if (frame) return texel(hex('#473322'), 0.84, 0.76);
  const radial = clamp01(1 - Math.hypot(u - 0.5, v - 0.5) * 1.15);
  return texel(mixRgb(hex('#ffaa45'), hex('#ffe6a8'), radial), 0.32 + radial * 0.25, 0.08);
};

export const sampleEmissivePanel =
  (glowHex: string, frameHex: string, stripOnly: boolean): StructureTileFn =>
  (u, v, _seed, _variant) => {
    const active = stripOnly
      ? v >= 0.14 && v <= 0.86
      : u >= 0.12 && u <= 0.88 && v >= 0.12 && v <= 0.88;
    if (!active) return texel(hex(frameHex), 0.82, 0.42, 0.75);
    const dist = stripOnly ? Math.abs(v - 0.5) * 2.5 : Math.hypot(u - 0.5, v - 0.5) * 1.8;
    const core = clamp01(1 - dist);
    return texel(mixRgb(hex(glowHex), hex('#fff8d6'), core * 0.65), 0.45 + core * 0.25, 0.08);
  };

export const sampleLantern =
  (soul: boolean): StructureTileFn =>
  (u, v, _seed, _variant) => {
    const cap = v < 0.14 || v > 0.86 || u < 0.14 || u > 0.86;
    if (cap) return texel(hex('#333a44'), 0.86, 0.42, 0.82);
    const core = clamp01(1 - Math.hypot(u - 0.5, v - 0.5) * 2);
    const outer = hex(soul ? '#42dce8' : '#ffab38');
    const inner = hex(soul ? '#c4fbff' : '#fff0a8');
    return texel(mixRgb(outer, inner, core), 0.42 + core * 0.3, 0.1);
  };

export const sampleTorch: StructureTileFn = (u, v, _seed, _variant) => {
  if (u < 0.36 || u > 0.64 || v < 0.06) return texel(hex('#000000'), 0.1, 0.8, 0, 0);
  if (v <= 0.32) {
    const core = clamp01(1 - Math.hypot((u - 0.5) * 5, (v - 0.2) * 6));
    return texel(mixRgb(hex('#ff9d2e'), hex('#fff3a1'), core), 0.75, 0.12);
  }
  return texel(
    mixRgb(hex('#634324'), hex('#855b33'), periodicFbm2(u, v, 12, 12, 2, 8609)),
    0.68,
    0.84,
  );
};

export const sampleBed =
  (red = true): StructureTileFn =>
  (u, v, _seed, _variant) => {
    if (v < 0.32)
      return texel(
        mixRgb(hex('#dcd8ce'), hex('#efebe2'), periodicFbm2(u, v, 10, 10, 2, 8647)),
        0.78,
        0.86,
      );
    const weave = Math.sin(u * 28 * Math.PI * 2) * Math.sin(v * 28 * Math.PI * 2) * 0.5 + 0.5;
    const col = red ? hex('#b8322c') : hex('#3252a8');
    return texel(scaleRgb(col, 0.86 + 0.2 * weave), 0.52 + weave * 0.14, 0.9);
  };

export const sampleCarpet =
  (aHex: string, bHex: string, cHex: string): StructureTileFn =>
  (u, v, _seed, _variant) => {
    const ring = Math.max(Math.abs(u - 0.5), Math.abs(v - 0.5));
    const weave = Math.sin(u * 32 * Math.PI * 2) * Math.sin(v * 32 * Math.PI * 2) * 0.5 + 0.5;
    const base = ring < 0.24 ? hex(cHex) : ring < 0.38 ? hex(bHex) : hex(aHex);
    return texel(scaleRgb(base, 0.88 + weave * 0.18), 0.45 + weave * 0.18, 0.92);
  };

export const sampleFlowerPot: StructureTileFn = (u, v, _seed, _variant) => {
  if (v >= 0.5 && u >= 0.25 && u <= 0.75) return texel(hex('#8c4e37'), 0.74, 0.86);
  if (v >= 0.24 && v < 0.5 && u >= 0.37 && u <= 0.63) return texel(hex('#477a38'), 0.64, 0.84);
  if (v >= 0.06 && v < 0.26 && u >= 0.25 && u <= 0.75) return texel(hex('#d9534f'), 0.8, 0.76);
  return texel(hex('#000000'), 0.1, 0.8, 0, 0);
};

export const sampleFlowerBox: StructureTileFn = (u, v, _seed, variant) => {
  if (v >= 0.62) {
    const grain = periodicFbm2(u, v, 8, 12, 2, 8707);
    return texel(mixRgb(hex('#4a2f1a'), hex('#6e492b'), grain), 0.76, 0.84);
  }
  const shift = (variant & 1) * 0.12;
  const flower = Math.min(
    Math.hypot(u - 0.2 - shift, v - 0.28),
    Math.hypot(u - 0.5, v - 0.38),
    Math.hypot(u - 0.8 + shift, v - 0.22),
  );
  if (flower < 0.1) return texel(flower < 0.04 ? hex('#fff0a8') : hex('#e66b4c'), 0.86, 0.72);
  const leaf = periodicVoronoi2(u, v, 8, 6, 0.85, 8741);
  return texel(
    mixRgb(hex('#386928'), hex('#5f9e46'), smoothstep(0.5, 0.1, leaf.f1)),
    0.4 + smoothstep(0.5, 0.1, leaf.f1) * 0.4,
    0.86,
  );
};
