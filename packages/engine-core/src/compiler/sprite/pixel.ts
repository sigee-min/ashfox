import { clamp01 } from '@ashfox/internal-contracts';
import {
  type LitSpriteShade,
  type SpriteGrain,
  type SpriteLayer,
  type SpriteMaterial,
  type SpritePatternSpec,
  type SpriteShade,
} from '../../project/sprite/contract';
import { linearChannelToSrgb, srgbChannelToLinear } from '../../textures/colorSpace';
import { assertTextureDimensions } from '../../textures/limits';
import { hexToRgb01, mixOklabHex } from '../../textures/oklch';
import { expandRampFive, generateHueShiftedRamp } from '../../textures/paletteRamp';
import {
  canonicalRgbaBackingBuffer,
  sealCanonicalRgba,
  type CanonicalTextureRaster,
} from '../../textures/textureRecipe/raster';
import { type SpritePixelEvidence } from './contract';

export type RgbTriple = readonly [number, number, number];
export type Vec3 = readonly [number, number, number];
type FiveToneRamp = readonly [string, string, string, string, string];
type ShadeModel = NonNullable<LitSpriteShade['model']>;
export type ModelKind = 'dome' | 'metal' | 'gem' | 'emboss' | 'frame';
export type OutlineLayer = Extract<SpriteLayer, { readonly op: 'outline' }>;
export type PatternSampleFn = (x: number, y: number, base: string) => PatternSample;

export const SILHOUETTE_RGB: RgbTriple = [221, 213, 198];
const LUT_STEPS = 64;
const SPECULAR_LINEAR_CAP = 0.94;
export const LIT_BIAS_BIT = 0x1000000;
export const GRADIENT_LIGHT_EDGE = 0.28;
export const GRADIENT_DARK_EDGE = 0.72;
export const PATTERN_LAYER = {
  octaves: 3,
  phase: 0,
  pattern: 'vertical',
  joint_depth: 0.5,
} as const;
const NEIGHBOURS: readonly (readonly [number, number])[] = [
  [1, 0],
  [-1, 0],
  [0, 1],
  [0, -1],
];
export const BAYER_4X4 = [
  [0, 8, 2, 10],
  [12, 4, 14, 6],
  [3, 11, 1, 9],
  [15, 7, 13, 5],
];
export const MODEL_PROPS: Readonly<
  Record<ShadeModel, readonly [ModelKind, number, number, number, number]>
> = {
  standard: ['dome', 20, 0.14, 0, 0],
  metal: ['metal', 28, 0.34, 0.85, 0],
  blade: ['metal', 32, 0.36, 0.9, 0],
  glass: ['dome', 40, 0.28, 0, 0.34],
  gem: ['gem', 48, 0.32, 0, 0.24],
  crystal: ['gem', 48, 0.32, 0, 0.24],
  emboss: ['emboss', 22, 0.2, 0.25, 0],
  gold: ['emboss', 26, 0.34, 0.88, 0],
  ui_9slice: ['frame', 20, 0.16, 0, 0],
};
export const BEVEL_SCALE: Partial<Record<ModelKind, number>> = {
  emboss: 0.85,
  frame: 0.82,
};
export const FORWARD_OFFSETS: readonly (readonly [number, number, number])[] = [
  [-1, 0, 1],
  [0, -1, 1],
  [-1, -1, Math.SQRT2],
  [1, -1, Math.SQRT2],
];
export const BACKWARD_OFFSETS: readonly (readonly [number, number, number])[] = [
  [1, 0, 1],
  [0, 1, 1],
  [1, 1, Math.SQRT2],
  [-1, 1, Math.SQRT2],
];
export const GRAIN_FIELDS = new WeakMap<SpriteGrain, (u: number, v: number) => number>();

export interface RampLut {
  readonly stops: FiveToneRamp;
  readonly rgb: Uint8Array;
}

export interface PatternSample {
  readonly active: boolean;
  readonly material: string;
  readonly toneDelta: number;
  readonly blend?: number;
  readonly isMortar?: boolean;
}

export interface PreparedPattern {
  readonly spec: SpritePatternSpec;
  readonly w: number;
  readonly h: number;
  readonly wrap: boolean;
  readonly sample?: PatternSampleFn;
}

export interface PartShadeSpace {
  readonly at: readonly [number, number];
  readonly scale: number;
}

export interface PreparedShadeLight {
  readonly partSpace: PartShadeSpace | undefined;
  readonly lightVec: Vec3;
  readonly halfVec: Vec3;
}

