import { clamp, clamp01, clampByte, smoothstep01 } from '@ashfox/internal-contracts';
import { hash2d } from '../../math/noise';
import {
  DISABLED_GRAIN,
  LIGHTS,
  MAX_PART_SCALE,
  type LitSpriteShade,
  type MirrorMode,
  type Point,
  type SpriteClip,
  type SpriteDocument,
  type SpriteGrain,
  type SpriteLayer,
  type SpriteMask,
  type SpriteMaterial,
  type SpritePatternSpec,
  type SpriteShade,
  type UnlitSpriteShade,
} from '../../project/sprite/contract';
import { parseSurfaceColor } from '../../textures/color';
import { linearChannelToSrgb, srgbChannelToLinear } from '../../textures/colorSpace';
import { assertTextureDimensions } from '../../textures/limits';
import {
  hexToOklch,
  hexToRgb01,
  mixOklabHex,
  oklchToHex,
  shiftHueToward,
  type OklchColor,
} from '../../textures/oklch';
import { expandRampFive, generateHueShiftedRamp } from '../../textures/paletteRamp';
import { modelSurfaceField, surfaceKernels } from '../../textures/surface/surfaceField';
import {
  canonicalRgbaBackingBuffer,
  sealCanonicalRgba,
  type CanonicalTextureRaster,
} from '../../textures/textureRecipe/raster';
import type { ShapeSpec } from '../../textures/shape/contract';
import {
  evalShapeSdf,
  maskCanvasBounds,
  prepareMaskSdf,
  withClipField,
  type SdfSample,
} from '../../textures/shape/sdf';
import { badgeHalfExtents } from '../../textures/shape/sdfBadge';
import {
  beginClipLayer,
  createTelemetryDraft,
  SDF_EDGE_BAND,
  type SpriteAuthoringTelemetry,
  type SpritePixelEvidence,
  type TelemetryDraft,
} from './contract';

type RgbTriple = readonly [number, number, number];
type Vec3 = readonly [number, number, number];
type FiveToneRamp = readonly [string, string, string, string, string];
type ShadeModel = NonNullable<LitSpriteShade['model']>;
type ModelKind = 'dome' | 'metal' | 'gem' | 'emboss' | 'frame';
type OutlineLayer = Extract<SpriteLayer, { readonly op: 'outline' }>;
type PatternSampleFn = (x: number, y: number, base: string) => PatternSample;

const SILHOUETTE_RGB: RgbTriple = [221, 213, 198];
const LUT_STEPS = 64;
const SPECULAR_LINEAR_CAP = 0.94;
const LIT_BIAS_BIT = 0x1000000;
const GRADIENT_LIGHT_EDGE = 0.28;
const GRADIENT_DARK_EDGE = 0.72;
const PATTERN_LAYER = { octaves: 3, phase: 0, pattern: 'vertical', joint_depth: 0.5 } as const;
const NEIGHBOURS: readonly (readonly [number, number])[] = [
  [1, 0],
  [-1, 0],
  [0, 1],
  [0, -1],
];
const BAYER_4X4 = [
  [0, 8, 2, 10],
  [12, 4, 14, 6],
  [3, 11, 1, 9],
  [15, 7, 13, 5],
];
const MODEL_PROPS: Readonly<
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
const BEVEL_SCALE: Partial<Record<ModelKind, number>> = { emboss: 0.85, frame: 0.82 };
const FORWARD_OFFSETS: readonly (readonly [number, number, number])[] = [
  [-1, 0, 1],
  [0, -1, 1],
  [-1, -1, Math.SQRT2],
  [1, -1, Math.SQRT2],
];
const BACKWARD_OFFSETS: readonly (readonly [number, number, number])[] = [
  [1, 0, 1],
  [0, 1, 1],
  [1, 1, Math.SQRT2],
  [-1, 1, Math.SQRT2],
];
const GRAIN_FIELDS = new WeakMap<SpriteGrain, (u: number, v: number) => number>();

interface RampLut {
  readonly stops: FiveToneRamp;
  readonly rgb: Uint8Array;
}

interface PatternSample {
  readonly active: boolean;
  readonly material: string;
  readonly toneDelta: number;
  readonly blend?: number;
  readonly isMortar?: boolean;
}

interface PreparedPattern {
  readonly spec: SpritePatternSpec;
  readonly w: number;
  readonly h: number;
  readonly wrap: boolean;
  readonly sample?: PatternSampleFn;
}

interface PartShadeSpace {
  readonly at: readonly [number, number];
  readonly scale: number;
}

interface PreparedShadeLight {
  readonly partSpace: PartShadeSpace | undefined;
  readonly lightVec: Vec3;
  readonly halfVec: Vec3;
}

