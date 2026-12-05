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

interface PlasterParams {
  readonly shadow: LinearTriple;
  readonly base: LinearTriple;
  readonly highlight: LinearTriple;
  readonly dampTint: LinearTriple;
  readonly baseSeed: number;
}

/**
 * Hand-troweled lime stucco / daub plaster: sweeping trowel arc relief, fine lime-grit
 * aggregate, hairline crazing, and warm-cool mineral dampness modulation (never flat plastic!).
 */
const sampleTroweledPlaster =
  (p: PlasterParams): StructureTileFn =>
  (u, v, seed, variant) => {
    const sOff = (variant & 3) * 0.25 + (seed % 89) * 0.013;
    const warp = (periodicFbm2(u + sOff, v, 4, 4, 2, p.baseSeed) - 0.5) * 0.14;
    const trowelArc = Math.sin((u * 2.5 + v * 1.5 + warp * 3.8) * Math.PI * 2) * 0.5 + 0.5;
    const smear = warpedFbm2(u + sOff, v, 5, 5, 0.11, 2, p.baseSeed + 31);
    const grit = periodicFbm2(u + sOff, v, 28, 28, 1, p.baseSeed + 67);
    const craze = periodicVoronoi2(u + sOff, v, 4, 4, 0.9, p.baseSeed + 101);
    const hairline =
      (1 - smoothstep(0.012, 0.042, craze.edge)) * (craze.cellHash > 0.55 ? 0.16 : 0);

    // Subtle mineral damp/weathering blotches + vertical eaves/sill tonal gradient (periodic-safe)
    const dampNoise = periodicFbm2(u + 0.37, v + 0.19, 3, 2, 2, p.baseSeed + 149);
    const dampGrad = (0.5 - 0.5 * Math.cos(v * Math.PI * 2)) * 0.35 + dampNoise * 0.65;
    const dampMask = smoothstep(0.45, 0.85, dampGrad) * 0.38;

    let rgb = mixRgb(p.shadow, p.base, smoothstep(0.18, 0.78, smear * 0.65 + trowelArc * 0.35));
    rgb = mixRgb(rgb, p.highlight, smoothstep(0.58, 0.94, trowelArc * 0.55 + grit * 0.45) * 0.45);
    rgb = mixRgb(rgb, p.dampTint, dampMask);
    rgb = scaleRgb(rgb, 1 - hairline * 0.35);

    const h = clamp01(0.42 + trowelArc * 0.24 + smear * 0.18 + grit * 0.1 - hairline);
    const r = clamp01(0.93 - trowelArc * 0.06 - smear * 0.04 + dampMask * 0.04);
    return texel(rgb, h, r);
  };

export const samplePlasterWhite = sampleTroweledPlaster({
  shadow: hex('#cfc5b2'),
  base: hex('#e5dccb'),
  highlight: hex('#f0e9da'),
  dampTint: hex('#b8b2a2'),
  baseSeed: 7103,
});

export const samplePlasterCream = sampleTroweledPlaster({
  shadow: hex('#cbbd9f'),
  base: hex('#e2d4b7'),
  highlight: hex('#eee3cb'),
  dampTint: hex('#b5a990'),
  baseSeed: 7151,
});

export const sampleTerracotta = sampleTroweledPlaster({
  shadow: hex('#8c4f3a'),
  base: hex('#a8634a'),
  highlight: hex('#bd785d'),
  dampTint: hex('#6e4132'),
  baseSeed: 7207,
});

export const sampleRedTerracotta = sampleTroweledPlaster({
  shadow: hex('#6e2c21'),
  base: hex('#8a392b'),
  highlight: hex('#a14737'),
  dampTint: hex('#56241c'),
  baseSeed: 7253,
});

interface ConcreteParams {
  readonly dark: LinearTriple;
  readonly mid: LinearTriple;
  readonly light: LinearTriple;
  readonly seam: LinearTriple;
  readonly tieHoles: boolean;
  readonly roughBase: number;
  readonly baseSeed: number;
}

