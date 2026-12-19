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
type PatternSampleFn = (x: number, y: number, out: PixelScratch) => void;
type GrainFieldFn = (u: number, v: number) => number;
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
const GRAIN_FIELDS = new WeakMap<SpriteGrain, GrainFieldFn>();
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

interface PixelScratch {
  patActive: boolean;
  patIsAlt: boolean;
  patToneDelta: number;
  patBlend: number;
  patIsMortar: boolean;
  shadeTone: number;
  specEnergy: number;
  metallic: number;
  nx: number;
  ny: number;
  nz: number;
  r: number;
  g: number;
  b: number;
  br: number;
  bg: number;
  bb: number;
  readonly alphas: Float64Array;
}

interface PreparedPattern {
  readonly spec: SpritePatternSpec;
  readonly w: number;
  readonly h: number;
  readonly wrap: boolean;
  readonly altMaterial: string | undefined;
  readonly altLut: RampLut;
  readonly sample?: PatternSampleFn;
}

interface PartShadeSpace {
  readonly at: readonly [number, number];
  readonly scale: number;
}

interface PreparedShade {
  readonly form: LitSpriteShade['form'];
  readonly kind: ModelKind;
  readonly lightX: number;
  readonly lightY: number;
  readonly lightZ: number;
  readonly halfX: number;
  readonly halfY: number;
  readonly halfZ: number;
  readonly specPower: number;
  readonly specStrength: number;
  readonly metallic: number;
  readonly fresnelWeight: number;
  readonly contrast: number;
  readonly specular: number;
  readonly bevelW: number;
  readonly bevelScale: number;
  readonly partScale: number;
  readonly partAtX: number;
  readonly partAtY: number;
  readonly hasPartSpace: boolean;
  readonly hasAxis: boolean;
  readonly axisDirX: number;
  readonly axisDirY: number;
  readonly bladePerpX: number;
  readonly bladePerpY: number;
  readonly bladeOriginX: number;
  readonly bladeOriginY: number;
  readonly ridgeW: number;
  readonly halfT: number;
}

interface EvidenceBuffers {
  readonly owners: SpritePixelEvidence[];
  readonly ownerIdx: Int32Array;
  readonly matIdx: Int32Array;
  readonly baseTone: Float64Array;
  readonly grainDelta: Float64Array;
  readonly cellMatIdx: Int32Array;
  readonly cellUsedPattern: Uint8Array;
  readonly matNames: string[];
  readonly matIds: Map<string, number>;
}

const registerOwner = (ev: EvidenceBuffers | null, owner: SpritePixelEvidence | null): number => {
  if (!ev || !owner) return -1;
  const slot = ev.owners.length;
  ev.owners.push(owner);
  return slot;
};

const internMaterial = (ev: EvidenceBuffers, material: string): number => {
  let id = ev.matIds.get(material);
  if (id === undefined) {
    id = ev.matNames.length;
    ev.matNames.push(material);
    ev.matIds.set(material, id);
  }
  return id;
};

