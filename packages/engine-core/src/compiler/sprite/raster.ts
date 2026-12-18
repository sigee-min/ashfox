import { clamp, clamp01, clampByte, smoothstep01 } from '@ashfox/internal-contracts';
import { hash2d } from '../../math/noise';
import { normalize3 } from '../../math/vec3';
import type { Vec3 } from '../../model/identity';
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
import { linearChannelToSrgb } from '../../textures/colorSpace';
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
import type { ShapeSpec } from '../../textures/shape/contract';
import {
  evalShapeSdf,
  maskCanvasBounds,
  prepareMaskSdf,
  withClipField,
  type SdfSample,
} from '../../textures/shape/sdf';
import { badgeHalfExtents } from '../../textures/shape/sdfBadge';
import { modelSurfaceField, surfaceKernels } from '../../textures/surface/surfaceField';
import {
  canonicalRgbaBackingBuffer,
  sealCanonicalRgba,
  type CanonicalTextureRaster,
} from '../../textures/textureRecipe/raster';
import {
  clampBounds,
  clearRect,
  EMPTY_BOUNDS,
  forEachBounds,
  inBounds,
  mixLinearByte,
  ORTHO_OFFSETS,
  toLinearByte,
  wrapIndex,
  writeRgba,
  type Bounds,
} from '../rasterKernel';
import {
  beginClipLayer,
  createTelemetryDraft,
  SDF_EDGE_BAND,
  type SpriteAuthoringTelemetry,
  type SpritePixelEvidence,
  type TelemetryDraft,
} from './contract';

type RgbTriple = readonly [number, number, number];
type FiveToneRamp = readonly [string, string, string, string, string];
type ShadeModel = NonNullable<LitSpriteShade['model']>;
type ModelKind = 'dome' | 'metal' | 'gem' | 'emboss' | 'frame';
type OutlineLayer = Extract<SpriteLayer, { readonly op: 'outline' }>;
type PatternSampleFn = (x: number, y: number, base: string) => PatternSample;
type Stage = 'silhouette' | 'shade' | 'grain' | 'final';

const SILHOUETTE_RGB: RgbTriple = [221, 213, 198];
const LUT_STEPS = 64;
const SPECULAR_LINEAR_CAP = 0.94;
const LIT_BIAS_BIT = 0x1000000;
const GRADIENT_LIGHT_EDGE = 0.28;
const GRADIENT_DARK_EDGE = 0.72;
const PATTERN_LAYER = { octaves: 3, phase: 0, pattern: 'vertical', joint_depth: 0.5 } as const;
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
const SWEEP_OFFSETS: readonly [
  readonly (readonly [number, number, number])[],
  readonly (readonly [number, number, number])[],
] = [
  [
    [-1, 0, 1],
    [0, -1, 1],
    [-1, -1, Math.SQRT2],
    [1, -1, Math.SQRT2],
  ],
  [
    [1, 0, 1],
    [0, 1, 1],
    [1, 1, Math.SQRT2],
    [-1, 1, Math.SQRT2],
  ],
];
const GRAIN_FIELDS = new WeakMap<SpriteGrain, (u: number, v: number) => number>();
const COVERAGE_SLOPE = 4;
const RETAINED_SDF_CUTOFF = 0.5 / COVERAGE_SLOPE;
const GRADIENT_PROBE_OFFSET = 0.5;
const CLIP_FIELD_MARGIN = Math.ceil(GRADIENT_PROBE_OFFSET * MAX_PART_SCALE) + 1;
const FLAT_SHADE: SpriteShade = { form: 'flat' };
const COVERED_BIT = 1;
const SHADE_BIT = 2;
const GRAIN_BIT = 4;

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

interface StageCanvas {
  readonly width: number;
  readonly height: number;
  readonly stage: Stage;
  readonly shadeOnly: boolean;
  readonly silhouetteRgb: RgbTriple | null;
  readonly ramps: ReadonlyMap<string, RampLut>;
  readonly rgba: Float32Array;
  readonly evidence: (SpritePixelEvidence | null)[] | null;
  readonly baseTones: Float64Array | null;
  readonly telemetry: TelemetryDraft | null;
}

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
  readonly bounds: Bounds;
}