export interface MaterialShadeInput {
  readonly shade: SpriteShade;
  readonly x: number;
  readonly y: number;
  readonly sdfDist: number;
  readonly gradX: number;
  readonly gradY: number;
  readonly halfThickness?: number;
  readonly spinePerp: number;
  readonly hasSpine: boolean;
  readonly preparedLight?: PreparedShadeLight | null;
}

export interface OutlineCanvasView {
  readonly width: number;
  readonly height: number;
  readonly stage: 'silhouette' | 'shade' | 'grain' | 'final';
  readonly rgba: Float32Array;
  readonly evidence: (SpritePixelEvidence | null)[] | null;
  readonly baseTones: Float64Array | null;
  readonly telemetry: {
    readonly cells: ({ material: string; usedPattern: boolean } | null | undefined)[];
    outlinePixels: number;
    hasRimHighlight: boolean;
  } | null;
}

// --- Canonical raster and Porter-Duff linear-RGB alpha blending ---

export const createCanonicalRaster = (
  width: number,
  height: number,
  rgba: Uint8Array,
): CanonicalTextureRaster => Object.freeze({ width, height, rgba: sealCanonicalRgba(rgba) });

export const isVisibleSpriteAlphaByte = (alpha: number): boolean => alpha > 0;

const toLin = (c: number): number => srgbChannelToLinear(clamp01(c / 255));

const mixLin = (c0: number, w0: number, c1: number, w1: number, invA: number): number =>
  linearChannelToSrgb((toLin(c0) * w0 + toLin(c1) * w1) * invA) * 255;

const writeSolid = (buf: Float32Array, o: number, r: number, g: number, b: number, a: number) => {
  buf[o] = r;
  buf[o + 1] = g;
  buf[o + 2] = b;
  buf[o + 3] = Math.min(1, a) * 255;
};

const blendPair = (
  buf: Float32Array,
  o: number,
  sr: number,
  sg: number,
  sb: number,
  sw: number,
  dw: number,
): void => {
  const outA = sw + dw;
  if (outA <= 1e-5) return;
  const invA = 1 / outA;
  buf[o] = mixLin(sr, sw, buf[o]!, dw, invA);
  buf[o + 1] = mixLin(sg, sw, buf[o + 1]!, dw, invA);
  buf[o + 2] = mixLin(sb, sw, buf[o + 2]!, dw, invA);
  buf[o + 3] = outA * 255;
};

export const blendPixelOver = (
  buf: Float32Array,
  idx: number,
  sr: number,
  sg: number,
  sb: number,
  sa01: number,
): void => {
  if (sa01 <= 0) return;
  const o = idx * 4;
  const da = (buf[o + 3]! / 255) * (1 - sa01);
  if (sa01 >= 0.999 || da <= 1e-6) writeSolid(buf, o, sr, sg, sb, sa01);
  else blendPair(buf, o, sr, sg, sb, sa01, da);
};

export const blendPixelUnder = (
  buf: Float32Array,
  idx: number,
  br: number,
  bg: number,
  bb: number,
  ba01: number,
): void => {
  if (ba01 <= 0) return;
  const o = idx * 4;
  const fa = buf[o + 3]! / 255;
  if (fa >= 0.999) return;
  if (fa <= 1e-6) writeSolid(buf, o, br, bg, bb, ba01);
  else blendPair(buf, o, br, bg, bb, ba01 * (1 - fa), fa);
};

export const floatRgbaToCanonicalRaster = (buf: Float32Array, w: number, h: number) => {
  assertTextureDimensions(w, h, 'Canonical texture');
  const rgba = new Uint8Array(w * h * 4);
  for (let i = 0; i < rgba.length; i += 1) {
    const v = buf[i]!;
    rgba[i] = Math.round(v < 0 ? 0 : v > 255 ? 255 : v);
  }
  return createCanonicalRaster(w, h, rgba);
};

const hasMixedAlpha = (raster: CanonicalTextureRaster, total: number): boolean => {
  if (total < 2) return false;
  const backing = canonicalRgbaBackingBuffer(raster.rgba);
  if (backing) {
    const first = backing[3] !== 0;
    for (let i = 1; i < total; i += 1) if ((backing[i * 4 + 3] !== 0) !== first) return true;
    return false;
  }
  const first = raster.rgba.at(3) !== 0;
  for (let i = 1; i < total; i += 1) if ((raster.rgba.at(i * 4 + 3) !== 0) !== first) return true;
  return false;
};

