import { clamp, lerp, smoothstep } from '@ashfox/internal-contracts';
import { srgbChannelToLinear } from '../colorSpace';
import type { LinearTriple, TexelSample } from './contract';
import { sampleBotanicalLeafTile } from './leafTile';
import { periodicFbm2, periodicVoronoi2, warpedFbm2 } from './noise';

const neutral = (
  lum: number,
  height: number,
  roughness: number,
  region: string,
  alpha = 1,
): TexelSample => {
  // Neutral grayscale linear value whose sRGB byte stays >= 126 (0.50..0.99) for clean tinting.
  const lin = srgbChannelToLinear(clamp(lum, 0.5, 0.99));
  const rgb: LinearTriple = [lin, lin, lin];
  return { rgb, height, roughness, alpha, region };
};

/** Domain-warped vertical bark fissures & fibrous ridges (zero black cartoon grid lines). */
export const samplePropBark = (u: number, v: number): TexelSample => {
  const warp = (periodicFbm2(u, v, 8, 4, 3, 2111) - 0.5) * 0.1;
  const plates = periodicVoronoi2(u + warp * 0.45, v, 14, 3, 0.76, 2143);
  const groove = smoothstep(0.02, 0.12, plates.edge);
  const ridge = Math.sin((u * 14 + warp * 10) * Math.PI * 2) * 0.5 + 0.5;
  const fiber = periodicFbm2(u, v, 36, 6, 4, 2179);
  const crest = clamp(groove * 0.55 + ridge * 0.25 + fiber * 0.2, 0, 1);
  return neutral(
    lerp(0.51, 0.94, crest),
    clamp(0.1 + crest * 0.86, 0.08, 0.98),
    clamp(0.95 - crest * 0.2, 0.72, 0.96),
    'prop_bark',
  );
};

export const samplePropBarkPale = (u: number, v: number): TexelSample => {
  const band = Math.sin(v * 6 * Math.PI * 2) * 0.04;
  const lent = periodicVoronoi2(u, v, 4, 14, 0.75, 2311);
  const streak = periodicFbm2(u, v, 4, 24, 2, 2347);
  const darkMark = smoothstep(0.22, 0.08, lent.f1) * (lent.cellHash > 0.68 ? 1 : 0);
  const lum = lerp(0.84 + band + streak * 0.12, 0.51, darkMark);
  return neutral(
    lum,
    clamp(lerp(0.7, 0.12, darkMark) + streak * 0.15, 0.08, 0.96),
    lerp(0.78, 0.94, darkMark),
    'prop_bark_pale',
  );
};

const quantizeTileUv = (u: number, v: number, gridPx: number): readonly [number, number] => [
  (Math.floor((((u % 1) + 1) % 1) * gridPx) + 0.5) / gridPx,
  (Math.floor((((v % 1) + 1) % 1) * gridPx) + 0.5) / gridPx,
];

export const samplePropLeafBroad = (u: number, v: number, size = 128): TexelSample =>
  sampleBotanicalLeafTile('broad', u, v, size);

export const samplePropLeafBirch = (u: number, v: number, size = 128): TexelSample =>
  sampleBotanicalLeafTile('birch', u, v, size);

export const samplePropLeafNeedle = (u: number, v: number, size = 128): TexelSample =>
  sampleBotanicalLeafTile('needle', u, v, size);

export const samplePropLeafFrond = (u: number, v: number): TexelSample => {
  const [qu, qv] = quantizeTileUv(u, v, 64);
  const localU = (qu * 2) % 1;
  const distMid = Math.abs(localU - 0.5);
  const rib = distMid < 0.055 ? 1 : 0;
  const pinna = (Math.floor((distMid * 14 + qv * 10) * 2) & 1) === 0 && distMid < 0.42 ? 1 : 0;
  const tier = rib === 1 ? 3 : pinna === 1 ? 2 : distMid < 0.44 ? 1 : 0;
  const lumTable = [0.51, 0.64, 0.84, 0.98] as const;
  const heightTable = [0.12, 0.36, 0.72, 0.96] as const;
  const roughTable = [0.92, 0.84, 0.72, 0.64] as const;
  return neutral(lumTable[tier]!, heightTable[tier]!, roughTable[tier]!, 'prop_leaf_frond');
};

export const samplePropMossRock = (u: number, v: number): TexelSample => {
  const rock = periodicVoronoi2(u, v, 4, 4, 0.82, 2609);
  const detail = warpedFbm2(u, v, 8, 8, 0.08, 3, 2647);
  const bevel = smoothstep(0.04, 0.16, rock.edge);
  const val = clamp(bevel * (0.55 + detail * 0.35 + rock.cellHash * 0.15), 0, 1);
  return neutral(
    lerp(0.54, 0.98, val),
    clamp(0.15 + val * 0.8, 0.1, 0.96),
    clamp(0.92 - val * 0.16, 0.72, 0.94),
    'prop_moss_rock',
  );
};