interface MaterialShadeInput {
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

interface OutlineCanvasView {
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

const blendPixelUnder = (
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

const floatRgbaToCanonicalRaster = (buf: Float32Array, w: number, h: number) => {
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

const resolvePixelRgb = (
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

// --- Procedural 2D material patterns ---

const wrapCoord = (v: number, size: number, wrap: boolean): number =>
  wrap && (v < 0 || v >= size) ? ((v % size) + size) % size : v;

const gradientProgress = (
  axis: 'x' | 'y' | 'radial',
  lx: number,
  ly: number,
  bw: number,
  bh: number,
  wrap: boolean,
): number => {
  if (wrap && axis !== 'radial') {
    const phase = axis === 'x' ? (lx + 0.5) / bw : (ly + 0.5) / bh;
    return 1 - Math.abs(2 * phase - 1);
  }
  if (axis === 'x') return lx / Math.max(1, bw - 1);
  if (axis === 'y') return ly / Math.max(1, bh - 1);
  return Math.min(
    1,
    Math.hypot(
      (lx - (bw - 1) / 2) / Math.max(1, bw / 2),
      (ly - (bh - 1) / 2) / Math.max(1, bh / 2),
    ),
  );
};

const ditheredGradientTone = (t: number, bayer: number): number => {
  if (t < GRADIENT_LIGHT_EDGE) return 1;
  if (t > GRADIENT_DARK_EDGE) return -1;
  const u = (t - GRADIENT_LIGHT_EDGE) / (GRADIENT_DARK_EDGE - GRADIENT_LIGHT_EDGE);
  return u < 0.5 ? (1 - 2 * u > bayer ? 1 : 0) : 2 * u - 1 > bayer ? -1 : 0;
};

const evalGradient = (
  p: Extract<SpritePatternSpec, { kind: 'gradient' }>,
  x: number,
  y: number,
  t: number,
  baseMaterial: string,
): PatternSample => {
  const bayer = (BAYER_4X4[y & 3]![x & 3]! + 0.5) / 16;
  if (p.to_material) {
    if (p.dither) {
      const pick = t > bayer;
      return { active: pick, material: pick ? p.to_material : baseMaterial, toneDelta: 0 };
    }
    const blend = clamp01(t);
    return blend <= 0
      ? { active: false, material: baseMaterial, toneDelta: 0 }
      : { active: true, material: p.to_material, toneDelta: 0, blend };
  }
  const toneDelta = p.dither ? ditheredGradientTone(t, bayer) : (0.5 - t) * 1.4;
  return { active: Math.abs(toneDelta) > 1e-4, material: baseMaterial, toneDelta };
};

const stripeField = (p: Extract<SpritePatternSpec, { kind: 'stripe' }>): PatternSampleFn => {
  const field = surfaceKernels.stripes(
    { ...PATTERN_LAYER, scale: 1, phase: (p.offset - p.width / 2) / p.period - 0.5 },
    0,
    p.width / p.period,
  );
  return (x, y, base) => {
    const c = p.axis === 'x' ? x : p.axis === 'y' ? y : p.axis === 'diag_pos' ? x + y : x - y;
    const active = field((c + 0.5) / p.period, 0) > 0.5;
    return {
      active,
      material: active ? (p.to_material ?? base) : base,
      toneDelta: active && !p.to_material ? 0.8 : 0,
    };
  };
};

const blotchField = (
  p: Extract<SpritePatternSpec, { kind: 'blotch' }>,
  w: number,
  h: number,
): PatternSampleFn => {
  const field = surfaceKernels.fbm(
    { ...PATTERN_LAYER, scale: Math.max(1, Math.round(w / p.scale)) },
    p.seed,
    0,
  );
  return (x, y, base) => {
    const value = field((x + 0.5) / w, (y + 0.5) / h);
    const active = value < p.density;
    return {
      active,
      material: active ? (p.to_material ?? base) : base,
      toneDelta: active ? (value - 0.5) * 1.4 : 0,
    };
  };
};

const cellField = (
  p: Extract<SpritePatternSpec, { kind: 'voronoi' | 'crack' }>,
  w: number,
  h: number,
): PatternSampleFn => {
  const scale = p.kind === 'voronoi' ? p.cells : Math.max(2, Math.round(Math.sqrt(p.count)));
  const width = p.kind === 'voronoi' ? p.edge_width : 1;
  const material = p.kind === 'voronoi' ? p.edge_material : p.crack_material;
  const field = surfaceKernels.cracks(
    { ...PATTERN_LAYER, scale, jitter: p.kind === 'voronoi' ? p.jitter : 0.85 },
    p.seed,
    (width * scale) / w,
  );
  return (x, y, base) => {
    const value = field((x + 0.5) / w, (y + 0.5) / h);
    const edge = value < 0.5;
    return {
      active: edge || p.kind === 'voronoi',
      material: edge ? (material ?? base) : base,
      isMortar: edge,
      toneDelta: (value - 0.5) * 3,
    };
  };
};

const jointField = (
  p: Extract<SpritePatternSpec, { kind: 'plank' | 'brick' }>,
  w: number,
  h: number,
): PatternSampleFn => {
  const rows = h / p.height;
  const field =
    p.kind === 'plank'
      ? surfaceKernels.planks({ ...PATTERN_LAYER, scale: rows }, p.seed, p.joint / p.height)
      : surfaceKernels.bricks(
          { ...PATTERN_LAYER, scale: w / p.width, rows, stagger: p.stagger / p.width },
          p.seed,
          p.mortar / p.height,
        );
  return (x, y, base) => {
    const value = field((x + 0.5) / w, (y + 0.5) / h);
    const isMortar = value < 0.34;
    return {
      active: true,
      material: isMortar ? (p.mortar_material ?? base) : base,
      isMortar,
      toneDelta: (value - 0.5) * 3,
    };
  };
};

const prepareField = (p: SpritePatternSpec, w: number, h: number): PatternSampleFn | undefined => {
  if (p.kind === 'stripe') return stripeField(p);
  if (p.kind === 'blotch') return blotchField(p, w, h);
  if (p.kind === 'voronoi' || p.kind === 'crack') return cellField(p, w, h);
  if (p.kind === 'plank' || p.kind === 'brick') return jointField(p, w, h);
  return undefined;
};

const preparePattern = (
  spec: SpritePatternSpec,
  w: number,
  h: number,
  wrap: boolean,
): PreparedPattern => ({ spec, w, h, wrap, sample: prepareField(spec, w, h) });

const evaluatePattern = (
  prepared: PreparedPattern,
  canvasX: number,
  canvasY: number,
  baseMaterial: string,
  lx: number,
  ly: number,
  bw: number,
  bh: number,
): PatternSample => {
  const { spec: pattern, w, h, wrap } = prepared;
  if (pattern.kind === 'solid') return { active: true, material: baseMaterial, toneDelta: 0 };
  const x = wrapCoord(canvasX, w, wrap);
  const y = wrapCoord(canvasY, h, wrap);
  if (pattern.kind === 'gradient') {
    const t = wrap
      ? gradientProgress(pattern.axis, x, y, w, h, true)
      : gradientProgress(pattern.axis, lx, ly, bw, bh, false);
    return evalGradient(pattern, x, y, t, baseMaterial);
  }
  if (pattern.kind !== 'dither') return prepared.sample!(x, y, baseMaterial);
  const hit =
    pattern.mode === 'bayer'
      ? (BAYER_4X4[y & 3]![x & 3]! + 0.5) / 16 < pattern.density
      : hash2d(Math.floor(x / 2), Math.floor(y / 2), pattern.seed) < pattern.density;
  if (!hit) return { active: false, material: baseMaterial, toneDelta: 0 };
  return pattern.to_material
    ? { active: true, material: pattern.to_material, toneDelta: 0 }
    : { active: true, material: baseMaterial, toneDelta: -0.8 };
};

// --- Scale-aware SDF shading and microtexture grain ---

const norm3 = (x: number, y: number, z: number): Vec3 => {
  const len = Math.max(1e-6, Math.hypot(x, y, z));
  return [x / len, y / len, z / len];
};

const domeNormal = (gx: number, gy: number, r: number): Vec3 =>
  norm3(gx * r, gy * r, Math.sqrt(Math.max(0.08, 1 - r * r)));

const regionHalfThickness = (
  sdf: Float32Array,
  w: number,
  h: number,
  [x0, y0, x1, y1]: readonly [number, number, number, number],
): number => {
  let peak = 0;
  let bx = x0;
  let by = y0;
  for (let y = y0; y < y1; y += 1) {
    for (let x = x0; x < x1; x += 1) {
      const d = -sdf[y * w + x]!;
      if (d > peak) [peak, bx, by] = [d, x, y];
    }
  }
  if (peak <= 0) return 1;
  const at = (x: number, y: number) => (x >= 0 && y >= 0 && x < w && y < h ? -sdf[y * w + x]! : 0);
  const best = Math.max(at(bx - 1, by), at(bx + 1, by), at(bx, by - 1), at(bx, by + 1));
  return Math.max(1, (peak + best + 1) * 0.5);
};

const bladeRidge = (
  input: MaterialShadeInput,
  shade: LitSpriteShade,
  partSpace: PartShadeSpace | undefined,
  bevelW: number,
): readonly [Vec3, number] => {
  const { axis } = shade;
  const [ax, ay] = axis ? [axis[1][0] - axis[0][0], axis[1][1] - axis[0][1]] : [1, -1];
  const len = Math.max(1e-5, Math.hypot(ax, ay));
  const [px, py] = [-ay / len, ax / len];
  const x = partSpace ? (input.x + 0.5 - partSpace.at[0]) / partSpace.scale - 0.5 : input.x;
  const y = partSpace ? (input.y + 0.5 - partSpace.at[1]) / partSpace.scale - 0.5 : input.y;
  const perp = input.hasSpine
    ? input.spinePerp
    : (x + 0.5 - axis![0][0]) * px + (y + 0.5 - axis![0][1]) * py;
  const ridgeW = Math.max(0.5, bevelW * 0.3);
  const side = clamp(perp / ridgeW, -1, 1);
  return [
    norm3(px * side * 0.76, py * side * 0.76, 0.65),
    Math.exp(-((perp / ridgeW) ** 2)) * 0.48,
  ];
};

const bevelSlope = (
  depth: number,
  bevelW: number,
  gx: number,
  gy: number,
  axis: LitSpriteShade['axis'],
  cosine: boolean,
): number => {
  const t = clamp01(depth / bevelW);
  let slope = cosine ? Math.cos(t * Math.PI * 0.5) : 1 - t;
  if (axis) {
    const [u, v] = norm3(axis[1][0] - axis[0][0], axis[1][1] - axis[0][1], 0);
    slope *= 1 - 0.4 * Math.abs(u * gx + v * gy);
  }
  return slope;
};

const profileNormal = (
  shade: LitSpriteShade,
  kind: ModelKind,
  depth: number,
  bevelW: number,
  r: number,
  gx: number,
  gy: number,
): Vec3 => {
  if (shade.form === 'facet' || (kind === 'gem' && shade.form !== 'bevel')) {
    if (r <= (kind === 'gem' ? 0.32 : 0.28)) return [0, 0, 1];
    const angle = (Math.round((Math.atan2(gy, gx) * 4) / Math.PI) * Math.PI) / 4;
    return norm3(Math.cos(angle), Math.sin(angle), 0.72);
  }
  if (shade.form === 'bevel' || kind === 'emboss' || kind === 'frame') {
    const axis = shade.form === 'bevel' ? shade.axis : undefined;
    return domeNormal(
      gx,
      gy,
      bevelSlope(depth, bevelW, gx, gy, axis, kind === 'emboss') * (BEVEL_SCALE[kind] ?? 1),
    );
  }
  const slope =
    kind === 'metal' && shade.form === 'flat'
      ? (1 - smoothstep01(clamp01(depth / bevelW))) * 0.82
      : r;
  return domeNormal(gx, gy, slope);
};

const evaluateShape = (
  input: MaterialShadeInput,
  shade: LitSpriteShade,
  kind: ModelKind,
  partSpace: PartShadeSpace | undefined,
): readonly [Vec3, number, number] | null => {
  const scale = partSpace?.scale ?? 1;
  const depth = Math.max(0, -input.sdfDist / scale);
  const bevelW = shade.bevel_width ?? (shade.form === 'bevel' && shade.model === undefined ? 3 : 4);
  if (kind === 'frame' && depth >= bevelW) return null;
  const groove = kind === 'frame' ? -Math.exp(-(((depth / bevelW - 0.82) / 0.14) ** 2)) * 0.5 : 0;
  const halfT = (input.halfThickness ?? Math.max(4, -input.sdfDist)) / scale;
  const r = kind === 'frame' ? 1 - depth / bevelW : clamp01(1 - depth / Math.max(1, halfT));
  const { gradX: gx, gradY: gy } = input;
  if (shade.form === 'cylinder' && shade.axis) {
    const [a, b] = shade.axis;
    const [u, v] = norm3(a[1] - b[1], b[0] - a[0], 0);
    const rad = (u * gx + v * gy) * r;
    return [norm3(u * rad, v * rad, Math.sqrt(Math.max(0.08, 1 - rad * rad))), groove, 0];
  }
  if (kind === 'metal' && (input.hasSpine || shade.axis)) {
    const [n, ridge] = bladeRidge(input, shade, partSpace, bevelW);
    return [n, 0, ridge];
  }
  return [profileNormal(shade, kind, depth, bevelW, r, gx, gy), groove, 0];
};

const isUnlitFlatShade = (shade: SpriteShade): shade is UnlitSpriteShade =>
  shade.form === 'flat' && (shade.model === undefined || shade.model === 'standard');

const shadeNeedsSdfGradient = (shade: SpriteShade): boolean => !isUnlitFlatShade(shade);

const prepareShadeLight = (
  shade: SpriteShade,
  partSpace?: PartShadeSpace,
): PreparedShadeLight | null => {
  if (isUnlitFlatShade(shade)) return null;
  const [ldx, ldy] = LIGHTS[shade.light];
  const lightVec = norm3(ldx * 0.85, ldy * 0.85, 0.72);
  return { lightVec, halfVec: norm3(lightVec[0], lightVec[1], lightVec[2] + 1), partSpace };
};

const evaluateMaterialShade = (input: MaterialShadeInput) => {
  const { shade } = input;
  if (isUnlitFlatShade(shade)) return { tone: 2, specEnergy: 0, metallic: 0 };
  const { lightVec, halfVec, partSpace } = input.preparedLight ?? prepareShadeLight(shade)!;
  const [kind, specPower, specStrength, metallic, fresnelWeight] =
    MODEL_PROPS[shade.model ?? 'standard'];
  const shape = evaluateShape(input, shade, kind, partSpace);
  if (!shape) return { tone: 2, specEnergy: 0, metallic: 0 };
  const [[nx, ny, nz], extraTone, ridgeCatch] = shape;
  const ndotl = nx * lightVec[0] + ny * lightVec[1] + nz * lightVec[2];
  const fresnel = fresnelWeight > 0 ? Math.pow(1 - nz, 1.8) * fresnelWeight : 0;
  const tone =
    shade.contrast === 0
      ? 2
      : clamp(
          2 +
            (ndotl - lightVec[2]) * shade.contrast * 1.4 +
            (extraTone * 0.45 + fresnel * 0.4) * shade.contrast,
          0,
          4,
        );
  if (shade.specular <= 0 || ndotl <= 0) return { tone, specEnergy: 0, metallic };
  const ndoth = Math.max(0, nx * halfVec[0] + ny * halfVec[1] + nz * halfVec[2]);
  const specRaw = Math.max(Math.pow(ndoth, specPower), ridgeCatch * ndotl) + fresnel * ndotl * 0.35;
  return { tone, specEnergy: clamp01(specRaw * specStrength * shade.specular * 0.5), metallic };
};

const resolveGrainField = (grain: SpriteGrain): ((u: number, v: number) => number) => {
  const cached = GRAIN_FIELDS.get(grain);
  if (cached) return cached;
  const field =
    grain.mode === 'directional' && grain.axis === 'diagonal'
      ? (() => {
          const fibers = surfaceKernels.fibers({ ...PATTERN_LAYER, scale: 2 }, grain.seed, 0);
          return (u: number, v: number) => fibers((u + v) * 0.5, (u - v) * 0.5);
        })()
      : modelSurfaceField(
          grain.mode === 'soft'
            ? 'soft'
            : grain.mode === 'directional'
              ? grain.axis === 'horizontal'
                ? 'brushed'
                : 'fur'
              : 'clustered',
          grain.seed,
        );
  GRAIN_FIELDS.set(grain, field);
  return field;
};

const grainDelta = (grain: SpriteGrain, x: number, y: number): number =>
  grain.mode === 'none' || grain.amount === 0
    ? 0
    : (resolveGrainField(grain)((x + 0.5) / 64, (y + 0.5) / 64) - 0.5) * grain.amount * 0.28;

const finalTone = (base: number, delta: number): number => clamp(base + delta, 0, 4);

// --- Eight-neighbor chamfer outer outline and top-left inner rim catchlight ---

interface OutlineColorCache {
  readonly strength: number;
  readonly oklch: Map<number, OklchColor>;
  readonly selOut: Map<number, RgbTriple>;
  readonly rim: Map<number, RgbTriple>;
}

const packRgb24 = (r: number, g: number, b: number): number =>
  (clampByte(r) << 16) | (clampByte(g) << 8) | clampByte(b);

const getCachedOklch = (cache: OutlineColorCache, rgb24: number): OklchColor => {
  let cached = cache.oklch.get(rgb24);
  if (cached === undefined) {
    cached = hexToOklch(`#${rgb24.toString(16).padStart(6, '0')}`);
    cache.oklch.set(rgb24, cached);
  }
  return cached;
};

const outlineTargetHue = (h: number): readonly [number, number] => {
  if (h >= 40 && h < 115) return [46, 0.22];
  if (h >= 115 && h < 185) return [195, 0.2];
  if (h < 40 || h >= 330) return [350, 0.2];
  return [265, 0.18];
};

const getCachedSelOutRgb = (
  cache: OutlineColorCache,
  r: number,
  g: number,
  b: number,
  lit: boolean,
): RgbTriple => {
  const rgb24 = packRgb24(r, g, b);
  const key = lit ? rgb24 | LIT_BIAS_BIT : rgb24;
  let cached = cache.selOut.get(key);
  if (cached === undefined) {
    const c = getCachedOklch(cache, rgb24);
    const drop = lit ? 0.18 + cache.strength * 0.05 : 0.25 + cache.strength * 0.06;
    const [target, pull] = outlineTargetHue(c.h);
    const hue = c.c < 0.02 ? 260 : shiftHueToward(c.h, target, pull);
    const chroma = c.c < 0.02 ? 0.02 : Math.min(0.15, c.c * (lit ? 0.78 : 0.68));
    const rgb = parseSurfaceColor(
      oklchToHex({ l: Math.max(0, Math.min(0.68, c.l) - drop), c: chroma, h: hue }),
    );
    cached = [rgb.r, rgb.g, rgb.b];
    cache.selOut.set(key, cached);
  }
  return cached;
};

const relaxSweepCell = (
  dist: Float32Array,
  nearest: Int32Array,
  w: number,
  h: number,
  x: number,
  y: number,
  offsets: readonly (readonly [number, number, number])[],
): void => {
  const i = y * w + x;
  let best = dist[i]!;
  let bestIdx = nearest[i]!;
  for (const [dx, dy, cost] of offsets) {
    const nx = x + dx;
    const ny = y + dy;
    if (nx < 0 || ny < 0 || nx >= w || ny >= h) continue;
    const ni = ny * w + nx;
    const cand = dist[ni]! + cost;
    if (cand < best) {
      best = cand;
      bestIdx = nearest[ni]!;
    }
  }
  dist[i] = best;
  nearest[i] = bestIdx;
};

const sweepDistancePass = (
  dist: Float32Array,
  nearest: Int32Array,
  w: number,
  h: number,
  forward: boolean,
): void => {
  const offsets = forward ? FORWARD_OFFSETS : BACKWARD_OFFSETS;
  const [yStart, yEnd, yStep] = forward ? [0, h, 1] : [h - 1, -1, -1];
  const [xStart, xEnd, xStep] = forward ? [0, w, 1] : [w - 1, -1, -1];
  for (let y = yStart; y !== yEnd; y += yStep) {
    for (let x = xStart; x !== xEnd; x += xStep) {
      relaxSweepCell(dist, nearest, w, h, x, y, offsets);
    }
  }
};

const computeRimCell = (
  rgba: Float32Array,
  w: number,
  x: number,
  y: number,
  cache: OutlineColorCache,
) => {
  const i = y * w + x;
  const o = i * 4;
  const alpha = rgba[o + 3]! / 255;
  if (alpha < 0.72) return null;
  const upA = rgba[((y - 1) * w + x) * 4 + 3]! / 255;
  const leftA = rgba[(y * w + x - 1) * 4 + 3]! / 255;
  const dnA = rgba[((y + 1) * w + x) * 4 + 3]! / 255;
  const rtA = rgba[(y * w + x + 1) * 4 + 3]! / 255;
  if ((upA >= 0.6 && leftA >= 0.6) || dnA < 0.7 || rtA < 0.7) return null;
  const rgb24 = packRgb24(rgba[o]!, rgba[o + 1]!, rgba[o + 2]!);
  const c = getCachedOklch(cache, rgb24);
  if (c.l >= (upA < 0.4 && leftA < 0.4 ? 0.78 : 0.68)) return null;
  let rgb = cache.rim.get(rgb24);
  if (rgb === undefined) {
    const p = parseSurfaceColor(
      oklchToHex({
        l: Math.min(0.92, c.l + 0.08),
        c: c.c * 0.9,
        h: shiftHueToward(c.h, 80, 0.12),
      }),
    );
    rgb = [p.r, p.g, p.b];
    cache.rim.set(rgb24, rgb);
  }
  return { idx: i, r: rgb[0], g: rgb[1], b: rgb[2], a: 0.72 * alpha };
};

const applySmoothInnerRim = (
  canvas: OutlineCanvasView,
  owner: SpritePixelEvidence | null,
  cache: OutlineColorCache,
): void => {
  const { rgba, width: w, height: h } = canvas;
  const rimBuf: NonNullable<ReturnType<typeof computeRimCell>>[] = [];
  for (let y = 1; y < h - 1; y += 1) {
    for (let x = 1; x < w - 1; x += 1) {
      const cell = computeRimCell(rgba, w, x, y, cache);
      if (cell) rimBuf.push(cell);
    }
  }
  for (const cell of rimBuf) {
    if (canvas.telemetry) {
      canvas.telemetry.hasRimHighlight = true;
      canvas.telemetry.cells[cell.idx] = null;
    }
    blendPixelOver(rgba, cell.idx, cell.r, cell.g, cell.b, cell.a);
    if (canvas.evidence && owner) {
      canvas.evidence[cell.idx] = {
        ...owner,
        baseTone: canvas.evidence[cell.idx]?.baseTone ?? null,
      };
    }
  }
};

const blendOutlineCell = (
  canvas: OutlineCanvasView,
  layer: OutlineLayer,
  owner: SpritePixelEvidence | null,
  cache: OutlineColorCache,
  darkRgb: RgbTriple,
  x: number,
  y: number,
  d: number,
  srcIdx: number,
  thickness: number,
): void => {
  if (d <= 0 || d > thickness + 0.85 || srcIdx < 0) return;
  const { rgba, width: w } = canvas;
  const i = y * w + x;
  const cov = clamp01(thickness + 0.35 - (d - (rgba[i * 4 + 3]! / 255) * 0.45));
  if (cov <= 0.01) return;
  if (canvas.telemetry) {
    canvas.telemetry.outlinePixels += 1;
    canvas.telemetry.cells[i] ??= null;
  }
  const so = srcIdx * 4;
  const sx = srcIdx % w;
  const sy = (srcIdx - sx) / w;
  const [or, og, ob] =
    canvas.stage === 'silhouette'
      ? SILHOUETTE_RGB
      : layer.mode === 'dark'
        ? darkRgb
        : getCachedSelOutRgb(cache, rgba[so]!, rgba[so + 1]!, rgba[so + 2]!, x < sx || y < sy);
  blendPixelUnder(rgba, i, or, og, ob, cov);
  if (canvas.evidence) {
    if (canvas.evidence[i] === null) canvas.evidence[i] = owner;
  } else if (canvas.baseTones && canvas.baseTones[i] === -2) {
    canvas.baseTones[i] = -1;
  }
};

const applySmoothOutline = (
  canvas: OutlineCanvasView,
  layer: OutlineLayer,
  owner: SpritePixelEvidence | null,
): void => {
  const { rgba, width: w, height: h } = canvas;
  const total = w * h;
  const dist = new Float32Array(total).fill(1e4);
  const nearest = new Int32Array(total).fill(-1);
  for (let i = 0; i < total; i += 1) {
    if (rgba[i * 4 + 3]! / 255 >= 0.5) {
      dist[i] = 0;
      nearest[i] = i;
    }
  }
  sweepDistancePass(dist, nearest, w, h, true);
  sweepDistancePass(dist, nearest, w, h, false);
  const thickness =
    (layer.strength === 1 ? 1.15 : layer.strength === 2 ? 1.65 : 2.35) + (w >= 128 ? 0.6 : 0);
  const darkRgb: RgbTriple =
    layer.strength === 1 ? [58, 53, 68] : layer.strength === 2 ? [50, 46, 60] : [44, 41, 54];
  const cache: OutlineColorCache = {
    strength: layer.strength,
    oklch: new Map(),
    selOut: new Map(),
    rim: new Map(),
  };
  for (let y = 0; y < h; y += 1) {
    for (let x = 0; x < w; x += 1) {
      const i = y * w + x;
      blendOutlineCell(
        canvas,
        layer,
        owner,
        cache,
        darkRgb,
        x,
        y,
        dist[i]!,
        nearest[i]!,
        thickness,
      );
    }
  }
  if (layer.inner_rim && canvas.stage === 'final') applySmoothInnerRim(canvas, owner, cache);
};

// --- Stage painting and SDF geometry rasterization ---

type DirtyBounds = readonly [number, number, number, number];
type Stage = 'silhouette' | 'shade' | 'grain' | 'final';

const EMPTY_BOUNDS: DirtyBounds = [0, 0, 0, 0];
const COVERAGE_SLOPE = 4;
const RETAINED_SDF_CUTOFF = 0.5 / COVERAGE_SLOPE;
const GRADIENT_PROBE_OFFSET = 0.5;
const CLIP_FIELD_MARGIN = Math.ceil(GRADIENT_PROBE_OFFSET * MAX_PART_SCALE) + 1;
const FLAT_SHADE: SpriteShade = { form: 'flat' };
const COVERED_BIT = 1;
const SHADE_BIT = 2;
const GRAIN_BIT = 4;

interface RasterizedSdf {
  readonly width: number;
  readonly height: number;
  readonly sdf: Float32Array;
  readonly coverage: Float32Array;
  readonly gradX: Float32Array;
  readonly gradY: Float32Array;
  readonly spineValid: Uint8Array | null;
  readonly spineT: Float32Array | null;
  readonly spinePerp: Float32Array | null;
  readonly bounds: DirtyBounds;
}

interface SdfScratchState {
  readonly sdf: Float32Array;
  readonly coverage: Float32Array;
  readonly gradX: Float32Array;
  readonly gradY: Float32Array;
  spineValid: Uint8Array | null;
  spineT: Float32Array | null;
  spinePerp: Float32Array | null;
  sdfDirty: DirtyBounds;
  coverageDirty: DirtyBounds;
  gradDirty: DirtyBounds;
  spineDirty: DirtyBounds;
}

interface StageCanvas extends OutlineCanvasView {
  readonly shadeOnly: boolean;
  readonly silhouetteRgb: RgbTriple | null;
  readonly ramps: ReadonlyMap<string, RampLut>;
  readonly telemetry: TelemetryDraft | null;
}

interface GeometryState {
  readonly width: number;
  readonly height: number;
  readonly wrap: boolean;
  readonly masks: ReadonlyMap<string, SpriteMask>;
  readonly layerSdfs: Map<string, Float32Array>;
  readonly lastClipConsumer: ReadonlyMap<string, number>;
  readonly fullSdfClipTargets: ReadonlySet<string>;
  readonly scratch: SdfScratchState;
  readonly telemetry: TelemetryDraft;
  readonly defaultLight: Point;
}

interface PaintSdfCtx {
  readonly canvases: readonly StageCanvas[];
  readonly width: number;
  readonly ramps: ReadonlyMap<string, RampLut>;
  readonly region: RasterizedSdf;
  readonly materialId: string;
  readonly shade: SpriteShade;
  readonly preparedLight: PreparedShadeLight | null;
  readonly grain: SpriteGrain;
  readonly pattern: PreparedPattern | undefined;
  readonly owner: SpritePixelEvidence;
  readonly overlayOnly: boolean;
  readonly layerAlpha: number;
  readonly clip: SpriteClip['clip'];
  readonly bx0: number;
  readonly by0: number;
  readonly bw: number;
  readonly bh: number;
  readonly halfThickness: number;
  readonly alphas: Float64Array;
}

// --- Shape bounding boxes ---

const pointRangeBounds = (
  pts: readonly (readonly [number, number])[],
  pad: number,
  w: number,
  h: number,
): DirtyBounds => {
  let [minX, minY, maxX, maxY] = [w, h, 0, 0];
  for (const [x, y] of pts) {
    if (x < minX) minX = x;
    if (x > maxX) maxX = x;
    if (y < minY) minY = y;
    if (y > maxY) maxY = y;
  }
  return [
    Math.max(0, Math.floor(minX - pad)),
    Math.max(0, Math.floor(minY - pad)),
    Math.min(w, Math.ceil(maxX + pad)),
    Math.min(h, Math.ceil(maxY + pad)),
  ];
};

const radialBounds = (
  cx: number,
  cy: number,
  rx: number,
  ry: number,
  w: number,
  h: number,
): DirtyBounds => [
  Math.max(0, Math.floor(cx - rx)),
  Math.max(0, Math.floor(cy - ry)),
  Math.min(w, Math.ceil(cx + rx)),
  Math.min(h, Math.ceil(cy + ry)),
];

const segmentPad = (
  shape: Extract<ShapeSpec, { readonly kind: 'capsule' | 'line' | 'blade' }>,
): number => {
  if (shape.kind === 'capsule') return Math.max(shape.radius, shape.r2 ?? shape.radius) + 3;
  if (shape.kind === 'line') return shape.thickness * 0.5 + 3;
  return (
    Math.max(shape.base_width, shape.tip_width) * 0.5 +
    Math.abs(shape.belly) +
    Math.abs(shape.curve) +
    4
  );
};

const rawShapeBounds = (shape: ShapeSpec, w: number, h: number): DirtyBounds => {
  if (shape.kind === 'rect') {
    const pad = shape.rotation ? Math.max(shape.width, shape.height) * 0.5 + 4 : 3;
    return [
      Math.max(0, Math.floor(shape.x - pad)),
      Math.max(0, Math.floor(shape.y - pad)),
      Math.min(w, Math.ceil(shape.x + shape.width + pad)),
      Math.min(h, Math.ceil(shape.y + shape.height + pad)),
    ];
  }
  if (shape.kind === 'ellipse') {
    const pad = (shape.rotation ? Math.max(shape.rx, shape.ry) : 0) + 3;
    return radialBounds(shape.cx, shape.cy, shape.rx + pad, shape.ry + pad, w, h);
  }
  if (shape.kind === 'badge') {
    const [rx, ry] = badgeHalfExtents(shape, RETAINED_SDF_CUTOFF);
    return radialBounds(shape.cx, shape.cy, rx + 2, ry + 2, w, h);
  }
  if (shape.kind === 'ring' || shape.kind === 'arc') {
    const r = shape.radius + shape.thickness * 0.5 + 3;
    return radialBounds(shape.cx, shape.cy, r, r, w, h);
  }
  if (shape.kind === 'star') {
    const r = shape.outer_r + shape.roundness + 3;
    return radialBounds(shape.cx, shape.cy, r, r, w, h);
  }
  if (shape.kind === 'capsule' || shape.kind === 'line' || shape.kind === 'blade') {
    return pointRangeBounds(
      [
        [shape.x1, shape.y1],
        [shape.x2, shape.y2],
      ],
      segmentPad(shape),
      w,
      h,
    );
  }
  const pad =
    shape.kind === 'polygon'
      ? (shape.radius ?? 0) + 3
      : Math.max(shape.thickness, shape.end_thickness ?? shape.thickness) * 0.5 + 3;
  return pointRangeBounds(shape.points, pad, w, h);
};

const shapeBounds = (
  shape: ShapeSpec,
  w: number,
  h: number,
  mirror: MirrorMode,
  feather = 0,
): DirtyBounds => {
  const [x0, y0, x1, y1] = rawShapeBounds(shape, w, h);
  const fPad = Math.ceil(feather);
  const [bx0, by0, bx1, by1] = [
    Math.max(0, x0 - fPad),
    Math.max(0, y0 - fPad),
    Math.min(w, x1 + fPad),
    Math.min(h, y1 + fPad),
  ];
  if (mirror === 'none') return [bx0, by0, bx1, by1];
  const mx0 = mirror === 'x' || mirror === 'xy' ? Math.min(bx0, w - bx1) : bx0;
  const mx1 = mirror === 'x' || mirror === 'xy' ? Math.max(bx1, w - bx0) : bx1;
  const my0 = mirror === 'y' || mirror === 'xy' ? Math.min(by0, h - by1) : by0;
  const my1 = mirror === 'y' || mirror === 'xy' ? Math.max(by1, h - by0) : by1;
  return [Math.max(0, mx0), Math.max(0, my0), Math.min(w, mx1), Math.min(h, my1)];
};

// --- Analytical SDF rasterization with reusable scratch buffers ---

const clampBounds = (bounds: DirtyBounds, w: number, h: number): DirtyBounds => {
  const x0 = Math.max(0, Math.min(w, Math.floor(bounds[0])));
  const y0 = Math.max(0, Math.min(h, Math.floor(bounds[1])));
  const x1 = Math.max(x0, Math.min(w, Math.ceil(bounds[2])));
  const y1 = Math.max(y0, Math.min(h, Math.ceil(bounds[3])));
  return x1 > x0 && y1 > y0 ? [x0, y0, x1, y1] : EMPTY_BOUNDS;
};

const clearWindow = (
  field: Float32Array | Uint8Array,
  w: number,
  [x0, y0, x1, y1]: DirtyBounds,
  val: number,
): void => {
  if (x1 <= x0 || y1 <= y0) return;
  if (x0 === 0 && x1 === w) {
    field.fill(val, y0 * w, y1 * w);
    return;
  }
  for (let y = y0; y < y1; y += 1) field.fill(val, y * w + x0, y * w + x1);
};

const supersample4x4 = (sample: (px: number, py: number) => SdfSample, x: number, y: number) => {
  let sum = 0;
  for (let iy = 0; iy < 4; iy += 1) {
    const sy = y + (iy + 0.5) * 0.25;
    for (let ix = 0; ix < 4; ix += 1) {
      sum += clamp01(0.5 - sample(x + (ix + 0.5) * 0.25, sy).dist * COVERAGE_SLOPE);
    }
  }
  return sum * 0.0625;
};

const writeSdfWindow = (
  sample: (px: number, py: number) => SdfSample,
  w: number,
  [x0, y0, x1, y1]: DirtyBounds,
  sdf: Float32Array,
): void => {
  if (x0 >= x1) return;
  for (let y = y0; y < y1; y += 1) {
    for (let x = x0; x < x1; x += 1) sdf[y * w + x] = sample(x + 0.5, y + 0.5).dist;
  }
};

const prepareScratch = (
  state: SdfScratchState,
  w: number,
  h: number,
  clamped: DirtyBounds,
  trackSpine: boolean,
  needsGradient: boolean,
  retainSdf: boolean,
): Float32Array => {
  clearWindow(state.coverage, w, state.coverageDirty, 0);
  clearWindow(state.gradX, w, state.gradDirty, 0);
  clearWindow(state.gradY, w, state.gradDirty, 0);
  state.coverageDirty = clamped;
  state.gradDirty = needsGradient ? clamped : EMPTY_BOUNDS;
  const sdf = retainSdf ? new Float32Array(w * h).fill(1e4) : state.sdf;
  if (!retainSdf) {
    clearWindow(state.sdf, w, state.sdfDirty, 1e4);
    state.sdfDirty = clamped;
  }
  if (trackSpine) {
    if (!state.spineValid || !state.spineT || !state.spinePerp) {
      const total = w * h;
      state.spineValid = new Uint8Array(total);
      state.spineT = new Float32Array(total);
      state.spinePerp = new Float32Array(total);
    } else {
      clearWindow(state.spineValid, w, state.spineDirty, 0);
      clearWindow(state.spineT, w, state.spineDirty, 0);
      clearWindow(state.spinePerp, w, state.spineDirty, 0);
    }
    state.spineDirty = clamped;
  }
  return sdf;
};

const writeSdfGradient = (
  sample: (px: number, py: number) => SdfSample,
  cx: number,
  cy: number,
  idx: number,
  state: SdfScratchState,
  gradientScale: number,
): void => {
  const step = GRADIENT_PROBE_OFFSET * gradientScale;
  const dx = sample(cx + step, cy).dist - sample(cx - step, cy).dist;
  const dy = sample(cx, cy + step).dist - sample(cx, cy - step).dist;
  const gLen = Math.hypot(dx, dy);
  if (gLen > 1e-6 * gradientScale) {
    state.gradX[idx] = dx / gLen;
    state.gradY[idx] = dy / gLen;
  }
};

const rasterizeSdfCell = (
  sample: (px: number, py: number) => SdfSample,
  state: SdfScratchState,
  sdf: Float32Array,
  w: number,
  x: number,
  y: number,
  feather: number,
  trackSpine: boolean,
  needsGradient: boolean,
  gradientScale: number,
): boolean => {
  const idx = y * w + x;
  const cx = x + 0.5;
  const cy = y + 0.5;
  const center = sample(cx, cy);
  sdf[idx] = center.dist;
  if (center.dist > SDF_EDGE_BAND) return false;
  const cov = center.dist < -SDF_EDGE_BAND ? 1 : supersample4x4(sample, x, y);
  const feathered =
    feather > 0 && cov > 0 ? cov * smoothstep01(clamp01(-center.dist / feather)) : cov;
  if (feathered <= 1e-3) return false;
  state.coverage[idx] = feathered;
  if (needsGradient) writeSdfGradient(sample, cx, cy, idx, state, gradientScale);
  if (trackSpine && center.spineT !== undefined && center.spinePerp !== undefined) {
    state.spineValid![idx] = 1;
    state.spineT![idx] = center.spineT;
    state.spinePerp![idx] = center.spinePerp;
  }
  return true;
};

const extendRetainedSdf = (
  sample: (px: number, py: number) => SdfSample,
  w: number,
  h: number,
  [x0, y0, x1, y1]: DirtyBounds,
  sdf: Float32Array,
  fullSdfDomain: boolean,
): void => {
  if (!fullSdfDomain && x0 === x1) return;
  const [left, top, right, bottom]: DirtyBounds = fullSdfDomain
    ? [0, 0, w, h]
    : clampBounds(
        [
          x0 - CLIP_FIELD_MARGIN,
          y0 - CLIP_FIELD_MARGIN,
          x1 + CLIP_FIELD_MARGIN,
          y1 + CLIP_FIELD_MARGIN,
        ],
        w,
        h,
      );
  writeSdfWindow(sample, w, [left, top, right, y0], sdf);
  writeSdfWindow(sample, w, [left, y0, x0, y1], sdf);
  writeSdfWindow(sample, w, [x1, y0, right, y1], sdf);
  writeSdfWindow(sample, w, [left, y1, right, bottom], sdf);
};

const recordActiveCoord = (box: number[], x: number, y: number): void => {
  if (x < box[0]!) box[0] = x;
  if (y < box[1]!) box[1] = y;
  if (x + 1 > box[2]!) box[2] = x + 1;
  if (y + 1 > box[3]!) box[3] = y + 1;
};

const rasterizeSdfLayer = (
  geo: GeometryState,
  evalSdf: (px: number, py: number) => SdfSample,
  paintBounds: DirtyBounds,
  clipField: Float32Array | null,
  inset: number,
  feather: number,
  trackSpine: boolean,
  needsGradient: boolean,
  retainSdf: boolean,
  fullSdfDomain = false,
  gradientScale = 1,
): RasterizedSdf => {
  const { width: w, height: h, scratch: state, telemetry } = geo;
  const clamped = clampBounds(paintBounds, w, h);
  const sdf = prepareScratch(state, w, h, clamped, trackSpine, needsGradient, retainSdf);
  const recordClip = beginClipLayer(telemetry, clipField, inset);
  const sample = withClipField(evalSdf, w, h, clipField, inset);
  const [x0, y0, x1, y1] = clamped;
  const box = [w, h, 0, 0];
  for (let y = y0; y < y1; y += 1) {
    for (let x = x0; x < x1; x += 1) {
      if (
        rasterizeSdfCell(
          sample,
          state,
          sdf,
          w,
          x,
          y,
          feather,
          trackSpine,
          needsGradient,
          gradientScale,
        )
      ) {
        const idx = y * w + x;
        recordClip?.(idx, state.coverage[idx]!);
        recordActiveCoord(box, x, y);
      }
    }
  }
  if (retainSdf) extendRetainedSdf(sample, w, h, clamped, sdf, fullSdfDomain);
  const activeBounds: DirtyBounds =
    box[2]! > box[0]! ? [box[0]!, box[1]!, box[2]!, box[3]!] : EMPTY_BOUNDS;
  state.coverageDirty = activeBounds;
  if (needsGradient) state.gradDirty = activeBounds;
  if (trackSpine) state.spineDirty = activeBounds;
  return {
    width: w,
    height: h,
    sdf,
    coverage: state.coverage,
    gradX: state.gradX,
    gradY: state.gradY,
    spineValid: trackSpine ? state.spineValid : null,
    spineT: trackSpine ? state.spineT : null,
    spinePerp: trackSpine ? state.spinePerp : null,
    bounds: activeBounds,
  };
};

const rasterizeFullCanvasSdf = (
  geo: GeometryState,
  clipField: Float32Array | null,
  inset: number,
  retainSdf: boolean,
): RasterizedSdf => {
  const { width: w, height: h, scratch: state } = geo;
  const bounds: DirtyBounds = w > 0 && h > 0 ? [0, 0, w, h] : EMPTY_BOUNDS;
  if (clipField) {
    return rasterizeSdfLayer(
      geo,
      (x, y) => ({ dist: -Math.min(x, w - x, y, h - y) }),
      bounds,
      clipField,
      inset,
      0,
      false,
      false,
      retainSdf,
    );
  }
  const sdf = retainSdf ? new Float32Array(w * h) : state.sdf;
  if (!retainSdf) state.sdfDirty = bounds;
  clearWindow(state.gradX, w, state.gradDirty, 0);
  clearWindow(state.gradY, w, state.gradDirty, 0);
  state.gradDirty = EMPTY_BOUNDS;
  state.coverageDirty = bounds;
  state.coverage.fill(1);
  for (let y = 0; y < h; y += 1) {
    const dy = Math.min(y + 0.5, h - (y + 0.5));
    for (let x = 0; x < w; x += 1) {
      sdf[y * w + x] = -Math.min(Math.min(x + 0.5, w - (x + 0.5)), dy);
    }
  }
  return {
    width: w,
    height: h,
    sdf,
    coverage: state.coverage,
    gradX: state.gradX,
    gradY: state.gradY,
    spineValid: null,
    spineT: null,
    spinePerp: null,
    bounds,
  };
};

// --- Stage canvas compositing, shading, contact shadows and telemetry ---

const hasCanvasOwner = (canvas: StageCanvas, idx: number): boolean => {
  if (canvas.telemetry) return canvas.telemetry.cells[idx] !== undefined;
  if (canvas.evidence) return canvas.evidence[idx] !== null;
  return canvas.baseTones !== null && canvas.baseTones[idx] !== -2;
};

const writeCanvasPixel = (
  canvas: StageCanvas,
  owner: SpritePixelEvidence,
  material: string,
  usedPattern: boolean,
  x: number,
  y: number,
  rgb: RgbTriple,
  cellAlpha: number,
  baseTone: number,
  tone: number,
): void => {
  const { width, height, rgba, telemetry, evidence, baseTones } = canvas;
  if (x < 0 || y < 0 || x >= width || y >= height || cellAlpha <= 0) return;
  const idx = y * width + x;
  const silhouette = canvas.stage === 'silhouette';
  blendPixelOver(rgba, idx, rgb[0], rgb[1], rgb[2], silhouette && cellAlpha >= 0.5 ? 1 : cellAlpha);
  if (!silhouette && cellAlpha < 0.25 && hasCanvasOwner(canvas, idx)) return;
  if (telemetry) telemetry.cells[idx] = { material, usedPattern };
  if (evidence) {
    evidence[idx] = { ...owner, material, baseTone, grainDelta: tone - baseTone, protected: false };
  }
  if (baseTones) baseTones[idx] = baseTone;
};

interface CellSample {
  readonly pat: PatternSample;
  readonly baseLut: RampLut;
  readonly patLut: RampLut;
  readonly baseTone: number;
  readonly specEnergy: number;
  readonly metallic: number;
  readonly rawGrainDelta: number;
  readonly grainTone: number;
  readonly usedPattern: boolean;
}

const readPrevBaseTone = (c: StageCanvas, idx: number): number | null => {
  if (c.evidence) return c.evidence[idx]?.baseTone ?? null;
  return c.baseTones && c.baseTones[idx]! >= 0 ? c.baseTones[idx]! : null;
};

const commitOverlayCell = (
  ctx: PaintSdfCtx,
  sample: CellSample,
  x: number,
  y: number,
  idx: number,
) => {
  const isCrack = ctx.pattern?.spec.kind === 'crack';
  let lastTone = -1;
  let lastRgb: RgbTriple | null = null;
  for (let i = 0; i < ctx.canvases.length; i += 1) {
    const cellAlpha = ctx.alphas[i]!;
    if (cellAlpha <= 0) continue;
    const c = ctx.canvases[i]!;
    const prev = readPrevBaseTone(c, idx);
    if (prev === 0 && !isCrack) continue;
    const base = Math.max(0, Math.min(4, (prev ?? 2) + sample.pat.toneDelta));
    const tone = c.shadeOnly ? base : finalTone(base, sample.rawGrainDelta);
    let rgb: RgbTriple;
    if (c.silhouetteRgb) rgb = c.silhouetteRgb;
    else if (lastRgb !== null && tone === lastTone) rgb = lastRgb;
    else {
      rgb = resolvePixelRgb(sample.baseLut, sample.patLut, tone, sample.pat.blend, 0);
      lastTone = tone;
      lastRgb = rgb;
    }
    writeCanvasPixel(
      c,
      ctx.owner,
      sample.pat.material,
      sample.usedPattern,
      x,
      y,
      rgb,
      cellAlpha,
      base,
      tone,
    );
  }
};

const commitShadedCell = (ctx: PaintSdfCtx, sample: CellSample, x: number, y: number) => {
  let shadeRgb: RgbTriple | null = null;
  let grainRgb: RgbTriple | null = null;
  const shareRgb = sample.grainTone === sample.baseTone && sample.specEnergy === 0;
  for (let i = 0; i < ctx.canvases.length; i += 1) {
    const cellAlpha = ctx.alphas[i]!;
    if (cellAlpha <= 0) continue;
    const c = ctx.canvases[i]!;
    let rgb: RgbTriple;
    if (c.silhouetteRgb) rgb = c.silhouetteRgb;
    else if (c.shadeOnly || shareRgb) {
      shadeRgb ??= resolvePixelRgb(
        sample.baseLut,
        sample.patLut,
        sample.baseTone,
        sample.pat.blend,
        0,
      );
      rgb = shadeRgb;
    } else {
      grainRgb ??= resolvePixelRgb(
        sample.baseLut,
        sample.patLut,
        sample.grainTone,
        sample.pat.blend,
        sample.specEnergy,
        sample.metallic,
      );
      rgb = grainRgb;
    }
    writeCanvasPixel(
      c,
      ctx.owner,
      sample.pat.material,
      sample.usedPattern,
      x,
      y,
      rgb,
      cellAlpha,
      sample.baseTone,
      c.shadeOnly ? sample.baseTone : sample.grainTone,
    );
  }
};

const collectCoveredCanvases = (ctx: PaintSdfCtx, idx: number, cov: number): number => {
  let flags = 0;
  const baseAlpha = cov * ctx.layerAlpha;
  for (let i = 0; i < ctx.canvases.length; i += 1) {
    const c = ctx.canvases[i]!;
    const a = baseAlpha * (ctx.clip === 'occupied' ? c.rgba[idx * 4 + 3]! / 255 : 1);
    ctx.alphas[i] = a <= 1e-3 ? 0 : a;
    if (a <= 1e-3) continue;
    flags |= COVERED_BIT;
    if (c.silhouetteRgb === null || c.evidence !== null || c.baseTones !== null) flags |= SHADE_BIT;
    if (c.silhouetteRgb === null && !c.shadeOnly) flags |= GRAIN_BIT;
  }
  return flags;
};

const evaluateCellSample = (
  ctx: PaintSdfCtx,
  x: number,
  y: number,
  idx: number,
  flags: number,
): CellSample | null => {
  const { region } = ctx;
  const pat = ctx.pattern
    ? evaluatePattern(ctx.pattern, x, y, ctx.materialId, x - ctx.bx0, y - ctx.by0, ctx.bw, ctx.bh)
    : { active: true, material: ctx.materialId, toneDelta: 0 };
  if (ctx.overlayOnly && !pat.active) return null;
  const baseLut = ctx.ramps.get(ctx.materialId)!;
  const patLut = ctx.ramps.get(pat.material) ?? baseLut;
  const shaded =
    !ctx.overlayOnly && (flags & SHADE_BIT) !== 0
      ? evaluateMaterialShade({
          shade: ctx.shade,
          x,
          y,
          sdfDist: region.sdf[idx]!,
          gradX: region.gradX[idx]!,
          gradY: region.gradY[idx]!,
          halfThickness: ctx.halfThickness,
          spinePerp: region.spinePerp ? region.spinePerp[idx]! : 0,
          hasSpine: region.spineValid?.[idx] === 1,
          preparedLight: ctx.preparedLight,
        })
      : { tone: 2, specEnergy: 0, metallic: 0 };
  const baseTone = ctx.overlayOnly ? 2 : Math.max(0, Math.min(4, shaded.tone + pat.toneDelta));
  const needsGrain =
    (flags & GRAIN_BIT) !== 0 &&
    !pat.isMortar &&
    ctx.grain.mode !== 'none' &&
    ctx.grain.amount !== 0;
  const rawGrainDelta = needsGrain ? grainDelta(ctx.grain, x, y) : 0;
  return {
    pat,
    baseLut,
    patLut,
    baseTone,
    specEnergy: shaded.specEnergy,
    metallic: shaded.metallic,
    rawGrainDelta,
    grainTone: ctx.overlayOnly ? baseTone : finalTone(baseTone, rawGrainDelta),
    usedPattern: pat.active && ctx.pattern !== undefined && ctx.pattern.spec.kind !== 'solid',
  };
};

const paintSdfCell = (ctx: PaintSdfCtx, x: number, y: number): void => {
  const idx = y * ctx.width + x;
  const cov = ctx.region.coverage[idx]!;
  if (cov <= 1e-3) return;
  const flags = collectCoveredCanvases(ctx, idx, cov);
  if ((flags & COVERED_BIT) === 0) return;
  const sample = evaluateCellSample(ctx, x, y, idx, flags);
  if (!sample) return;
  if (ctx.overlayOnly) commitOverlayCell(ctx, sample, x, y, idx);
  else commitShadedCell(ctx, sample, x, y);
};

const paintSdfRegion = (
  canvases: readonly StageCanvas[],
  region: RasterizedSdf,
  materialId: string,
  shade: SpriteShade,
  grain: SpriteGrain,
  pattern: PreparedPattern | undefined,
  owner: SpritePixelEvidence,
  overlayOnly = false,
  layerAlpha = 1,
  clip?: SpriteClip['clip'],
  partSpace?: PartShadeSpace,
): void => {
  const first = canvases[0]!;
  const [bx0, by0, bx1, by1] = region.bounds;
  const preparedLight = overlayOnly ? null : prepareShadeLight(shade, partSpace);
  const ctx: PaintSdfCtx = {
    canvases,
    width: first.width,
    ramps: first.ramps,
    region,
    materialId,
    shade,
    preparedLight,
    grain,
    pattern,
    owner,
    overlayOnly,
    layerAlpha,
    clip,
    bx0,
    by0,
    bw: Math.max(1, bx1 - bx0),
    bh: Math.max(1, by1 - by0),
    halfThickness: preparedLight
      ? regionHalfThickness(region.sdf, region.width, region.height, region.bounds)
      : 4,
    alphas: new Float64Array(canvases.length),
  };
  for (let y = by0; y < by1; y += 1) {
    for (let x = bx0; x < bx1; x += 1) paintSdfCell(ctx, x, y);
  }
};

const overlapsPaint = (region: RasterizedSdf, receiver: Float32Array): boolean => {
  const {
    width,
    sdf,
    bounds: [left, top, right, bottom],
  } = region;
  for (let y = top; y < bottom; y += 1) {
    for (let i = y * width + left; i < y * width + right; i += 1) {
      if (sdf[i]! < 0 && receiver[4 * i + 3]! > 0) return true;
    }
  }
  return false;
};

const darkenLinear = (canvases: readonly StageCanvas[], o: number, vis: number): void => {
  for (const { rgba } of canvases) {
    for (let c = 0; c < 3; c += 1) {
      rgba[o + c] =
        linearChannelToSrgb(srgbChannelToLinear(clamp01(rgba[o + c]! / 255)) * vis) * 255;
    }
  }
};

const shadeContact = (
  canvases: readonly StageCanvas[],
  region: RasterizedSdf,
  alpha: number,
  [lx, ly]: Point,
): void => {
  const {
    width,
    height,
    sdf,
    bounds: [left, top, right, bottom],
  } = region;
  const receiver = canvases[0]!.rgba;
  if (!overlapsPaint(region, receiver)) return;
  const stepLen = Math.hypot(lx, ly);
  const shaded = canvases.filter((c) => c.stage !== 'silhouette');
  for (let y = Math.max(0, top - 3); y < Math.min(height, bottom + 3); y += 1) {
    for (let x = Math.max(0, left - 3); x < Math.min(width, right + 3); x += 1) {
      const i = y * width + x;
      const d = sdf[i]!;
      const recA = receiver[i * 4 + 3]! / 255;
      const [ux, uy] = [x + lx, y + ly];
      if (d < 0 || d >= 3 || recA <= 0 || ux < 0 || uy < 0 || ux >= width || uy >= height) continue;
      const align = clamp01((d - sdf[uy * width + ux]!) / stepLen);
      if (align > 1e-3) {
        darkenLinear(shaded, i * 4, 1 - 0.36 * alpha * recA * align * Math.pow(1 - d / 3, 1.5));
      }
    }
  }
};

const eraseCanvasCell = (c: StageCanvas, i: number, cov: number): void => {
  if (cov <= 1e-3) return;
  const o = i * 4;
  if (cov >= 1) {
    c.rgba[o] = c.rgba[o + 1] = c.rgba[o + 2] = c.rgba[o + 3] = 0;
    if (c.telemetry) c.telemetry.cells[i] = undefined;
    if (c.evidence) c.evidence[i] = null;
    else if (c.baseTones) c.baseTones[i] = -2;
  } else {
    c.rgba[o + 3] *= 1 - cov;
  }
};

const applyEraseLayer = (
  geo: GeometryState,
  canvases: readonly StageCanvas[],
  layer: Extract<SpriteLayer, { readonly op: 'erase' }>,
  clipField: Float32Array | null,
): void => {
  const bounds = shapeBounds(layer.shape, geo.width, geo.height, layer.mirror);
  const region = rasterizeSdfLayer(
    geo,
    (px, py) => evalShapeSdf(layer.shape, px, py, geo.width, geo.height, layer.mirror),
    bounds,
    clipField,
    layer.inset ?? 0,
    0,
    false,
    false,
    false,
  );
  const [x0, y0, x1, y1] = region.bounds;
  for (const c of canvases) {
    for (let y = y0; y < y1; y += 1) {
      for (let x = x0; x < x1; x += 1) {
        eraseCanvasCell(c, y * c.width + x, region.coverage[y * c.width + x]!);
      }
    }
  }
};

const rasterizeShapeOrPart = (
  geo: GeometryState,
  layer: Extract<SpriteLayer, { readonly op: 'shape' | 'part' }>,
  clipField: Float32Array | null,
  retainSdf: boolean,
): RasterizedSdf => {
  const needsGrad = shadeNeedsSdfGradient(layer.shade);
  const fullSdfDomain = retainSdf && geo.fullSdfClipTargets.has(layer.id);
  const feather = layer.feather ?? 0;
  if (layer.op === 'shape') {
    return rasterizeSdfLayer(
      geo,
      (px, py) => evalShapeSdf(layer.shape, px, py, geo.width, geo.height, layer.mirror),
      shapeBounds(layer.shape, geo.width, geo.height, layer.mirror, feather),
      clipField,
      layer.inset ?? 0,
      feather,
      layer.shape.kind === 'blade',
      needsGrad,
      retainSdf,
      fullSdfDomain,
    );
  }
  const mask = geo.masks.get(layer.mask)!;
  const scale = layer.scale ?? 1;
  const [left, top, right, bottom] = maskCanvasBounds(mask, layer.at[0], layer.at[1], scale);
  const pad = SDF_EDGE_BAND + feather;
  return rasterizeSdfLayer(
    geo,
    prepareMaskSdf(mask, layer.at[0], layer.at[1], scale, layer.mirror),
    [left - pad, top - pad, right + pad, bottom + pad],
    clipField,
    layer.inset ?? 0,
    feather,
    mask.shapes.some(({ mode, shape }) => mode === 'add' && shape.kind === 'blade'),
    needsGrad,
    retainSdf,
    fullSdfDomain,
    scale,
  );
};

const applyFillOrPatternLayer = (
  geo: GeometryState,
  canvases: readonly StageCanvas[],
  layer: Extract<SpriteLayer, { readonly op: 'fill' | 'pattern' }>,
  clipField: Float32Array | null,
  retainSdf: boolean,
  owner: SpritePixelEvidence,
  pattern: PreparedPattern | undefined,
): void => {
  const isPattern = layer.op === 'pattern';
  const region = rasterizeFullCanvasSdf(
    geo,
    clipField,
    isPattern ? (layer.inset ?? 0) : 0,
    !isPattern && retainSdf,
  );
  if (!isPattern && retainSdf) geo.layerSdfs.set(layer.id, region.sdf);
  paintSdfRegion(
    canvases,
    region,
    layer.material,
    FLAT_SHADE,
    isPattern ? DISABLED_GRAIN : layer.grain,
    pattern,
    owner,
    isPattern,
    layer.alpha ?? 1,
    isPattern ? layer.clip : undefined,
  );
};

const applyShapeOrPartLayer = (
  geo: GeometryState,
  canvases: readonly StageCanvas[],
  layer: Extract<SpriteLayer, { readonly op: 'shape' | 'part' }>,
  idx: number,
  clipField: Float32Array | null,
  retainSdf: boolean,
  owner: SpritePixelEvidence,
  pattern: PreparedPattern | undefined,
): void => {
  const region = rasterizeShapeOrPart(geo, layer, clipField, retainSdf);
  if (idx > 0) {
    shadeContact(
      canvases,
      region,
      layer.alpha ?? 1,
      'light' in layer.shade ? LIGHTS[layer.shade.light] : geo.defaultLight,
    );
  }
  if (retainSdf) geo.layerSdfs.set(layer.id, region.sdf);
  paintSdfRegion(
    canvases,
    region,
    layer.material,
    layer.shade,
    layer.grain,
    pattern,
    owner,
    false,
    layer.alpha ?? 1,
    layer.clip,
    layer.op === 'part' ? { at: layer.at, scale: layer.scale ?? 1 } : undefined,
  );
};

const applyPaintLayer = (
  geo: GeometryState,
  canvases: readonly StageCanvas[],
  layer: Exclude<SpriteLayer, { readonly op: 'outline' | 'erase' }>,
  idx: number,
  clipField: Float32Array | null,
  owner: SpritePixelEvidence,
): void => {
  const pattern = layer.pattern
    ? preparePattern(layer.pattern, geo.width, geo.height, geo.wrap)
    : undefined;
  const retainSdf = (geo.lastClipConsumer.get(layer.id) ?? -1) > idx;
  if (layer.op === 'fill' || layer.op === 'pattern') {
    applyFillOrPatternLayer(geo, canvases, layer, clipField, retainSdf, owner, pattern);
  } else {
    applyShapeOrPartLayer(geo, canvases, layer, idx, clipField, retainSdf, owner, pattern);
  }
};

const applyLayer = (
  geo: GeometryState,
  canvases: readonly StageCanvas[],
  layer: SpriteLayer,
  idx: number,
): void => {
  const owner: SpritePixelEvidence = {
    layer: layer.id,
    op: layer.op,
    pointer: `/item/layers/${idx}`,
    material: null,
    baseTone: null,
    grainDelta: 0,
    protected: false,
    patch: null,
  };
  if (layer.op === 'outline') {
    for (const canvas of canvases)
      applySmoothOutline(canvas, layer, canvas.evidence ? owner : null);
    return;
  }
  const clipTo = layer.op === 'fill' ? undefined : layer.clip_to;
  const clipField = clipTo ? (geo.layerSdfs.get(clipTo) ?? null) : null;
  if (layer.op === 'erase') applyEraseLayer(geo, canvases, layer, clipField);
  else applyPaintLayer(geo, canvases, layer, idx, clipField, owner);
  if (clipTo && geo.lastClipConsumer.get(clipTo) === idx) geo.layerSdfs.delete(clipTo);
};

const buildClipPlan = (layers: readonly SpriteLayer[]) => {
  const lastClipConsumer = new Map<string, number>();
  const domainExpand = new Map<string, number>();
  for (let i = layers.length - 1; i >= 0; i -= 1) {
    const layer = layers[i]!;
    if (layer.op === 'fill' || layer.op === 'outline' || !layer.clip_to) continue;
    if (!lastClipConsumer.has(layer.clip_to)) lastClipConsumer.set(layer.clip_to, i);
    const needed = (domainExpand.get(layer.id) ?? 0) - (layer.inset ?? 0);
    if (needed > (domainExpand.get(layer.clip_to) ?? 0)) domainExpand.set(layer.clip_to, needed);
  }
  return { lastClipConsumer, fullSdfClipTargets: new Set(domainExpand.keys()) };
};

const finishTelemetry = (
  telemetry: TelemetryDraft,
  doc: SpriteDocument,
  rgba: Uint8Array,
  evidence: (SpritePixelEvidence | null)[],
): SpriteAuthoringTelemetry => {
  const [width, height] = doc.item.canvas;
  const materials = new Set<string>();
  let opaquePixels = 0;
  let authoredPatternPixels = 0;
  for (let i = 0; i < width * height; i += 1) {
    if (!isVisibleSpriteAlphaByte(rgba[i * 4 + 3]!)) {
      evidence[i] = null;
      continue;
    }
    opaquePixels += 1;
    const cell = telemetry.cells[i];
    if (cell) materials.add(cell.material);
    if (cell?.usedPattern) authoredPatternPixels += 1;
    const entry = evidence[i];
    if (entry && !Object.isFrozen(entry)) Object.freeze(entry);
  }
  return Object.freeze({
    width,
    height,
    profile: doc.item.profile,
    opaquePixels,
    layerCount: doc.item.layers.length,
    authoredPatternPixels,
    outlinePixels: telemetry.outlinePixels,
    materialCount: materials.size,
    hasRimHighlight: telemetry.hasRimHighlight,
    clipLayerCount: telemetry.clipLayerCount,
    clipOverflowCount: telemetry.clipOverflowCount,
  });
};

export const paintSpriteStages = (doc: SpriteDocument, ramps: ReadonlyMap<string, RampLut>) => {
  const [width, height] = doc.item.canvas;
  const total = width * height;
  const trackBaseTones = doc.item.layers.some((layer) => layer.op === 'pattern');
  const { lastClipConsumer, fullSdfClipTargets } = buildClipPlan(doc.item.layers);
  const telemetry = createTelemetryDraft();
  const makeCanvas = (stage: Stage, full: boolean): StageCanvas => ({
    width,
    height,
    stage,
    shadeOnly: stage === 'shade',
    silhouetteRgb: stage === 'silhouette' ? SILHOUETTE_RGB : null,
    ramps,
    rgba: new Float32Array(total * 4),
    evidence: full ? Array(total).fill(null) : null,
    baseTones: !full && trackBaseTones ? new Float64Array(total).fill(-2) : null,
    telemetry: full ? telemetry : null,
  });
  const finalCanvas = makeCanvas('final', true);
  const silhouetteCanvas = makeCanvas('silhouette', false);
  const shadeCanvas = makeCanvas('shade', false);
  const grainCanvas = makeCanvas('grain', false);
  const canvases: readonly StageCanvas[] = [
    finalCanvas,
    silhouetteCanvas,
    shadeCanvas,
    grainCanvas,
  ];
  const firstLit = doc.item.layers.find(
    (l): l is Extract<SpriteLayer, { readonly op: 'shape' | 'part' }> =>
      (l.op === 'shape' || l.op === 'part') && 'light' in l.shade,
  );
  const geo: GeometryState = {
    width,
    height,
    wrap: doc.item.profile === 'tile',
    masks: new Map(doc.masks.map((m) => [m.id, m])),
    layerSdfs: new Map(),
    lastClipConsumer,
    fullSdfClipTargets,
    scratch: {
      sdf: new Float32Array(total).fill(1e4),
      coverage: new Float32Array(total),
      gradX: new Float32Array(total),
      gradY: new Float32Array(total),
      spineValid: null,
      spineT: null,
      spinePerp: null,
      sdfDirty: EMPTY_BOUNDS,
      coverageDirty: EMPTY_BOUNDS,
      gradDirty: EMPTY_BOUNDS,
      spineDirty: EMPTY_BOUNDS,
    },
    telemetry,
    defaultLight:
      firstLit && 'light' in firstLit.shade ? LIGHTS[firstLit.shade.light] : LIGHTS.top_left,
  };
  doc.item.layers.forEach((layer, idx) => applyLayer(geo, canvases, layer, idx));
  const raster = floatRgbaToCanonicalRaster(finalCanvas.rgba, width, height);
  const rgba = canonicalRgbaBackingBuffer(raster.rgba) ?? raster.rgba.copy();
  const finalTelemetry = finishTelemetry(telemetry, doc, rgba, finalCanvas.evidence!);
  return {
    final: {
      raster,
      evidence: Object.freeze(finalCanvas.evidence!),
      telemetry: finalTelemetry,
    },
    stages: Object.freeze({
      silhouette: floatRgbaToCanonicalRaster(silhouetteCanvas.rgba, width, height),
      shade: floatRgbaToCanonicalRaster(shadeCanvas.rgba, width, height),
      grain: floatRgbaToCanonicalRaster(grainCanvas.rgba, width, height),
    }),
  };
};