/** Dilate nearest visible RGB into fully transparent texels (alpha stays 0) deterministically. */
export const bleedTransparentRgb = (raster: CanonicalTextureRaster): CanonicalTextureRaster => {
  const { width, height } = raster;
  const total = width * height;
  if (!hasMixedAlpha(raster, total)) return raster;
  const rgba = raster.rgba.copy();
  const filled = new Uint8Array(total);
  const queue = new Int32Array(total);
  let tail = 0;
  for (let i = 0; i < total; i += 1) {
    if (rgba[i * 4 + 3] !== 0) {
      filled[i] = 1;
      queue[tail++] = i;
    }
  }
  for (let head = 0; head < tail; head += 1) {
    const from = queue[head]!;
    const x = from % width;
    const y = (from - x) / width;
    for (const [dx, dy] of NEIGHBOURS) {
      const nx = x + dx;
      const ny = y + dy;
      if (nx < 0 || ny < 0 || nx >= width || ny >= height) continue;
      const to = ny * width + nx;
      if (filled[to]) continue;
      filled[to] = 1;
      rgba.copyWithin(to * 4, from * 4, from * 4 + 3);
      queue[tail++] = to;
    }
  }
  return createCanonicalRaster(width, height, rgba);
};

// --- OKLab material ramps and linear-light pixel color resolution ---

const buildRampLut = (stops: FiveToneRamp): RampLut => {
  const rgb = new Uint8Array((LUT_STEPS + 1) * 3);
  for (let i = 0; i <= LUT_STEPS; i += 1) {
    const t4 = (i / LUT_STEPS) * 4;
    const seg = Math.min(3, Math.floor(t4));
    const frac = t4 - seg;
    const hex = frac <= 0 ? stops[seg]! : mixOklabHex(stops[seg]!, stops[seg + 1]!, frac);
    const [r, g, b] = hexToRgb01(hex);
    rgb[i * 3] = Math.round(r * 255);
    rgb[i * 3 + 1] = Math.round(g * 255);
    rgb[i * 3 + 2] = Math.round(b * 255);
  }
  return { stops, rgb };
};

const materialRamp = (material: SpriteMaterial): FiveToneRamp =>
  material.ramp.mode === 'explicit'
    ? material.ramp.colors.length === 5
      ? material.ramp.colors
      : expandRampFive(material.ramp.colors)
    : expandRampFive(generateHueShiftedRamp(material.ramp.base, material.ramp.preset));

export const buildMaterialRamps = (
  materials: readonly SpriteMaterial[],
): ReadonlyMap<string, RampLut> => {
  const map = new Map<string, RampLut>();
  for (const m of materials) map.set(m.id, buildRampLut(materialRamp(m)));
  return map;
};

const sampleRampLut = (lut: RampLut, tone: number): RgbTriple => {
  const clamped = tone < 0 ? 0 : tone > 4 ? 4 : tone;
  const pos = (clamped / 4) * LUT_STEPS;
  const i0 = Math.min(LUT_STEPS - 1, Math.floor(pos));
  const f = pos - i0;
  const o0 = i0 * 3;
  const o1 = (i0 + 1) * 3;
  return [
    lut.rgb[o0]! + (lut.rgb[o1]! - lut.rgb[o0]!) * f,
    lut.rgb[o0 + 1]! + (lut.rgb[o1 + 1]! - lut.rgb[o0 + 1]!) * f,
    lut.rgb[o0 + 2]! + (lut.rgb[o1 + 2]! - lut.rgb[o0 + 2]!) * f,
  ];
};

export const resolvePixelRgb = (
  baseLut: RampLut,
  patLut: RampLut,
  tone: number,
  blend: number | undefined,
  specEnergy: number,
  metallic = 0,
): RgbTriple => {
  const pat = sampleRampLut(patLut, tone);
  const hasBlend = blend !== undefined && blend > 0 && blend < 1;
  if (!hasBlend && specEnergy <= 0) return pat;
  const base = hasBlend ? sampleRampLut(baseLut, tone) : pat;
  const lin = [0, 1, 2].map((i) => {
    const p = toLin(pat[i]!);
    return hasBlend ? toLin(base[i]!) + (p - toLin(base[i]!)) * blend : p;
  });
  if (specEnergy > 0) {
    const peak = Math.max(lin[0]!, lin[1]!, lin[2]!, 1e-4);
    for (let i = 0; i < 3; i += 1) {
      const tint = 1 - metallic + metallic * (lin[i]! / peak);
      lin[i] = lin[i]! + Math.max(0, SPECULAR_LINEAR_CAP - lin[i]!) * specEnergy * tint;
    }
  }
  return [
    linearChannelToSrgb(lin[0]!) * 255,
    linearChannelToSrgb(lin[1]!) * 255,
    linearChannelToSrgb(lin[2]!) * 255,
  ];
};