interface SdfScratchState {
  readonly sdf: Float32Array;
  readonly coverage: Float32Array;
  readonly gradX: Float32Array;
  readonly gradY: Float32Array;
  spineValid: Uint8Array | null;
  spineT: Float32Array | null;
  spinePerp: Float32Array | null;
  sdfDirty: Bounds;
  coverageDirty: Bounds;
  gradDirty: Bounds;
  spineDirty: Bounds;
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

interface RasterSdfOpts {
  readonly clipField: Float32Array | null;
  readonly inset?: number;
  readonly feather?: number;
  readonly trackSpine?: boolean;
  readonly needsGradient?: boolean;
  readonly retainSdf?: boolean;
  readonly fullSdfDomain?: boolean;
  readonly gradientScale?: number;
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

// --- Canonical raster and Porter-Duff linear-RGB alpha blending ---

export const createCanonicalRaster = (
  width: number,
  height: number,
  rgba: Uint8Array,
): CanonicalTextureRaster => Object.freeze({ width, height, rgba: sealCanonicalRgba(rgba) });

export const isVisibleSpriteAlphaByte = (alpha: number): boolean => alpha > 0;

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
  writeRgba(
    buf,
    o,
    mixLinearByte(sr, sw, buf[o]!, dw, invA),
    mixLinearByte(sg, sw, buf[o + 1]!, dw, invA),
    mixLinearByte(sb, sw, buf[o + 2]!, dw, invA),
    outA * 255,
  );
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
  if (sa01 >= 0.999 || da <= 1e-6) writeRgba(buf, o, sr, sg, sb, Math.min(1, sa01) * 255);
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
  if (fa <= 1e-6) writeRgba(buf, o, br, bg, bb, Math.min(1, ba01) * 255);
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
  const alphaAt = backing
    ? (i: number) => backing[i * 4 + 3]!
    : (i: number) => raster.rgba.at(i * 4 + 3)!;
  const first = alphaAt(0) !== 0;
  for (let i = 1; i < total; i += 1) if ((alphaAt(i) !== 0) !== first) return true;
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
    for (const [dx, dy] of ORTHO_OFFSETS) {
      const [nx, ny] = [x + dx, y + dy];
      if (!inBounds(nx, ny, width, height)) continue;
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
    const [r, g, b] = hexToRgb01(
      frac <= 0 ? stops[seg]! : mixOklabHex(stops[seg]!, stops[seg + 1]!, frac),
    );
    rgb[i * 3] = Math.round(r * 255);
    rgb[i * 3 + 1] = Math.round(g * 255);
    rgb[i * 3 + 2] = Math.round(b * 255);
  }
  return { stops, rgb };
};

export const buildMaterialRamps = (
  materials: readonly SpriteMaterial[],
): ReadonlyMap<string, RampLut> =>
  new Map(
    materials.map((m) => [
      m.id,
      buildRampLut(
        m.ramp.mode === 'explicit'
          ? m.ramp.colors.length === 5
            ? m.ramp.colors
            : expandRampFive(m.ramp.colors)
          : expandRampFive(generateHueShiftedRamp(m.ramp.base, m.ramp.preset)),
      ),
    ]),
  );

const sampleRampLut = (lut: RampLut, tone: number): RgbTriple => {
  const pos = (clamp(tone, 0, 4) / 4) * LUT_STEPS;
  const i0 = Math.min(LUT_STEPS - 1, Math.floor(pos));
  const f = pos - i0;
  const o0 = i0 * 3;
  const o1 = o0 + 3;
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
    const p = toLinearByte(pat[i]!);
    return hasBlend ? toLinearByte(base[i]!) + (p - toLinearByte(base[i]!)) * blend : p;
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
  const mat = p.kind === 'voronoi' ? p.edge_material : p.crack_material;
  const field = surfaceKernels.cracks(
    { ...PATTERN_LAYER, scale, jitter: p.kind === 'voronoi' ? p.jitter : 0.85 },
    p.seed,
    ((p.kind === 'voronoi' ? p.edge_width : 1) * scale) / w,
  );
  return (x, y, base) => {
    const value = field((x + 0.5) / w, (y + 0.5) / h);
    const edge = value < 0.5;
    return {
      active: edge || p.kind === 'voronoi',
      material: edge ? (mat ?? base) : base,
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
  const x = wrap ? wrapIndex(canvasX, w) : canvasX;
  const y = wrap ? wrapIndex(canvasY, h) : canvasY;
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

const norm3 = (x: number, y: number, z: number): Vec3 => normalize3([x, y, z], 1e-6, [0, 0, 1]);

const domeNormal = (gx: number, gy: number, r: number): Vec3 =>
  norm3(gx * r, gy * r, Math.sqrt(Math.max(0.08, 1 - r * r)));

const regionHalfThickness = (sdf: Float32Array, w: number, h: number, bounds: Bounds): number => {
  let [peak, bx, by] = [0, bounds[0], bounds[1]];
  forEachBounds(bounds, w, (x, y, idx) => {
    const d = -sdf[idx]!;
    if (d > peak) [peak, bx, by] = [d, x, y];
  });
  if (peak <= 0) return 1;
  const at = (x: number, y: number) => (inBounds(x, y, w, h) ? -sdf[y * w + x]! : 0);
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
  return domeNormal(
    gx,
    gy,
    kind === 'metal' && shade.form === 'flat'
      ? (1 - smoothstep01(clamp01(depth / bevelW))) * 0.82
      : r,
  );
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
  let field: (u: number, v: number) => number;
  if (grain.mode === 'directional' && grain.axis === 'diagonal') {
    const fibers = surfaceKernels.fibers({ ...PATTERN_LAYER, scale: 2 }, grain.seed, 0);
    field = (u, v) => fibers((u + v) * 0.5, (u - v) * 0.5);
  } else {
    const mode =
      grain.mode === 'soft'
        ? 'soft'
        : grain.mode === 'directional'
          ? grain.axis === 'horizontal'
            ? 'brushed'
            : 'fur'
          : 'clustered';
    field = modelSurfaceField(mode, grain.seed);
  }
  GRAIN_FIELDS.set(grain, field);
  return field;
};

const grainDelta = (grain: SpriteGrain, x: number, y: number): number =>
  grain.mode === 'none' || grain.amount === 0
    ? 0
    : (resolveGrainField(grain)((x + 0.5) / 64, (y + 0.5) / 64) - 0.5) * grain.amount * 0.28;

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

const outlineTargetHue = (h: number): readonly [number, number] =>
  h >= 40 && h < 115
    ? [46, 0.22]
    : h >= 115 && h < 185
      ? [195, 0.2]
      : h < 40 || h >= 330
        ? [350, 0.2]
        : [265, 0.18];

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
  let [best, bestIdx] = [dist[i]!, nearest[i]!];
  for (const [dx, dy, cost] of offsets) {
    const [nx, ny] = [x + dx, y + dy];
    if (!inBounds(nx, ny, w, h)) continue;
    const ni = ny * w + nx;
    const cand = dist[ni]! + cost;
    if (cand < best) [best, bestIdx] = [cand, nearest[ni]!];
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
  const offsets = SWEEP_OFFSETS[forward ? 0 : 1];
  const [yStart, yEnd, yStep] = forward ? [0, h, 1] : [h - 1, -1, -1];
  const [xStart, xEnd, xStep] = forward ? [0, w, 1] : [w - 1, -1, -1];
  for (let y = yStart; y !== yEnd; y += yStep) {
    for (let x = xStart; x !== xEnd; x += xStep) relaxSweepCell(dist, nearest, w, h, x, y, offsets);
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
      oklchToHex({ l: Math.min(0.92, c.l + 0.08), c: c.c * 0.9, h: shiftHueToward(c.h, 80, 0.12) }),
    );
    rgb = [p.r, p.g, p.b];
    cache.rim.set(rgb24, rgb);
  }
  return { idx: i, r: rgb[0], g: rgb[1], b: rgb[2], a: 0.72 * alpha };
};

const applySmoothInnerRim = (
  canvas: StageCanvas,
  owner: SpritePixelEvidence | null,
  cache: OutlineColorCache,
): void => {
  const { rgba, width: w, height: h } = canvas;
  const rimBuf: NonNullable<ReturnType<typeof computeRimCell>>[] = [];
  forEachBounds([1, 1, w - 1, h - 1], w, (x, y) => {
    const cell = computeRimCell(rgba, w, x, y, cache);
    if (cell) rimBuf.push(cell);
  });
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

interface OutlineCtx {
  readonly canvas: StageCanvas;
  readonly layer: OutlineLayer;
  readonly owner: SpritePixelEvidence | null;
  readonly cache: OutlineColorCache;
  readonly darkRgb: RgbTriple;
  readonly thickness: number;
}

const applyOutlineCell = (
  ctx: OutlineCtx,
  x: number,
  y: number,
  i: number,
  d: number,
  srcIdx: number,
): void => {
  if (d <= 0 || d > ctx.thickness + 0.85 || srcIdx < 0) return;
  const { canvas } = ctx;
  const { rgba, width: w } = canvas;
  const cov = clamp01(ctx.thickness + 0.35 - (d - (rgba[i * 4 + 3]! / 255) * 0.45));
  if (cov <= 0.01) return;
  if (canvas.telemetry) {
    canvas.telemetry.outlinePixels += 1;
    canvas.telemetry.cells[i] ??= null;
  }
  const so = srcIdx * 4;
  const sx = srcIdx % w;
  const [or, og, ob] =
    canvas.stage === 'silhouette'
      ? SILHOUETTE_RGB
      : ctx.layer.mode === 'dark'
        ? ctx.darkRgb
        : getCachedSelOutRgb(
            ctx.cache,
            rgba[so]!,
            rgba[so + 1]!,
            rgba[so + 2]!,
            x < sx || y < (srcIdx - sx) / w,
          );
  blendPixelUnder(rgba, i, or, og, ob, cov);
  if (canvas.evidence) canvas.evidence[i] ??= ctx.owner;
  else if (canvas.baseTones && canvas.baseTones[i] === -2) canvas.baseTones[i] = -1;
};

const applySmoothOutline = (
  canvas: StageCanvas,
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
  const ctx: OutlineCtx = {
    canvas,
    layer,
    owner,
    cache: { strength: layer.strength, oklch: new Map(), selOut: new Map(), rim: new Map() },
    thickness:
      (layer.strength === 1 ? 1.15 : layer.strength === 2 ? 1.65 : 2.35) + (w >= 128 ? 0.6 : 0),
    darkRgb:
      layer.strength === 1 ? [58, 53, 68] : layer.strength === 2 ? [50, 46, 60] : [44, 41, 54],
  };
  forEachBounds([0, 0, w, h], w, (x, y, i) =>
    applyOutlineCell(ctx, x, y, i, dist[i]!, nearest[i]!),
  );
  if (layer.inner_rim && canvas.stage === 'final') applySmoothInnerRim(canvas, owner, ctx.cache);
};

// --- Shape bounding boxes ---

const rawBox = (x0: number, y0: number, x1: number, y1: number, w: number, h: number): Bounds => [
  Math.max(0, Math.floor(x0)),
  Math.max(0, Math.floor(y0)),
  Math.min(w, Math.ceil(x1)),
  Math.min(h, Math.ceil(y1)),
];

const pointRangeBounds = (
  pts: readonly (readonly [number, number])[],
  pad: number,
  w: number,
  h: number,
): Bounds => {
  let [minX, minY, maxX, maxY] = [w, h, 0, 0];
  for (const [x, y] of pts) {
    if (x < minX) minX = x;
    if (x > maxX) maxX = x;
    if (y < minY) minY = y;
    if (y > maxY) maxY = y;
  }
  return rawBox(minX - pad, minY - pad, maxX + pad, maxY + pad, w, h);
};

const segmentPad = (
  s: Extract<ShapeSpec, { readonly kind: 'capsule' | 'line' | 'blade' }>,
): number =>
  s.kind === 'capsule'
    ? Math.max(s.radius, s.r2 ?? s.radius) + 3
    : s.kind === 'line'
      ? s.thickness * 0.5 + 3
      : Math.max(s.base_width, s.tip_width) * 0.5 + Math.abs(s.belly) + Math.abs(s.curve) + 4;

const rawShapeBounds = (shape: ShapeSpec, w: number, h: number): Bounds => {
  if (shape.kind === 'rect') {
    const pad = shape.rotation ? Math.max(shape.width, shape.height) * 0.5 + 4 : 3;
    return rawBox(
      shape.x - pad,
      shape.y - pad,
      shape.x + shape.width + pad,
      shape.y + shape.height + pad,
      w,
      h,
    );
  }
  if (shape.kind === 'ellipse') {
    const pad = (shape.rotation ? Math.max(shape.rx, shape.ry) : 0) + 3;
    return rawBox(
      shape.cx - shape.rx - pad,
      shape.cy - shape.ry - pad,
      shape.cx + shape.rx + pad,
      shape.cy + shape.ry + pad,
      w,
      h,
    );
  }
  if (shape.kind === 'badge') {
    const [rx, ry] = badgeHalfExtents(shape, RETAINED_SDF_CUTOFF);
    return rawBox(shape.cx - rx - 2, shape.cy - ry - 2, shape.cx + rx + 2, shape.cy + ry + 2, w, h);
  }
  if (shape.kind === 'ring' || shape.kind === 'arc') {
    const r = shape.radius + shape.thickness * 0.5 + 3;
    return rawBox(shape.cx - r, shape.cy - r, shape.cx + r, shape.cy + r, w, h);
  }
  if (shape.kind === 'star') {
    const r = shape.outer_r + shape.roundness + 3;
    return rawBox(shape.cx - r, shape.cy - r, shape.cx + r, shape.cy + r, w, h);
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
): Bounds => {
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

const prepareScratch = (
  state: SdfScratchState,
  w: number,
  h: number,
  clamped: Bounds,
  trackSpine: boolean,
  needsGradient: boolean,
  retainSdf: boolean,
): Float32Array => {
  clearRect(state.coverage, w, state.coverageDirty, 0);
  clearRect(state.gradX, w, state.gradDirty, 0);
  clearRect(state.gradY, w, state.gradDirty, 0);
  state.coverageDirty = clamped;
  state.gradDirty = needsGradient ? clamped : EMPTY_BOUNDS;
  const sdf = retainSdf ? new Float32Array(w * h).fill(1e4) : state.sdf;
  if (!retainSdf) {
    clearRect(state.sdf, w, state.sdfDirty, 1e4);
    state.sdfDirty = clamped;
  }
  if (trackSpine) {
    if (!state.spineValid || !state.spineT || !state.spinePerp) {
      const total = w * h;
      state.spineValid = new Uint8Array(total);
      state.spineT = new Float32Array(total);
      state.spinePerp = new Float32Array(total);
    } else {
      clearRect(state.spineValid, w, state.spineDirty, 0);
      clearRect(state.spineT, w, state.spineDirty, 0);
      clearRect(state.spinePerp, w, state.spineDirty, 0);
    }
    state.spineDirty = clamped;
  }
  return sdf;
};

const rasterizeSdfCell = (
  sample: (px: number, py: number) => SdfSample,
  state: SdfScratchState,
  sdf: Float32Array,
  idx: number,
  x: number,
  y: number,
  opts: RasterSdfOpts,
): boolean => {
  const [cx, cy] = [x + 0.5, y + 0.5];
  const center = sample(cx, cy);
  sdf[idx] = center.dist;
  if (center.dist > SDF_EDGE_BAND) return false;
  const cov = center.dist < -SDF_EDGE_BAND ? 1 : supersample4x4(sample, x, y);
  const feather = opts.feather ?? 0;
  const feathered =
    feather > 0 && cov > 0 ? cov * smoothstep01(clamp01(-center.dist / feather)) : cov;
  if (feathered <= 1e-3) return false;
  state.coverage[idx] = feathered;
  if (opts.needsGradient) {
    const scale = opts.gradientScale ?? 1;
    const step = GRADIENT_PROBE_OFFSET * scale;
    const dx = sample(cx + step, cy).dist - sample(cx - step, cy).dist;
    const dy = sample(cx, cy + step).dist - sample(cx, cy - step).dist;
    const gLen = Math.hypot(dx, dy);
    if (gLen > 1e-6 * scale) {
      state.gradX[idx] = dx / gLen;
      state.gradY[idx] = dy / gLen;
    }
  }
  if (opts.trackSpine && center.spineT !== undefined && center.spinePerp !== undefined) {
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
  [x0, y0, x1, y1]: Bounds,
  sdf: Float32Array,
  fullSdfDomain: boolean,
): void => {
  if (!fullSdfDomain && x0 === x1) return;
  const [left, top, right, bottom]: Bounds = fullSdfDomain
    ? [0, 0, w, h]
    : clampBounds(
        x0 - CLIP_FIELD_MARGIN,
        y0 - CLIP_FIELD_MARGIN,
        x1 + CLIP_FIELD_MARGIN,
        y1 + CLIP_FIELD_MARGIN,
        w,
        h,
      );
  const writeWin = (b: Bounds) =>
    forEachBounds(b, w, (x, y, idx) => {
      sdf[idx] = sample(x + 0.5, y + 0.5).dist;
    });
  writeWin([left, top, right, y0]);
  writeWin([left, y0, x0, y1]);
  writeWin([x1, y0, right, y1]);
  writeWin([left, y1, right, bottom]);
};

const makeSdfResult = (
  w: number,
  h: number,
  state: SdfScratchState,
  sdf: Float32Array,
  bounds: Bounds,
  trackSpine: boolean,
): RasterizedSdf => ({
  width: w,
  height: h,
  sdf,
  coverage: state.coverage,
  gradX: state.gradX,
  gradY: state.gradY,
  spineValid: trackSpine ? state.spineValid : null,
  spineT: trackSpine ? state.spineT : null,
  spinePerp: trackSpine ? state.spinePerp : null,
  bounds,
});

const rasterizeSdfLayer = (
  geo: GeometryState,
  evalSdf: (px: number, py: number) => SdfSample,
  paintBounds: Bounds,
  opts: RasterSdfOpts,
): RasterizedSdf => {
  const { width: w, height: h, scratch: state, telemetry } = geo;
  const clamped = clampBounds(paintBounds[0], paintBounds[1], paintBounds[2], paintBounds[3], w, h);
  const trackSpine = opts.trackSpine ?? false;
  const needsGradient = opts.needsGradient ?? false;
  const retainSdf = opts.retainSdf ?? false;
  const sdf = prepareScratch(state, w, h, clamped, trackSpine, needsGradient, retainSdf);
  const inset = opts.inset ?? 0;
  const recordClip = beginClipLayer(telemetry, opts.clipField, inset);
  const sample = withClipField(evalSdf, w, h, opts.clipField, inset);
  let [minX, minY, maxX, maxY] = [w, h, 0, 0];
  forEachBounds(clamped, w, (x, y, idx) => {
    if (!rasterizeSdfCell(sample, state, sdf, idx, x, y, opts)) return;
    recordClip?.(idx, state.coverage[idx]!);
    minX = Math.min(minX, x);
    minY = Math.min(minY, y);
    maxX = Math.max(maxX, x + 1);
    maxY = Math.max(maxY, y + 1);
  });
  if (retainSdf) extendRetainedSdf(sample, w, h, clamped, sdf, opts.fullSdfDomain ?? false);
  const activeBounds: Bounds = maxX > minX ? [minX, minY, maxX, maxY] : EMPTY_BOUNDS;
  state.coverageDirty = activeBounds;
  if (needsGradient) state.gradDirty = activeBounds;
  if (trackSpine) state.spineDirty = activeBounds;
  return makeSdfResult(w, h, state, sdf, activeBounds, trackSpine);
};

const rasterizeFullCanvasSdf = (
  geo: GeometryState,
  clipField: Float32Array | null,
  inset: number,
  retainSdf: boolean,
): RasterizedSdf => {
  const { width: w, height: h, scratch: state } = geo;
  const bounds: Bounds = w > 0 && h > 0 ? [0, 0, w, h] : EMPTY_BOUNDS;
  if (clipField) {
    return rasterizeSdfLayer(geo, (x, y) => ({ dist: -Math.min(x, w - x, y, h - y) }), bounds, {
      clipField,
      inset,
      retainSdf,
    });
  }
  const sdf = retainSdf ? new Float32Array(w * h) : state.sdf;
  if (!retainSdf) state.sdfDirty = bounds;
  clearRect(state.gradX, w, state.gradDirty, 0);
  clearRect(state.gradY, w, state.gradDirty, 0);
  state.gradDirty = EMPTY_BOUNDS;
  state.coverageDirty = bounds;
  state.coverage.fill(1);
  forEachBounds(bounds, w, (x, y, idx) => {
    sdf[idx] = -Math.min(x + 0.5, w - (x + 0.5), y + 0.5, h - (y + 0.5));
  });
  return makeSdfResult(w, h, state, sdf, bounds, false);
};

// --- Stage canvas compositing, shading, contact shadows and telemetry ---

const writeCanvasPixel = (
  canvas: StageCanvas,
  owner: SpritePixelEvidence,
  sample: CellSample,
  idx: number,
  rgb: RgbTriple,
  cellAlpha: number,
  baseTone: number,
  tone: number,
): void => {
  const { rgba, telemetry, evidence, baseTones } = canvas;
  const silhouette = canvas.stage === 'silhouette';
  blendPixelOver(rgba, idx, rgb[0], rgb[1], rgb[2], silhouette && cellAlpha >= 0.5 ? 1 : cellAlpha);
  const hasOwner = telemetry
    ? telemetry.cells[idx] !== undefined
    : evidence
      ? evidence[idx] !== null
      : baseTones !== null && baseTones[idx] !== -2;
  if (!silhouette && cellAlpha < 0.25 && hasOwner) return;
  if (telemetry)
    telemetry.cells[idx] = { material: sample.pat.material, usedPattern: sample.usedPattern };
  if (evidence)
    evidence[idx] = {
      ...owner,
      material: sample.pat.material,
      baseTone,
      grainDelta: tone - baseTone,
      protected: false,
    };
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

const readPrevBaseTone = (c: StageCanvas, idx: number): number | null =>
  c.evidence
    ? (c.evidence[idx]?.baseTone ?? null)
    : c.baseTones && c.baseTones[idx]! >= 0
      ? c.baseTones[idx]!
      : null;

const commitOverlayCell = (ctx: PaintSdfCtx, sample: CellSample, idx: number) => {
  const isCrack = ctx.pattern?.spec.kind === 'crack';
  let lastTone = -1;
  let lastRgb: RgbTriple | null = null;
  for (let i = 0; i < ctx.canvases.length; i += 1) {
    const cellAlpha = ctx.alphas[i]!;
    if (cellAlpha <= 0) continue;
    const c = ctx.canvases[i]!;
    const prev = readPrevBaseTone(c, idx);
    if (prev === 0 && !isCrack) continue;
    const base = clamp((prev ?? 2) + sample.pat.toneDelta, 0, 4);
    const tone = c.shadeOnly ? base : clamp(base + sample.rawGrainDelta, 0, 4);
    const rgb =
      c.silhouetteRgb ??
      (lastRgb !== null && tone === lastTone
        ? lastRgb
        : ((lastTone = tone),
          (lastRgb = resolvePixelRgb(sample.baseLut, sample.patLut, tone, sample.pat.blend, 0))));
    writeCanvasPixel(c, ctx.owner, sample, idx, rgb, cellAlpha, base, tone);
  }
};

const commitShadedCell = (ctx: PaintSdfCtx, sample: CellSample, idx: number) => {
  let shadeRgb: RgbTriple | null = null;
  let grainRgb: RgbTriple | null = null;
  const shareRgb = sample.grainTone === sample.baseTone && sample.specEnergy === 0;
  for (let i = 0; i < ctx.canvases.length; i += 1) {
    const cellAlpha = ctx.alphas[i]!;
    if (cellAlpha <= 0) continue;
    const c = ctx.canvases[i]!;
    const rgb = c.silhouetteRgb
      ? c.silhouetteRgb
      : c.shadeOnly || shareRgb
        ? (shadeRgb ??= resolvePixelRgb(
            sample.baseLut,
            sample.patLut,
            sample.baseTone,
            sample.pat.blend,
            0,
          ))
        : (grainRgb ??= resolvePixelRgb(
            sample.baseLut,
            sample.patLut,
            sample.grainTone,
            sample.pat.blend,
            sample.specEnergy,
            sample.metallic,
          ));
    writeCanvasPixel(
      c,
      ctx.owner,
      sample,
      idx,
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
  const baseTone = ctx.overlayOnly ? 2 : clamp(shaded.tone + pat.toneDelta, 0, 4);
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
    grainTone: ctx.overlayOnly ? baseTone : clamp(baseTone + rawGrainDelta, 0, 4),
    usedPattern: pat.active && ctx.pattern !== undefined && ctx.pattern.spec.kind !== 'solid',
  };
};

interface PaintSdfOptions {
  readonly materialId: string;
  readonly shade: SpriteShade;
  readonly grain: SpriteGrain;
  readonly pattern: PreparedPattern | undefined;
  readonly owner: SpritePixelEvidence;
  readonly overlayOnly?: boolean;
  readonly layerAlpha?: number;
  readonly clip?: SpriteClip['clip'];
  readonly partSpace?: PartShadeSpace;
}

const paintSdfRegion = (
  canvases: readonly StageCanvas[],
  region: RasterizedSdf,
  opts: PaintSdfOptions,
): void => {
  const first = canvases[0]!;
  const [bx0, by0, bx1, by1] = region.bounds;
  const overlayOnly = opts.overlayOnly ?? false;
  const preparedLight = overlayOnly ? null : prepareShadeLight(opts.shade, opts.partSpace);
  const ctx: PaintSdfCtx = {
    canvases,
    width: first.width,
    ramps: first.ramps,
    region,
    materialId: opts.materialId,
    shade: opts.shade,
    preparedLight,
    grain: opts.grain,
    pattern: opts.pattern,
    owner: opts.owner,
    overlayOnly,
    layerAlpha: opts.layerAlpha ?? 1,
    clip: opts.clip,
    bx0,
    by0,
    bw: Math.max(1, bx1 - bx0),
    bh: Math.max(1, by1 - by0),
    halfThickness: preparedLight
      ? regionHalfThickness(region.sdf, region.width, region.height, region.bounds)
      : 4,
    alphas: new Float64Array(canvases.length),
  };
  forEachBounds(region.bounds, ctx.width, (x, y, idx) => {
    const cov = ctx.region.coverage[idx]!;
    if (cov <= 1e-3) return;
    const flags = collectCoveredCanvases(ctx, idx, cov);
    if ((flags & COVERED_BIT) === 0) return;
    const sample = evaluateCellSample(ctx, x, y, idx, flags);
    if (!sample) return;
    if (ctx.overlayOnly) commitOverlayCell(ctx, sample, idx);
    else commitShadedCell(ctx, sample, idx);
  });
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
  const win = clampBounds(left - 3, top - 3, right + 3, bottom + 3, width, height);
  forEachBounds(win, width, (x, y, i) => {
    const d = sdf[i]!;
    const recA = receiver[i * 4 + 3]! / 255;
    const [ux, uy] = [x + lx, y + ly];
    if (d < 0 || d >= 3 || recA <= 0 || !inBounds(ux, uy, width, height)) return;
    const align = clamp01((d - sdf[uy * width + ux]!) / stepLen);
    if (align <= 1e-3) return;
    const vis = 1 - 0.36 * alpha * recA * align * Math.pow(1 - d / 3, 1.5);
    const o = i * 4;
    for (const { rgba } of shaded) {
      for (let c = 0; c < 3; c += 1)
        rgba[o + c] = linearChannelToSrgb(toLinearByte(rgba[o + c]!) * vis) * 255;
    }
  });
};

const rasterizeShapeOrPart = (
  geo: GeometryState,
  layer: Extract<SpriteLayer, { readonly op: 'shape' | 'part' }>,
  clipField: Float32Array | null,
  retainSdf: boolean,
): RasterizedSdf => {
  const needsGradient = !isUnlitFlatShade(layer.shade);
  const fullSdfDomain = retainSdf && geo.fullSdfClipTargets.has(layer.id);
  const feather = layer.feather ?? 0;
  if (layer.op === 'shape') {
    return rasterizeSdfLayer(
      geo,
      (px, py) => evalShapeSdf(layer.shape, px, py, geo.width, geo.height, layer.mirror),
      shapeBounds(layer.shape, geo.width, geo.height, layer.mirror, feather),
      {
        clipField,
        inset: layer.inset,
        feather,
        trackSpine: layer.shape.kind === 'blade',
        needsGradient,
        retainSdf,
        fullSdfDomain,
      },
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
    {
      clipField,
      inset: layer.inset,
      feather,
      trackSpine: mask.shapes.some(({ mode, shape }) => mode === 'add' && shape.kind === 'blade'),
      needsGradient,
      retainSdf,
      fullSdfDomain,
      gradientScale: scale,
    },
  );
};

const eraseCell = (c: StageCanvas, i: number, cov: number): void => {
  if (cov <= 1e-3) return;
  const o = i * 4;
  if (cov < 1) {
    c.rgba[o + 3] *= 1 - cov;
    return;
  }
  writeRgba(c.rgba, o, 0, 0, 0, 0);
  if (c.telemetry) c.telemetry.cells[i] = undefined;
  if (c.evidence) c.evidence[i] = null;
  else if (c.baseTones) c.baseTones[i] = -2;
};

const applyEraseLayer = (
  geo: GeometryState,
  canvases: readonly StageCanvas[],
  layer: Extract<SpriteLayer, { readonly op: 'erase' }>,
  clipField: Float32Array | null,
): void => {
  const region = rasterizeSdfLayer(
    geo,
    (px, py) => evalShapeSdf(layer.shape, px, py, geo.width, geo.height, layer.mirror),
    shapeBounds(layer.shape, geo.width, geo.height, layer.mirror),
    { clipField, inset: layer.inset },
  );
  for (const c of canvases)
    forEachBounds(region.bounds, c.width, (_x, _y, i) => eraseCell(c, i, region.coverage[i]!));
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
  paintSdfRegion(canvases, region, {
    materialId: layer.material,
    shade: FLAT_SHADE,
    grain: isPattern ? DISABLED_GRAIN : layer.grain,
    pattern,
    owner,
    overlayOnly: isPattern,
    layerAlpha: layer.alpha,
    clip: isPattern ? layer.clip : undefined,
  });
};

const applyPaintLayer = (
  geo: GeometryState,
  canvases: readonly StageCanvas[],
  layer: Exclude<SpriteLayer, { readonly op: 'outline' | 'erase' }>,
  idx: number,
  clipField: Float32Array | null,
  owner: SpritePixelEvidence,
): void => {
  const pattern: PreparedPattern | undefined = layer.pattern
    ? {
        spec: layer.pattern,
        w: geo.width,
        h: geo.height,
        wrap: geo.wrap,
        sample: prepareField(layer.pattern, geo.width, geo.height),
      }
    : undefined;
  const retainSdf = (geo.lastClipConsumer.get(layer.id) ?? -1) > idx;
  if (layer.op === 'fill' || layer.op === 'pattern') {
    applyFillOrPatternLayer(geo, canvases, layer, clipField, retainSdf, owner, pattern);
    return;
  }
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
  paintSdfRegion(canvases, region, {
    materialId: layer.material,
    shade: layer.shade,
    grain: layer.grain,
    pattern,
    owner,
    layerAlpha: layer.alpha,
    clip: layer.clip,
    partSpace: layer.op === 'part' ? { at: layer.at, scale: layer.scale ?? 1 } : undefined,
  });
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
  const canvases: readonly StageCanvas[] = [
    makeCanvas('final', true),
    makeCanvas('silhouette', false),
    makeCanvas('shade', false),
    makeCanvas('grain', false),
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
  const raster = floatRgbaToCanonicalRaster(canvases[0]!.rgba, width, height);
  const rgba = canonicalRgbaBackingBuffer(raster.rgba) ?? raster.rgba.copy();
  const finalTelemetry = finishTelemetry(telemetry, doc, rgba, canvases[0]!.evidence!);
  return {
    final: { raster, evidence: Object.freeze(canvases[0]!.evidence!), telemetry: finalTelemetry },
    stages: Object.freeze({
      silhouette: floatRgbaToCanonicalRaster(canvases[1]!.rgba, width, height),
      shade: floatRgbaToCanonicalRaster(canvases[2]!.rgba, width, height),
      grain: floatRgbaToCanonicalRaster(canvases[3]!.rgba, width, height),
    }),
  };
};