export const samplePropStoneCut = (u: number, v: number): TexelSample => {
  const row = Math.floor(v * 4);
  const su = (u + (row % 2) * 0.5) % 1;
  const eu = Math.min((su * 2) % 1, 1 - ((su * 2) % 1)) * 2;
  const ev = Math.min((v * 4) % 1, 1 - ((v * 4) % 1));
  const mask = smoothstep(0.035, 0.1, Math.min(eu, ev));
  const chisel = periodicFbm2(u, v, 14, 14, 3, 2711);
  return neutral(
    lerp(0.56, 0.96, mask * (0.72 + chisel * 0.28)),
    clamp(0.14 + mask * (0.52 + chisel * 0.28), 0.1, 0.95),
    clamp(0.92 - mask * 0.14, 0.74, 0.94),
    'prop_stone_cut',
  );
};

export const samplePropWoodPlank = (u: number, v: number): TexelSample => {
  const plank = Math.floor(u * 4);
  const lu = u * 4 - plank;
  const lv = (v + plank * 0.31) % 1;
  const seam = smoothstep(0.03, 0.09, Math.min(Math.min(lu, 1 - lu), Math.min(lv, 1 - lv) * 2));
  const warp = (periodicFbm2(u, v, 6, 4, 2, 2801) - 0.5) * 0.15;
  const grain = Math.sin((lu * 3.5 + warp * 4) * Math.PI * 2) * 0.5 + 0.5;
  const val = seam * (0.65 + grain * 0.35);
  return neutral(
    lerp(0.54, 0.96, val),
    clamp(0.14 + val * 0.76, 0.1, 0.94),
    clamp(0.88 - val * 0.14, 0.7, 0.92),
    'prop_wood_plank',
  );
};

export const samplePropThatch = (u: number, v: number): TexelSample => {
  const bundle = Math.floor(u * 8);
  const lu = u * 8 - bundle;
  const lv = (v * 2 + (bundle % 2) * 0.5) % 1;
  const seam =
    smoothstep(0.05, 0.14, Math.min(lu, 1 - lu)) * smoothstep(0.04, 0.12, Math.min(lv, 1 - lv));
  const straw = periodicFbm2(u, v, 24, 6, 3, 2903);
  const val = seam * (0.6 + straw * 0.4);
  return neutral(
    lerp(0.56, 0.96, val),
    clamp(0.18 + val * 0.72, 0.12, 0.94),
    clamp(0.94 - straw * 0.1, 0.8, 0.96),
    'prop_thatch',
  );
};

export const samplePropCloth = (u: number, v: number): TexelSample => {
  const fold = Math.sin(u * 2 * Math.PI * 2) * 0.5 + 0.5;
  const weave = Math.sin(u * 32 * Math.PI * 2) * Math.sin(v * 32 * Math.PI * 2) * 0.5 + 0.5;
  const val = fold * 0.55 + weave * 0.45;
  return neutral(
    lerp(0.62, 0.98, val),
    clamp(0.28 + val * 0.58, 0.2, 0.92),
    clamp(0.92 - weave * 0.08, 0.8, 0.94),
    'prop_cloth',
  );
};

export const samplePropMetal = (u: number, v: number): TexelSample => {
  const rim = smoothstep(0.03, 0.08, Math.min(Math.min(u, 1 - u), Math.min(v, 1 - v)));
  const brush = periodicFbm2(u, v, 4, 32, 3, 3011);
  const val = rim * (0.65 + brush * 0.35);
  return neutral(
    lerp(0.56, 0.98, val),
    clamp(0.24 + val * 0.66, 0.15, 0.95),
    clamp(0.46 - brush * 0.16, 0.24, 0.5),
    'prop_metal',
  );
};

export const samplePropGlassGlow = (u: number, v: number): TexelSample => {
  const border = Math.min(Math.min(u, 1 - u), Math.min(v, 1 - v));
  const lead = Math.min(Math.abs(u - v), Math.abs(u + v - 1));
  const frame = smoothstep(0.04, 0.08, Math.min(border, lead * 0.7));
  const glow = clamp(1 - Math.hypot(u - 0.5, v - 0.5) * 0.5, 0.6, 1);
  return neutral(
    lerp(0.56, 0.98, frame * glow),
    clamp(0.26 + frame * glow * 0.66, 0.2, 0.94),
    lerp(0.46, 0.18, frame),
    'prop_glass_glow',
  );
};

export const samplePropSoil = (u: number, v: number): TexelSample => {
  const furrow = Math.sin(v * 4 * Math.PI * 2) * 0.5 + 0.5;
  const clod = warpedFbm2(u, v, 8, 8, 0.08, 3, 3109);
  const val = furrow * 0.45 + clod * 0.55;
  return neutral(
    lerp(0.55, 0.96, val),
    clamp(0.14 + val * 0.76, 0.1, 0.94),
    clamp(0.95 - val * 0.08, 0.84, 0.96),
    'prop_soil',
  );
};

export const samplePropWater = (u: number, v: number): TexelSample => {
  const wave =
    Math.sin(u * 2 * Math.PI * 2 + Math.cos(v * 2 * Math.PI * 2) * 1.1) * 0.25 +
    Math.cos(v * 3 * Math.PI * 2 - u * Math.PI * 2) * 0.25 +
    0.5;
  return neutral(
    lerp(0.68, 0.99, wave),
    clamp(0.2 + wave * 0.65, 0.15, 0.9),
    clamp(0.18 - wave * 0.1, 0.06, 0.22),
    'prop_water',
  );
};