/** Board-formed dressed architectural concrete with horizontal lift joints and recessed tie cones. */
const sampleArchitecturalConcrete =
  (p: ConcreteParams): StructureTileFn =>
  (u, v, seed, variant) => {
    const courses = 4;
    const row = Math.floor(v * courses);
    const lv = fract(v * courses);
    const seamMask = smoothstep(0.03, 0.09, Math.min(lv, 1 - lv));
    const grain = warpedFbm2(u + (variant & 3) * 0.25, v, 8, 12, 0.05, 3, p.baseSeed);
    const pit = periodicVoronoi2(u, v, 16, 16, 0.88, p.baseSeed + 37);
    const pitDip = (1 - smoothstep(0.05, 0.2, pit.f1)) * (pit.cellHash > 0.7 ? 0.1 : 0);
    const rowTone = hashTileCell(row, variant, seed + p.baseSeed);

    let face = mixRgb(p.dark, p.mid, 0.35 + rowTone * 0.4 + grain * 0.25);
    face = mixRgb(face, p.light, smoothstep(0.6, 0.94, grain) * 0.35);
    let rgb = mixRgb(p.seam, face, seamMask);
    let h = 0.26 + seamMask * (0.44 + grain * 0.16) - pitDip;
    let r = p.roughBase - grain * 0.06 + pitDip * 0.12;

    if (p.tieHoles) {
      const tieDist = Math.min(
        Math.hypot(u - 0.22, v - 0.16),
        Math.hypot(u - 0.78, v - 0.16),
        Math.hypot(u - 0.22, v - 0.66),
        Math.hypot(u - 0.78, v - 0.66),
      );
      const tie = 1 - smoothstep(0.025, 0.048, tieDist);
      rgb = mixRgb(rgb, p.seam, tie * 0.85);
      h = lerp(h, 0.08, tie);
      r = lerp(r, 0.86, tie);
    }
    return texel(rgb, h, r);
  };

export const sampleLightGrayConcrete = sampleArchitecturalConcrete({
  dark: hex('#9ea3ab'),
  mid: hex('#b4b8bf'),
  light: hex('#c6cad0'),
  seam: hex('#7b8088'),
  tieHoles: true,
  roughBase: 0.72,
  baseSeed: 7307,
});

export const sampleGrayConcrete = sampleArchitecturalConcrete({
  dark: hex('#40454d'),
  mid: hex('#4e535c'),
  light: hex('#5e646e'),
  seam: hex('#30343b'),
  tieHoles: true,
  roughBase: 0.74,
  baseSeed: 7349,
});

export const sampleBlackConcrete = sampleArchitecturalConcrete({
  dark: hex('#1d2026'),
  mid: hex('#262a31'),
  light: hex('#323740'),
  seam: hex('#14161b'),
  tieHoles: true,
  roughBase: 0.72,
  baseSeed: 7393,
});

export const sampleWhiteConcrete = sampleArchitecturalConcrete({
  dark: hex('#cfd2d9'),
  mid: hex('#e2e4ea'),
  light: hex('#eef0f4'),
  seam: hex('#b0b5be'),
  tieHoles: true,
  roughBase: 0.68,
  baseSeed: 7433,
});

export const sampleCyanConcrete = sampleArchitecturalConcrete({
  dark: hex('#1a5560'),
  mid: hex('#226b78'),
  light: hex('#2d8190'),
  seam: hex('#123d46'),
  tieHoles: true,
  roughBase: 0.68,
  baseSeed: 7477,
});

export const sampleConcreteCoping = sampleArchitecturalConcrete({
  dark: hex('#8a9099'),
  mid: hex('#9ea4ad'),
  light: hex('#b2b8c0'),
  seam: hex('#6c727a'),
  tieHoles: false,
  roughBase: 0.66,
  baseSeed: 7517,
});

export const sampleSmoothQuartz = sampleArchitecturalConcrete({
  dark: hex('#dad4c9'),
  mid: hex('#eae5dc'),
  light: hex('#f5f1ea'),
  seam: hex('#c2bcb1'),
  tieHoles: false,
  roughBase: 0.58,
  baseSeed: 7561,
});

export const sampleSand: StructureTileFn = (u, v, seed, variant) => {
  const sOff = (variant & 3) * 0.25 + (seed % 43) * 0.017;
  const ripple =
    Math.sin((u * 4 + v * 2 + periodicFbm2(u + sOff, v, 6, 6, 2, 7603) * 0.9) * Math.PI * 2) * 0.5 +
    0.5;
  const grain = periodicFbm2(u + sOff, v, 32, 32, 2, 7639);
  const rgb = mixRgb(hex('#c4b68b'), hex('#ded3aa'), ripple * 0.65 + grain * 0.35);
  return texel(rgb, 0.3 + ripple * 0.42 + grain * 0.18, 0.92 - grain * 0.06);
};

export const sampleGravel: StructureTileFn = (u, v, seed, variant) => {
  const sOff = (variant & 3) * 0.25 + (seed % 47) * 0.015;
  const peb = periodicVoronoi2(u + sOff, v, 9, 9, 0.88, 7703);
  const mask = smoothstep(0.04, 0.14, peb.edge);
  const tone =
    peb.cellHash < 0.35 ? hex('#5e5d5a') : peb.cellHash < 0.7 ? hex('#777571') : hex('#8f8d88');
  return texel(
    mixRgb(hex('#464543'), tone, mask),
    0.16 + mask * (0.4 + peb.cellHash * 0.35),
    0.92 - mask * 0.08,
  );
};