interface StageCanvas {
  readonly width: number;
  readonly height: number;
  readonly stage: Stage;
  readonly shadeOnly: boolean;
  readonly silhouetteRgb: RgbTriple | null;
  readonly ramps: ReadonlyMap<string, RampLut>;
  readonly rgba: Float32Array;
  readonly evidence: EvidenceBuffers | null;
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
  readonly pixel: PixelScratch;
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

interface PaintSdfCtx extends PaintSdfOptions {
  readonly canvases: readonly StageCanvas[];
  readonly width: number;
  readonly baseLut: RampLut;
  readonly altLut: RampLut;
  readonly altMaterial: string | undefined;
  readonly baseMatId: number;
  readonly altMatId: number;
  readonly ownerSlot: number;
  readonly grainField: GrainFieldFn | null;
  readonly grainAmount: number;
  readonly region: RasterizedSdf;
  readonly preparedShade: PreparedShade | null;
  readonly pixel: PixelScratch;
  readonly overlayOnly: boolean;
  readonly layerAlpha: number;
  readonly bx0: number;
  readonly by0: number;
  readonly bw: number;
  readonly bh: number;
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

/** Dilate nearest visible RGB into fully transparent texels (alpha stays 0) deterministically. */
export const bleedTransparentRgb = (raster: CanonicalTextureRaster): CanonicalTextureRaster => {
  const { width, height } = raster;
  const total = width * height;
  if (total < 2) return raster;
  const backing = canonicalRgbaBackingBuffer(raster.rgba);
  const alphaAt = backing
    ? (i: number) => backing[i * 4 + 3]!
    : (i: number) => raster.rgba.at(i * 4 + 3)!;
  const first = alphaAt(0) !== 0;
  let mixed = false;
  for (let i = 1; i < total; i += 1) {
    if ((alphaAt(i) !== 0) !== first) {
      mixed = true;
      break;
    }
  }
  if (!mixed) return raster;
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
    const fromOff = from * 4;
    if (x + 1 < width) {
      const to = from + 1;
      if (!filled[to]) {
        filled[to] = 1;
        rgba.copyWithin(to * 4, fromOff, fromOff + 3);
        queue[tail++] = to;
      }
    }
    if (x > 0) {
      const to = from - 1;
      if (!filled[to]) {
        filled[to] = 1;
        rgba.copyWithin(to * 4, fromOff, fromOff + 3);
        queue[tail++] = to;
      }
    }
    if (y + 1 < height) {
      const to = from + width;
      if (!filled[to]) {
        filled[to] = 1;
        rgba.copyWithin(to * 4, fromOff, fromOff + 3);
        queue[tail++] = to;
      }
    }
    if (y > 0) {
      const to = from - width;
      if (!filled[to]) {
        filled[to] = 1;
        rgba.copyWithin(to * 4, fromOff, fromOff + 3);
        queue[tail++] = to;
      }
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

const sampleRampLutInto = (
  out: PixelScratch,
  lut: RampLut,
  tone: number,
  intoBase: boolean,
): void => {
  const pos = (clamp(tone, 0, 4) / 4) * LUT_STEPS;
  const i0 = Math.min(LUT_STEPS - 1, Math.floor(pos));
  const f = pos - i0;
  const o0 = i0 * 3;
  const o1 = o0 + 3;
  const rgb = lut.rgb;
  const r = rgb[o0]! + (rgb[o1]! - rgb[o0]!) * f;
  const g = rgb[o0 + 1]! + (rgb[o1 + 1]! - rgb[o0 + 1]!) * f;
  const b = rgb[o0 + 2]! + (rgb[o1 + 2]! - rgb[o0 + 2]!) * f;
  if (intoBase) {
    out.br = r;
    out.bg = g;
    out.bb = b;
  } else {
    out.r = r;
    out.g = g;
    out.b = b;
  }
};

const resolvePixelRgbInto = (
  out: PixelScratch,
  baseLut: RampLut,
  patLut: RampLut,
  tone: number,
  blend: number,
  specEnergy: number,
  metallic = 0,
): void => {
  sampleRampLutInto(out, patLut, tone, false);
  const hasBlend = blend > 0 && blend < 1;
  if (!hasBlend && specEnergy <= 0) return;
  let l0 = toLinearByte(out.r);
  let l1 = toLinearByte(out.g);
  let l2 = toLinearByte(out.b);
  if (hasBlend) {
    sampleRampLutInto(out, baseLut, tone, true);
    const b0 = toLinearByte(out.br);
    const b1 = toLinearByte(out.bg);
    const b2 = toLinearByte(out.bb);
    l0 = b0 + (l0 - b0) * blend;
    l1 = b1 + (l1 - b1) * blend;
    l2 = b2 + (l2 - b2) * blend;
  }
  if (specEnergy > 0) {
    const peak = Math.max(l0, l1, l2, 1e-4);
    const m0 = 1 - metallic;
    l0 += Math.max(0, SPECULAR_LINEAR_CAP - l0) * specEnergy * (m0 + metallic * (l0 / peak));
    l1 += Math.max(0, SPECULAR_LINEAR_CAP - l1) * specEnergy * (m0 + metallic * (l1 / peak));
    l2 += Math.max(0, SPECULAR_LINEAR_CAP - l2) * specEnergy * (m0 + metallic * (l2 / peak));
  }
  out.r = linearChannelToSrgb(l0) * 255;
  out.g = linearChannelToSrgb(l1) * 255;
  out.b = linearChannelToSrgb(l2) * 255;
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

const patternAltMaterial = (p: SpritePatternSpec): string | undefined => {
  if (p.kind === 'gradient' || p.kind === 'stripe' || p.kind === 'blotch' || p.kind === 'dither') {
    return p.to_material;
  }
  if (p.kind === 'voronoi') return p.edge_material;
  if (p.kind === 'crack') return p.crack_material;
  if (p.kind === 'plank' || p.kind === 'brick') return p.mortar_material;
  return undefined;
};

const setPatternOut = (
  out: PixelScratch,
  active: boolean,
  isAlt: boolean,
  toneDelta: number,
  blend = -1,
  isMortar = false,
): void => {
  out.patActive = active;
  out.patIsAlt = isAlt;
  out.patToneDelta = toneDelta;
  out.patBlend = blend;
  out.patIsMortar = isMortar;
};

const evalGradientInto = (
  out: PixelScratch,
  p: Extract<SpritePatternSpec, { kind: 'gradient' }>,
  x: number,
  y: number,
  t: number,
): void => {
  const bayer = (BAYER_4X4[y & 3]![x & 3]! + 0.5) / 16;
  if (p.to_material) {
    if (p.dither) {
      const pick = t > bayer;
      setPatternOut(out, pick, pick, 0);
      return;
    }
    const blend = clamp01(t);
    if (blend <= 0) setPatternOut(out, false, false, 0);
    else setPatternOut(out, true, true, 0, blend);
    return;
  }
  let toneDelta: number;
  if (!p.dither) toneDelta = (0.5 - t) * 1.4;
  else if (t < GRADIENT_LIGHT_EDGE) toneDelta = 1;
  else if (t > GRADIENT_DARK_EDGE) toneDelta = -1;
  else {
    const u = (t - GRADIENT_LIGHT_EDGE) / (GRADIENT_DARK_EDGE - GRADIENT_LIGHT_EDGE);
    toneDelta = u < 0.5 ? (1 - 2 * u > bayer ? 1 : 0) : 2 * u - 1 > bayer ? -1 : 0;
  }
  setPatternOut(out, Math.abs(toneDelta) > 1e-4, false, toneDelta);
};

const cellularField = (
  p: Extract<SpritePatternSpec, { kind: 'voronoi' | 'crack' | 'plank' | 'brick' }>,
  w: number,
  h: number,
): PatternSampleFn => {
  if (p.kind === 'voronoi' || p.kind === 'crack') {
    const scale = p.kind === 'voronoi' ? p.cells : Math.max(2, Math.round(Math.sqrt(p.count)));
    const isVoronoi = p.kind === 'voronoi';
    const hasAlt = (isVoronoi ? p.edge_material : p.crack_material) !== undefined;
    const field = surfaceKernels.cracks(
      { ...PATTERN_LAYER, scale, jitter: isVoronoi ? p.jitter : 0.85 },
      p.seed,
      ((isVoronoi ? p.edge_width : 1) * scale) / w,
    );
    return (x, y, out) => {
      const value = field((x + 0.5) / w, (y + 0.5) / h);
      const edge = value < 0.5;
      setPatternOut(out, edge || isVoronoi, edge && hasAlt, (value - 0.5) * 3, -1, edge);
    };
  }
  const hasAlt = p.mortar_material !== undefined;
  const rows = h / p.height;
  const field =
    p.kind === 'plank'
      ? surfaceKernels.planks({ ...PATTERN_LAYER, scale: rows }, p.seed, p.joint / p.height)
      : surfaceKernels.bricks(
          { ...PATTERN_LAYER, scale: w / p.width, rows, stagger: p.stagger / p.width },
          p.seed,
          p.mortar / p.height,
        );
  return (x, y, out) => {
    const value = field((x + 0.5) / w, (y + 0.5) / h);
    const isMortar = value < 0.34;
    setPatternOut(out, true, isMortar && hasAlt, (value - 0.5) * 3, -1, isMortar);
  };
};

const prepareField = (p: SpritePatternSpec, w: number, h: number): PatternSampleFn | undefined => {
  if (p.kind === 'stripe') {
    const hasAlt = p.to_material !== undefined;
    const field = surfaceKernels.stripes(
      { ...PATTERN_LAYER, scale: 1, phase: (p.offset - p.width / 2) / p.period - 0.5 },
      0,
      p.width / p.period,
    );
    return (x, y, out) => {
      const c = p.axis === 'x' ? x : p.axis === 'y' ? y : p.axis === 'diag_pos' ? x + y : x - y;
      const active = field((c + 0.5) / p.period, 0) > 0.5;
      setPatternOut(out, active, active && hasAlt, active && !hasAlt ? 0.8 : 0);
    };
  }
  if (p.kind === 'blotch') {
    const hasAlt = p.to_material !== undefined;
    const field = surfaceKernels.fbm(
      { ...PATTERN_LAYER, scale: Math.max(1, Math.round(w / p.scale)) },
      p.seed,
      0,
    );
    return (x, y, out) => {
      const value = field((x + 0.5) / w, (y + 0.5) / h);
      const active = value < p.density;
      setPatternOut(out, active, active && hasAlt, active ? (value - 0.5) * 1.4 : 0);
    };
  }
  if (p.kind === 'voronoi' || p.kind === 'crack' || p.kind === 'plank' || p.kind === 'brick') {
    return cellularField(p, w, h);
  }
  return undefined;
};

const evaluatePatternInto = (
  out: PixelScratch,
  prepared: PreparedPattern,
  canvasX: number,
  canvasY: number,
  lx: number,
  ly: number,
  bw: number,
  bh: number,
): void => {
  const { spec: pattern, w, h, wrap } = prepared;
  if (pattern.kind === 'solid') {
    setPatternOut(out, true, false, 0);
    return;
  }
  const x = wrap ? wrapIndex(canvasX, w) : canvasX;
  const y = wrap ? wrapIndex(canvasY, h) : canvasY;
  if (pattern.kind === 'gradient') {
    const t = wrap
      ? gradientProgress(pattern.axis, x, y, w, h, true)
      : gradientProgress(pattern.axis, lx, ly, bw, bh, false);
    evalGradientInto(out, pattern, x, y, t);
    return;
  }
  if (pattern.kind !== 'dither') {
    prepared.sample!(x, y, out);
    return;
  }
  const hit =
    pattern.mode === 'bayer'
      ? (BAYER_4X4[y & 3]![x & 3]! + 0.5) / 16 < pattern.density
      : hash2d(Math.floor(x / 2), Math.floor(y / 2), pattern.seed) < pattern.density;
  if (!hit) setPatternOut(out, false, false, 0);
  else if (pattern.to_material) setPatternOut(out, true, true, 0);
  else setPatternOut(out, true, false, -0.8);
};

// --- Scale-aware SDF shading and microtexture grain ---

const setNormal = (out: PixelScratch, x: number, y: number, z: number): void => {
  const len = Math.hypot(x, y, z);
  if (len > 1e-6) {
    out.nx = x / len;
    out.ny = y / len;
    out.nz = z / len;
  } else {
    out.nx = 0;
    out.ny = 0;
    out.nz = 1;
  }
};

const setDomeNormal = (out: PixelScratch, gx: number, gy: number, r: number): void =>
  setNormal(out, gx * r, gy * r, Math.sqrt(Math.max(0.08, 1 - r * r)));

const regionHalfThickness = (sdf: Float32Array, w: number, h: number, bounds: Bounds): number => {
  let [peak, bx, by] = [0, bounds[0], bounds[1]];
  for (let y = bounds[1]; y < bounds[3]; y += 1) {
    const row = y * w;
    for (let x = bounds[0]; x < bounds[2]; x += 1) {
      const d = -sdf[row + x]!;
      if (d > peak) {
        peak = d;
        bx = x;
        by = y;
      }
    }
  }
  if (peak <= 0) return 1;
  const at = (x: number, y: number) => (inBounds(x, y, w, h) ? -sdf[y * w + x]! : 0);
  const best = Math.max(at(bx - 1, by), at(bx + 1, by), at(bx, by - 1), at(bx, by + 1));
  return Math.max(1, (peak + best + 1) * 0.5);
};

const isUnlitFlatShade = (shade: SpriteShade): shade is UnlitSpriteShade =>
  shade.form === 'flat' && (shade.model === undefined || shade.model === 'standard');

const prepareShade = (
  shade: SpriteShade,
  partSpace: PartShadeSpace | undefined,
  halfThickness: number,
): PreparedShade | null => {
  if (isUnlitFlatShade(shade)) return null;
  const [ldx, ldy] = LIGHTS[shade.light];
  const lx0 = ldx * 0.85;
  const ly0 = ldy * 0.85;
  const lLen = Math.hypot(lx0, ly0, 0.72);
  const lightX = lLen > 1e-6 ? lx0 / lLen : 0;
  const lightY = lLen > 1e-6 ? ly0 / lLen : 0;
  const lightZ = lLen > 1e-6 ? 0.72 / lLen : 1;
  const hLen = Math.hypot(lightX, lightY, lightZ + 1);
  const halfX = hLen > 1e-6 ? lightX / hLen : 0;
  const halfY = hLen > 1e-6 ? lightY / hLen : 0;
  const halfZ = hLen > 1e-6 ? (lightZ + 1) / hLen : 1;
  const [kind, specPower, specStrength, metallic, fresnelWeight] =
    MODEL_PROPS[shade.model ?? 'standard'];
  const partScale = partSpace?.scale ?? 1;
  const bevelW = shade.bevel_width ?? (shade.form === 'bevel' && shade.model === undefined ? 3 : 4);
  let axisDirX = 0;
  let axisDirY = 0;
  if (shade.axis) {
    const [a, b] = shade.axis;
    const dx = shade.form === 'cylinder' ? a[1] - b[1] : b[0] - a[0];
    const dy = shade.form === 'cylinder' ? b[0] - a[0] : b[1] - a[1];
    const aLen = Math.hypot(dx, dy);
    if (aLen > 1e-6) {
      axisDirX = dx / aLen;
      axisDirY = dy / aLen;
    }
  }
  const ax = shade.axis ? shade.axis[1][0] - shade.axis[0][0] : 1;
  const ay = shade.axis ? shade.axis[1][1] - shade.axis[0][1] : -1;
  const bLen = Math.max(1e-5, Math.hypot(ax, ay));
  return {
    form: shade.form,
    kind,
    lightX,
    lightY,
    lightZ,
    halfX,
    halfY,
    halfZ,
    specPower,
    specStrength,
    metallic,
    fresnelWeight,
    contrast: shade.contrast,
    specular: shade.specular,
    bevelW,
    bevelScale: BEVEL_SCALE[kind] ?? 1,
    partScale,
    partAtX: partSpace?.at[0] ?? 0,
    partAtY: partSpace?.at[1] ?? 0,
    hasPartSpace: partSpace !== undefined,
    hasAxis: shade.axis !== undefined,
    axisDirX,
    axisDirY,
    bladePerpX: -ay / bLen,
    bladePerpY: ax / bLen,
    bladeOriginX: shade.axis ? shade.axis[0][0] : 0,
    bladeOriginY: shade.axis ? shade.axis[0][1] : 0,
    ridgeW: Math.max(0.5, bevelW * 0.3),
    halfT: Math.max(1, halfThickness / partScale),
  };
};

const setShapeNormal = (
  out: PixelScratch,
  s: PreparedShade,
  x: number,
  y: number,
  depth: number,
  r: number,
  gx: number,
  gy: number,
  spinePerp: number,
  hasSpine: boolean,
): number => {
  const { kind, bevelW } = s;
  if (s.form === 'cylinder' && s.hasAxis) {
    const rad = (s.axisDirX * gx + s.axisDirY * gy) * r;
    setNormal(out, s.axisDirX * rad, s.axisDirY * rad, Math.sqrt(Math.max(0.08, 1 - rad * rad)));
    return 0;
  }
  if (kind === 'metal' && (hasSpine || s.hasAxis)) {
    const px = s.hasPartSpace ? (x + 0.5 - s.partAtX) / s.partScale - 0.5 : x;
    const py = s.hasPartSpace ? (y + 0.5 - s.partAtY) / s.partScale - 0.5 : y;
    const perp = hasSpine
      ? spinePerp
      : (px + 0.5 - s.bladeOriginX) * s.bladePerpX + (py + 0.5 - s.bladeOriginY) * s.bladePerpY;
    const side = clamp(perp / s.ridgeW, -1, 1);
    setNormal(out, s.bladePerpX * side * 0.76, s.bladePerpY * side * 0.76, 0.65);
    return Math.exp(-((perp / s.ridgeW) ** 2)) * 0.48;
  }
  if (s.form === 'facet' || (kind === 'gem' && s.form !== 'bevel')) {
    if (r <= (kind === 'gem' ? 0.32 : 0.28)) {
      out.nx = 0;
      out.ny = 0;
      out.nz = 1;
      return 0;
    }
    const angle = (Math.round((Math.atan2(gy, gx) * 4) / Math.PI) * Math.PI) / 4;
    setNormal(out, Math.cos(angle), Math.sin(angle), 0.72);
    return 0;
  }
  if (s.form === 'bevel' || kind === 'emboss' || kind === 'frame') {
    const t = clamp01(depth / bevelW);
    let slope = kind === 'emboss' ? Math.cos(t * Math.PI * 0.5) : 1 - t;
    if (s.form === 'bevel' && s.hasAxis) {
      slope *= 1 - 0.4 * Math.abs(s.axisDirX * gx + s.axisDirY * gy);
    }
    setDomeNormal(out, gx, gy, slope * s.bevelScale);
    return 0;
  }
  const domeR =
    kind === 'metal' && s.form === 'flat' ? (1 - smoothstep01(clamp01(depth / bevelW))) * 0.82 : r;
  setDomeNormal(out, gx, gy, domeR);
  return 0;
};

const evaluateMaterialShadeInto = (
  out: PixelScratch,
  s: PreparedShade,
  x: number,
  y: number,
  sdfDist: number,
  gx: number,
  gy: number,
  spinePerp: number,
  hasSpine: boolean,
): void => {
  const depth = Math.max(0, -sdfDist / s.partScale);
  const { kind, bevelW } = s;
  if (kind === 'frame' && depth >= bevelW) {
    out.shadeTone = 2;
    out.specEnergy = 0;
    out.metallic = 0;
    return;
  }
  const r = kind === 'frame' ? 1 - depth / bevelW : clamp01(1 - depth / s.halfT);
  const isBlade = kind === 'metal' && (hasSpine || s.hasAxis);
  const extraTone =
    !isBlade && kind === 'frame' ? -Math.exp(-(((depth / bevelW - 0.82) / 0.14) ** 2)) * 0.5 : 0;
  const ridgeCatch = setShapeNormal(out, s, x, y, depth, r, gx, gy, spinePerp, hasSpine);
  const { nx, ny, nz } = out;
  const ndotl = nx * s.lightX + ny * s.lightY + nz * s.lightZ;
  const fresnel = s.fresnelWeight > 0 ? Math.pow(1 - nz, 1.8) * s.fresnelWeight : 0;
  out.shadeTone =
    s.contrast === 0
      ? 2
      : clamp(
          2 +
            (ndotl - s.lightZ) * s.contrast * 1.4 +
            (extraTone * 0.45 + fresnel * 0.4) * s.contrast,
          0,
          4,
        );
  out.metallic = s.metallic;
  if (s.specular <= 0 || ndotl <= 0) {
    out.specEnergy = 0;
    return;
  }
  const ndoth = Math.max(0, nx * s.halfX + ny * s.halfY + nz * s.halfZ);
  const specRaw =
    Math.max(Math.pow(ndoth, s.specPower), ridgeCatch * ndotl) + fresnel * ndotl * 0.35;
  out.specEnergy = clamp01(specRaw * s.specStrength * s.specular * 0.5);
};

const resolveGrainField = (grain: SpriteGrain): GrainFieldFn | null => {
  if (grain.mode === 'none' || grain.amount === 0) return null;
  let field = GRAIN_FIELDS.get(grain);
  if (!field) {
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
  }
  return field;
};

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
    const [target, pull] =
      c.h >= 40 && c.h < 115
        ? [46, 0.22]
        : c.h >= 115 && c.h < 185
          ? [195, 0.2]
          : c.h < 40 || c.h >= 330
            ? [350, 0.2]
            : [265, 0.18];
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

const sweepRowForward = (dist: Float32Array, nearest: Int32Array, w: number, y: number): void => {
  const row = y * w;
  const upRow = row - w;
  const hasUp = y > 0;
  for (let x = 0; x < w; x += 1) {
    const i = row + x;
    let best = dist[i]!;
    let bestIdx = nearest[i]!;
    if (x > 0 && dist[i - 1]! + 1 < best) {
      best = dist[i - 1]! + 1;
      bestIdx = nearest[i - 1]!;
    }
    if (hasUp) {
      const n = upRow + x;
      if (dist[n]! + 1 < best) {
        best = dist[n]! + 1;
        bestIdx = nearest[n]!;
      }
      if (x > 0 && dist[n - 1]! + Math.SQRT2 < best) {
        best = dist[n - 1]! + Math.SQRT2;
        bestIdx = nearest[n - 1]!;
      }
      if (x + 1 < w && dist[n + 1]! + Math.SQRT2 < best) {
        best = dist[n + 1]! + Math.SQRT2;
        bestIdx = nearest[n + 1]!;
      }
    }
    dist[i] = best;
    nearest[i] = bestIdx;
  }
};

const sweepRowBackward = (
  dist: Float32Array,
  nearest: Int32Array,
  w: number,
  h: number,
  y: number,
): void => {
  const row = y * w;
  const dnRow = row + w;
  const hasDn = y + 1 < h;
  for (let x = w - 1; x >= 0; x -= 1) {
    const i = row + x;
    let best = dist[i]!;
    let bestIdx = nearest[i]!;
    if (x + 1 < w && dist[i + 1]! + 1 < best) {
      best = dist[i + 1]! + 1;
      bestIdx = nearest[i + 1]!;
    }
    if (hasDn) {
      const n = dnRow + x;
      if (dist[n]! + 1 < best) {
        best = dist[n]! + 1;
        bestIdx = nearest[n]!;
      }
      if (x + 1 < w && dist[n + 1]! + Math.SQRT2 < best) {
        best = dist[n + 1]! + Math.SQRT2;
        bestIdx = nearest[n + 1]!;
      }
      if (x > 0 && dist[n - 1]! + Math.SQRT2 < best) {
        best = dist[n - 1]! + Math.SQRT2;
        bestIdx = nearest[n - 1]!;
      }
    }
    dist[i] = best;
    nearest[i] = bestIdx;
  }
};

const sweepDistancePass = (
  dist: Float32Array,
  nearest: Int32Array,
  w: number,
  h: number,
  forward: boolean,
): void => {
  if (forward) {
    for (let y = 0; y < h; y += 1) sweepRowForward(dist, nearest, w, y);
  } else {
    for (let y = h - 1; y >= 0; y -= 1) sweepRowBackward(dist, nearest, w, h, y);
  }
};

const applySmoothInnerRim = (
  canvas: StageCanvas,
  owner: SpritePixelEvidence | null,
  cache: OutlineColorCache,
): void => {
  const { rgba, width: w, height: h } = canvas;
  const rimBuf: number[] = [];
  for (let y = 1; y < h - 1; y += 1) {
    const row = y * w;
    for (let x = 1; x < w - 1; x += 1) {
      const i = row + x;
      const o = i * 4;
      const alpha = rgba[o + 3]! / 255;
      if (alpha < 0.72) continue;
      const upA = rgba[(i - w) * 4 + 3]! / 255;
      const leftA = rgba[(i - 1) * 4 + 3]! / 255;
      const dnA = rgba[(i + w) * 4 + 3]! / 255;
      const rtA = rgba[(i + 1) * 4 + 3]! / 255;
      if ((upA >= 0.6 && leftA >= 0.6) || dnA < 0.7 || rtA < 0.7) continue;
      const rgb24 = packRgb24(rgba[o]!, rgba[o + 1]!, rgba[o + 2]!);
      const c = getCachedOklch(cache, rgb24);
      if (c.l >= (upA < 0.4 && leftA < 0.4 ? 0.78 : 0.68)) continue;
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
      rimBuf.push(i, rgb[0], rgb[1], rgb[2], 0.72 * alpha);
    }
  }
  const ev = canvas.evidence;
  const ownerSlot = registerOwner(ev, owner);
  for (let k = 0; k < rimBuf.length; k += 5) {
    const idx = rimBuf[k]!;
    if (canvas.telemetry) {
      canvas.telemetry.hasRimHighlight = true;
    }
    if (ev) {
      ev.cellMatIdx[idx] = -2;
      ev.cellUsedPattern[idx] = 0;
    }
    blendPixelOver(rgba, idx, rimBuf[k + 1]!, rimBuf[k + 2]!, rimBuf[k + 3]!, rimBuf[k + 4]!);
    if (ev && ownerSlot >= 0) {
      ev.ownerIdx[idx] = ownerSlot;
      ev.matIdx[idx] = -1;
      ev.grainDelta[idx] = 0;
    }
  }
};

const outlineColor = (
  canvas: StageCanvas,
  layer: OutlineLayer,
  cache: OutlineColorCache,
  darkRgb: RgbTriple,
  srcIdx: number,
  x: number,
  y: number,
): RgbTriple => {
  if (canvas.stage === 'silhouette') return SILHOUETTE_RGB;
  if (layer.mode === 'dark') return darkRgb;
  const so = srcIdx * 4;
  const sx = srcIdx % canvas.width;
  return getCachedSelOutRgb(
    cache,
    canvas.rgba[so]!,
    canvas.rgba[so + 1]!,
    canvas.rgba[so + 2]!,
    x < sx || y < (srcIdx - sx) / canvas.width,
  );
};

const OUTLINE_THICKNESS = [0, 1.15, 1.65, 2.35] as const;
const DARK_OUTLINE_RGB: readonly RgbTriple[] = [
  [44, 41, 54],
  [58, 53, 68],
  [50, 46, 60],
  [44, 41, 54],
];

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
  const cache: OutlineColorCache = {
    strength: layer.strength,
    oklch: new Map(),
    selOut: new Map(),
    rim: new Map(),
  };
  const thickness = OUTLINE_THICKNESS[layer.strength]! + (w >= 128 ? 0.6 : 0);
  const darkRgb = DARK_OUTLINE_RGB[layer.strength]!;
  const ev = canvas.evidence;
  const ownerSlot = registerOwner(ev, owner);
  const { telemetry, baseTones } = canvas;
  for (let y = 0; y < h; y += 1) {
    const row = y * w;
    for (let x = 0; x < w; x += 1) {
      const i = row + x;
      const d = dist[i]!;
      const srcIdx = nearest[i]!;
      if (d <= 0 || d > thickness + 0.85 || srcIdx < 0) continue;
      const cov = clamp01(thickness + 0.35 - (d - (rgba[i * 4 + 3]! / 255) * 0.45));
      if (cov <= 0.01) continue;
      if (telemetry) telemetry.outlinePixels += 1;
      const rgb = outlineColor(canvas, layer, cache, darkRgb, srcIdx, x, y);
      blendPixelUnder(rgba, i, rgb[0], rgb[1], rgb[2], cov);
      if (ev) {
        if (ev.cellMatIdx[i] === -1) ev.cellMatIdx[i] = -2;
        if (ownerSlot >= 0 && ev.ownerIdx[i] === -1) {
          ev.ownerIdx[i] = ownerSlot;
          ev.matIdx[i] = -1;
          ev.baseTone[i] = NaN;
          ev.grainDelta[i] = 0;
        }
      } else if (baseTones && baseTones[i] === -2) baseTones[i] = -1;
    }
  }
  if (layer.inner_rim && canvas.stage === 'final') applySmoothInnerRim(canvas, owner, cache);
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

const rawShapeBounds = (shape: ShapeSpec, w: number, h: number): Bounds => {
  const centered = (cx: number, cy: number, rx: number, ry: number) =>
    rawBox(cx - rx, cy - ry, cx + rx, cy + ry, w, h);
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
    return centered(shape.cx, shape.cy, shape.rx + pad, shape.ry + pad);
  }
  if (shape.kind === 'badge') {
    const [rx, ry] = badgeHalfExtents(shape, RETAINED_SDF_CUTOFF);
    return centered(shape.cx, shape.cy, rx + 2, ry + 2);
  }
  if (shape.kind === 'ring' || shape.kind === 'arc') {
    const r = shape.radius + shape.thickness * 0.5 + 3;
    return centered(shape.cx, shape.cy, r, r);
  }
  if (shape.kind === 'star') {
    const r = shape.outer_r + shape.roundness + 3;
    return centered(shape.cx, shape.cy, r, r);
  }
  if (shape.kind === 'capsule' || shape.kind === 'line' || shape.kind === 'blade') {
    const pad =
      shape.kind === 'capsule'
        ? Math.max(shape.radius, shape.r2 ?? shape.radius) + 3
        : shape.kind === 'line'
          ? shape.thickness * 0.5 + 3
          : Math.max(shape.base_width, shape.tip_width) * 0.5 +
            Math.abs(shape.belly) +
            Math.abs(shape.curve) +
            4;
    return pointRangeBounds(
      [
        [shape.x1, shape.y1],
        [shape.x2, shape.y2],
      ],
      pad,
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
  const cx = x + 0.5;
  const cy = y + 0.5;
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
  const [cx0, cy0, cx1, cy1] = clamped;
  for (let y = cy0; y < cy1; y += 1) {
    const row = y * w;
    for (let x = cx0; x < cx1; x += 1) {
      const idx = row + x;
      if (!rasterizeSdfCell(sample, state, sdf, idx, x, y, opts)) continue;
      recordClip?.(idx, state.coverage[idx]!);
      if (x < minX) minX = x;
      if (y < minY) minY = y;
      if (x + 1 > maxX) maxX = x + 1;
      if (y + 1 > maxY) maxY = y + 1;
    }
  }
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
  ownerSlot: number,
  matId: number,
  usedPattern: boolean,
  idx: number,
  r: number,
  g: number,
  b: number,
  cellAlpha: number,
  baseTone: number,
  tone: number,
): void => {
  const { rgba, evidence, baseTones } = canvas;
  const silhouette = canvas.stage === 'silhouette';
  blendPixelOver(rgba, idx, r, g, b, silhouette && cellAlpha >= 0.5 ? 1 : cellAlpha);
  const hasOwner = evidence
    ? evidence.cellMatIdx[idx] !== -1
    : baseTones !== null && baseTones[idx] !== -2;
  if (!silhouette && cellAlpha < 0.25 && hasOwner) return;
  if (evidence) {
    evidence.cellMatIdx[idx] = matId;
    evidence.cellUsedPattern[idx] = usedPattern ? 1 : 0;
    evidence.ownerIdx[idx] = ownerSlot;
    evidence.matIdx[idx] = matId;
    evidence.baseTone[idx] = baseTone;
    evidence.grainDelta[idx] = tone - baseTone;
  }
  if (baseTones) baseTones[idx] = baseTone;
};

const commitOverlayCell = (
  ctx: PaintSdfCtx,
  idx: number,
  rawGrainDelta: number,
  matId: number,
  usedPattern: boolean,
  patLut: RampLut,
) => {
  const { pixel, canvases, baseLut, ownerSlot } = ctx;
  const isCrack = ctx.pattern?.spec.kind === 'crack';
  let lastTone = -1;
  let lr = 0;
  let lg = 0;
  let lb = 0;
  for (let i = 0; i < canvases.length; i += 1) {
    const cellAlpha = pixel.alphas[i]!;
    if (cellAlpha <= 0) continue;
    const c = canvases[i]!;
    const prev = c.evidence
      ? c.evidence.ownerIdx[idx]! >= 0 && !Number.isNaN(c.evidence.baseTone[idx]!)
        ? c.evidence.baseTone[idx]!
        : null
      : c.baseTones && c.baseTones[idx]! >= 0
        ? c.baseTones[idx]!
        : null;
    if (prev === 0 && !isCrack) continue;
    const base = clamp((prev ?? 2) + pixel.patToneDelta, 0, 4);
    const tone = c.shadeOnly ? base : clamp(base + rawGrainDelta, 0, 4);
    let r: number;
    let g: number;
    let b: number;
    if (c.silhouetteRgb) {
      r = c.silhouetteRgb[0];
      g = c.silhouetteRgb[1];
      b = c.silhouetteRgb[2];
    } else if (lastTone !== -1 && tone === lastTone) {
      r = lr;
      g = lg;
      b = lb;
    } else {
      resolvePixelRgbInto(pixel, baseLut, patLut, tone, pixel.patBlend, 0);
      lastTone = tone;
      r = lr = pixel.r;
      g = lg = pixel.g;
      b = lb = pixel.b;
    }
    writeCanvasPixel(c, ownerSlot, matId, usedPattern, idx, r, g, b, cellAlpha, base, tone);
  }
};

const commitShadedCell = (
  ctx: PaintSdfCtx,
  idx: number,
  baseTone: number,
  grainTone: number,
  matId: number,
  usedPattern: boolean,
  patLut: RampLut,
) => {
  const { pixel, canvases, baseLut, ownerSlot } = ctx;
  const { specEnergy, metallic, patBlend } = pixel;
  let shadeValid = false;
  let sr = 0;
  let sg = 0;
  let sb = 0;
  let grainValid = false;
  let gr = 0;
  let gg = 0;
  let gb = 0;
  const shareRgb = grainTone === baseTone && specEnergy === 0;
  for (let i = 0; i < canvases.length; i += 1) {
    const cellAlpha = pixel.alphas[i]!;
    if (cellAlpha <= 0) continue;
    const c = canvases[i]!;
    let r: number;
    let g: number;
    let b: number;
    if (c.silhouetteRgb) {
      r = c.silhouetteRgb[0];
      g = c.silhouetteRgb[1];
      b = c.silhouetteRgb[2];
    } else if (c.shadeOnly || shareRgb) {
      if (!shadeValid) {
        resolvePixelRgbInto(pixel, baseLut, patLut, baseTone, patBlend, 0);
        sr = pixel.r;
        sg = pixel.g;
        sb = pixel.b;
        shadeValid = true;
      }
      r = sr;
      g = sg;
      b = sb;
    } else {
      if (!grainValid) {
        resolvePixelRgbInto(pixel, baseLut, patLut, grainTone, patBlend, specEnergy, metallic);
        gr = pixel.r;
        gg = pixel.g;
        gb = pixel.b;
        grainValid = true;
      }
      r = gr;
      g = gg;
      b = gb;
    }
    writeCanvasPixel(
      c,
      ownerSlot,
      matId,
      usedPattern,
      idx,
      r,
      g,
      b,
      cellAlpha,
      baseTone,
      c.shadeOnly ? baseTone : grainTone,
    );
  }
};

const collectCoveredCanvases = (ctx: PaintSdfCtx, idx: number, cov: number): number => {
  let flags = 0;
  const baseAlpha = cov * ctx.layerAlpha;
  const alphas = ctx.pixel.alphas;
  const canvases = ctx.canvases;
  const clipOccupied = ctx.clip === 'occupied';
  for (let i = 0; i < canvases.length; i += 1) {
    const c = canvases[i]!;
    const a = baseAlpha * (clipOccupied ? c.rgba[idx * 4 + 3]! / 255 : 1);
    alphas[i] = a <= 1e-3 ? 0 : a;
    if (a <= 1e-3) continue;
    flags |= COVERED_BIT;
    if (c.silhouetteRgb === null || c.evidence !== null || c.baseTones !== null) flags |= SHADE_BIT;
    if (c.silhouetteRgb === null && !c.shadeOnly) flags |= GRAIN_BIT;
  }
  return flags;
};

const paintCell = (ctx: PaintSdfCtx, x: number, y: number, idx: number, flags: number): void => {
  const { pixel, region } = ctx;
  if (ctx.pattern) {
    evaluatePatternInto(pixel, ctx.pattern, x, y, x - ctx.bx0, y - ctx.by0, ctx.bw, ctx.bh);
  } else {
    setPatternOut(pixel, true, false, 0);
  }
  if (ctx.overlayOnly && !pixel.patActive) return;
  const usedPattern =
    pixel.patActive && ctx.pattern !== undefined && ctx.pattern.spec.kind !== 'solid';
  const matId = pixel.patIsAlt ? ctx.altMatId : ctx.baseMatId;
  const patLut = pixel.patIsAlt ? ctx.altLut : ctx.baseLut;
  let baseTone = 2;
  if (!ctx.overlayOnly) {
    if ((flags & SHADE_BIT) !== 0 && ctx.preparedShade !== null) {
      evaluateMaterialShadeInto(
        pixel,
        ctx.preparedShade,
        x,
        y,
        region.sdf[idx]!,
        region.gradX[idx]!,
        region.gradY[idx]!,
        region.spinePerp ? region.spinePerp[idx]! : 0,
        region.spineValid?.[idx] === 1,
      );
    } else {
      pixel.shadeTone = 2;
      pixel.specEnergy = 0;
      pixel.metallic = 0;
    }
    baseTone = clamp(pixel.shadeTone + pixel.patToneDelta, 0, 4);
  }
  const rawGrainDelta =
    (flags & GRAIN_BIT) !== 0 && !pixel.patIsMortar && ctx.grainField !== null
      ? (ctx.grainField((x + 0.5) / 64, (y + 0.5) / 64) - 0.5) * ctx.grainAmount * 0.28
      : 0;
  if (ctx.overlayOnly) {
    commitOverlayCell(ctx, idx, rawGrainDelta, matId, usedPattern, patLut);
  } else {
    commitShadedCell(
      ctx,
      idx,
      baseTone,
      clamp(baseTone + rawGrainDelta, 0, 4),
      matId,
      usedPattern,
      patLut,
    );
  }
};

const paintSdfRegion = (
  geo: GeometryState,
  canvases: readonly StageCanvas[],
  region: RasterizedSdf,
  opts: PaintSdfOptions,
): void => {
  const first = canvases[0]!;
  const [bx0, by0, bx1, by1] = region.bounds;
  const overlayOnly = opts.overlayOnly ?? false;
  const preparedShade =
    overlayOnly || isUnlitFlatShade(opts.shade)
      ? null
      : prepareShade(
          opts.shade,
          opts.partSpace,
          regionHalfThickness(region.sdf, region.width, region.height, region.bounds),
        );
  const baseLut = first.ramps.get(opts.materialId)!;
  const grainField = resolveGrainField(opts.grain);
  const ev = first.evidence!;
  const baseMatId = internMaterial(ev, opts.materialId);
  const altMaterial = opts.pattern?.altMaterial;
  const altMatId = altMaterial !== undefined ? internMaterial(ev, altMaterial) : baseMatId;
  const ownerSlot = registerOwner(ev, opts.owner);
  const ctx: PaintSdfCtx = {
    ...opts,
    canvases,
    width: first.width,
    baseLut,
    altLut: opts.pattern?.altLut ?? baseLut,
    altMaterial,
    baseMatId,
    altMatId,
    ownerSlot,
    grainField,
    grainAmount: opts.grain.amount,
    region,
    preparedShade,
    pixel: geo.pixel,
    overlayOnly,
    layerAlpha: opts.layerAlpha ?? 1,
    bx0,
    by0,
    bw: Math.max(1, bx1 - bx0),
    bh: Math.max(1, by1 - by0),
  };
  const coverage = region.coverage;
  const width = ctx.width;
  for (let y = by0; y < by1; y += 1) {
    const row = y * width;
    for (let x = bx0; x < bx1; x += 1) {
      const idx = row + x;
      const cov = coverage[idx]!;
      if (cov <= 1e-3) continue;
      const flags = collectCoveredCanvases(ctx, idx, cov);
      if ((flags & COVERED_BIT) === 0) continue;
      paintCell(ctx, x, y, idx, flags);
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
  let overlaps = false;
  outer: for (let y = top; y < bottom; y += 1) {
    for (let i = y * width + left; i < y * width + right; i += 1) {
      if (sdf[i]! < 0 && receiver[4 * i + 3]! > 0) {
        overlaps = true;
        break outer;
      }
    }
  }
  if (!overlaps) return;
  const stepLen = Math.hypot(lx, ly);
  const [wx0, wy0, wx1, wy1] = clampBounds(left - 3, top - 3, right + 3, bottom + 3, width, height);
  for (let y = wy0; y < wy1; y += 1) {
    const row = y * width;
    for (let x = wx0; x < wx1; x += 1) {
      const i = row + x;
      const d = sdf[i]!;
      const recA = receiver[i * 4 + 3]! / 255;
      const ux = x + lx;
      const uy = y + ly;
      if (d < 0 || d >= 3 || recA <= 0 || !inBounds(ux, uy, width, height)) continue;
      const align = clamp01((d - sdf[uy * width + ux]!) / stepLen);
      if (align <= 1e-3) continue;
      const vis = 1 - 0.36 * alpha * recA * align * Math.pow(1 - d / 3, 1.5);
      const o = i * 4;
      for (let k = 0; k < canvases.length; k += 1) {
        const c = canvases[k]!;
        if (c.stage === 'silhouette') continue;
        const rgba = c.rgba;
        rgba[o] = linearChannelToSrgb(toLinearByte(rgba[o]!) * vis) * 255;
        rgba[o + 1] = linearChannelToSrgb(toLinearByte(rgba[o + 1]!) * vis) * 255;
        rgba[o + 2] = linearChannelToSrgb(toLinearByte(rgba[o + 2]!) * vis) * 255;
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

const applyPaintLayer = (
  geo: GeometryState,
  canvases: readonly StageCanvas[],
  layer: Exclude<SpriteLayer, { readonly op: 'outline' | 'erase' }>,
  idx: number,
  clipField: Float32Array | null,
  owner: SpritePixelEvidence,
): void => {
  const altMaterial = layer.pattern ? patternAltMaterial(layer.pattern) : undefined;
  const baseLut = canvases[0]!.ramps.get(layer.material)!;
  const pattern: PreparedPattern | undefined = layer.pattern
    ? {
        spec: layer.pattern,
        w: geo.width,
        h: geo.height,
        wrap: geo.wrap,
        altMaterial,
        altLut:
          altMaterial !== undefined ? (canvases[0]!.ramps.get(altMaterial) ?? baseLut) : baseLut,
        sample: prepareField(layer.pattern, geo.width, geo.height),
      }
    : undefined;
  const retainSdf = (geo.lastClipConsumer.get(layer.id) ?? -1) > idx;
  if (layer.op === 'fill' || layer.op === 'pattern') {
    const isPattern = layer.op === 'pattern';
    const region = rasterizeFullCanvasSdf(
      geo,
      clipField,
      isPattern ? (layer.inset ?? 0) : 0,
      !isPattern && retainSdf,
    );
    if (!isPattern && retainSdf) geo.layerSdfs.set(layer.id, region.sdf);
    paintSdfRegion(geo, canvases, region, {
      materialId: layer.material,
      shade: FLAT_SHADE,
      grain: isPattern ? DISABLED_GRAIN : layer.grain,
      pattern,
      owner,
      overlayOnly: isPattern,
      layerAlpha: layer.alpha,
      clip: isPattern ? layer.clip : undefined,
    });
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
  paintSdfRegion(geo, canvases, region, {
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
  if (layer.op === 'erase') {
    const region = rasterizeSdfLayer(
      geo,
      (px, py) => evalShapeSdf(layer.shape, px, py, geo.width, geo.height, layer.mirror),
      shapeBounds(layer.shape, geo.width, geo.height, layer.mirror),
      { clipField, inset: layer.inset },
    );
    for (const c of canvases) {
      forEachBounds(region.bounds, c.width, (_x, _y, i) => {
        const cov = region.coverage[i]!;
        if (cov <= 1e-3) return;
        const o = i * 4;
        if (cov < 1) {
          c.rgba[o + 3] *= 1 - cov;
          return;
        }
        writeRgba(c.rgba, o, 0, 0, 0, 0);
        if (c.evidence) {
          c.evidence.cellMatIdx[i] = -1;
          c.evidence.cellUsedPattern[i] = 0;
          c.evidence.ownerIdx[i] = -1;
          c.evidence.matIdx[i] = -1;
          c.evidence.baseTone[i] = NaN;
          c.evidence.grainDelta[i] = 0;
        } else if (c.baseTones) c.baseTones[i] = -2;
      });
    }
  } else {
    applyPaintLayer(geo, canvases, layer, idx, clipField, owner);
  }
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
  ev: EvidenceBuffers,
): { evidence: (SpritePixelEvidence | null)[]; telemetry: SpriteAuthoringTelemetry } => {
  const [width, height] = doc.item.canvas;
  const total = width * height;
  const evidence: (SpritePixelEvidence | null)[] = Array(total).fill(null);
  const materials = new Set<string>();
  let opaquePixels = 0;
  let authoredPatternPixels = 0;
  for (let i = 0; i < total; i += 1) {
    if (!isVisibleSpriteAlphaByte(rgba[i * 4 + 3]!)) continue;
    opaquePixels += 1;
    const cellMat = ev.cellMatIdx[i]!;
    if (cellMat >= 0) {
      materials.add(ev.matNames[cellMat]!);
      if (ev.cellUsedPattern[i] === 1) authoredPatternPixels += 1;
    }
    const ownerSlot = ev.ownerIdx[i]!;
    if (ownerSlot >= 0) {
      const matId = ev.matIdx[i]!;
      const baseTone = ev.baseTone[i]!;
      evidence[i] = Object.freeze({
        ...ev.owners[ownerSlot]!,
        material: matId >= 0 ? ev.matNames[matId]! : null,
        baseTone: Number.isNaN(baseTone) ? null : baseTone,
        grainDelta: ev.grainDelta[i]!,
        protected: false,
      });
    }
  }
  return {
    evidence,
    telemetry: Object.freeze({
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
    }),
  };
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
    evidence: full
      ? {
          owners: [],
          ownerIdx: new Int32Array(total).fill(-1),
          matIdx: new Int32Array(total).fill(-1),
          baseTone: new Float64Array(total).fill(NaN),
          grainDelta: new Float64Array(total),
          cellMatIdx: new Int32Array(total).fill(-1),
          cellUsedPattern: new Uint8Array(total),
          matNames: [],
          matIds: new Map(),
        }
      : null,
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
    pixel: {
      patActive: true,
      patIsAlt: false,
      patToneDelta: 0,
      patBlend: -1,
      patIsMortar: false,
      shadeTone: 2,
      specEnergy: 0,
      metallic: 0,
      nx: 0,
      ny: 0,
      nz: 1,
      r: 0,
      g: 0,
      b: 0,
      br: 0,
      bg: 0,
      bb: 0,
      alphas: new Float64Array(canvases.length),
    },
    telemetry,
    defaultLight:
      firstLit && 'light' in firstLit.shade ? LIGHTS[firstLit.shade.light] : LIGHTS.top_left,
  };
  doc.item.layers.forEach((layer, idx) => applyLayer(geo, canvases, layer, idx));
  const raster = floatRgbaToCanonicalRaster(canvases[0]!.rgba, width, height);
  const rgba = canonicalRgbaBackingBuffer(raster.rgba) ?? raster.rgba.copy();
  const finished = finishTelemetry(telemetry, doc, rgba, canvases[0]!.evidence!);
  return {
    final: { raster, evidence: Object.freeze(finished.evidence), telemetry: finished.telemetry },
    stages: Object.freeze({
      silhouette: floatRgbaToCanonicalRaster(canvases[1]!.rgba, width, height),
      shade: floatRgbaToCanonicalRaster(canvases[2]!.rgba, width, height),
      grain: floatRgbaToCanonicalRaster(canvases[3]!.rgba, width, height),
    }),
  };
};
