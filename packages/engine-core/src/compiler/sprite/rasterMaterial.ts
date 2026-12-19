import { clamp, clamp01, smoothstep01 } from '@ashfox/internal-contracts';
import { hash2d } from '../../math/noise';
import {
  LIGHTS,
  type LitSpriteShade,
  type SpriteGrain,
  type SpriteMaterial,
  type SpritePatternSpec,
  type SpriteShade,
  type UnlitSpriteShade,
} from '../../project/sprite/contract';
import { linearChannelToSrgb } from '../../textures/colorSpace';
import { hexToRgb01, mixOklabHex } from '../../textures/oklch';
import { expandRampFive, generateHueShiftedRamp } from '../../textures/paletteRamp';
import { modelSurfaceField, surfaceKernels } from '../../textures/surface/surfaceField';
import { toLinearByte, wrapIndex } from '../rasterKernel';

type FiveToneRamp = readonly [string, string, string, string, string];
type ShadeModel = NonNullable<LitSpriteShade['model']>;
type ModelKind = 'dome' | 'metal' | 'gem' | 'emboss' | 'frame';
type PatternSampleFn = (x: number, y: number, out: PixelScratch) => void;
type GrainFieldFn = (u: number, v: number) => number;

const LUT_STEPS = 64;
const SPECULAR_LINEAR_CAP = 0.94;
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
export const FLAT_SHADE: SpriteShade = { form: 'flat' };

export interface RampLut {
  readonly stops: FiveToneRamp;
  readonly rgb: Uint8Array;
}

export interface PixelScratch {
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
  readonly alphas: Float64Array;
}

export interface PreparedPattern {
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

export const createPixelScratch = (stageCount: number): PixelScratch => ({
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
  alphas: new Float64Array(stageCount),
});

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
    materials.map(({ id, ramp }) => [
      id,
      buildRampLut(
        ramp.mode === 'explicit'
          ? ramp.colors.length === 5
            ? ramp.colors
            : expandRampFive(ramp.colors)
          : expandRampFive(generateHueShiftedRamp(ramp.base, ramp.preset)),
      ),
    ]),
  );

const sampleRampLutInto = (out: PixelScratch, lut: RampLut, tone: number): void => {
  const pos = (clamp(tone, 0, 4) / 4) * LUT_STEPS;
  const i0 = Math.min(LUT_STEPS - 1, Math.floor(pos));
  const f = pos - i0;
  const o0 = i0 * 3;
  const o1 = o0 + 3;
  const rgb = lut.rgb;
  out.r = rgb[o0]! + (rgb[o1]! - rgb[o0]!) * f;
  out.g = rgb[o0 + 1]! + (rgb[o1 + 1]! - rgb[o0 + 1]!) * f;
  out.b = rgb[o0 + 2]! + (rgb[o1 + 2]! - rgb[o0 + 2]!) * f;
};

export const resolvePixelRgbInto = (
  out: PixelScratch,
  baseLut: RampLut,
  patLut: RampLut,
  tone: number,
  blend: number,
  specEnergy: number,
  metallic = 0,
): void => {
  sampleRampLutInto(out, patLut, tone);
  const hasBlend = blend > 0 && blend < 1;
  if (!hasBlend && specEnergy <= 0) return;
  let l0 = toLinearByte(out.r);
  let l1 = toLinearByte(out.g);
  let l2 = toLinearByte(out.b);
  if (hasBlend) {
    sampleRampLutInto(out, baseLut, tone);
    const b0 = toLinearByte(out.r);
    const b1 = toLinearByte(out.g);
    const b2 = toLinearByte(out.b);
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
  if (p.kind === 'gradient' || p.kind === 'stripe' || p.kind === 'blotch' || p.kind === 'dither')
    return p.to_material;
  if (p.kind === 'voronoi') return p.edge_material;
  if (p.kind === 'crack') return p.crack_material;
  if (p.kind === 'plank' || p.kind === 'brick') return p.mortar_material;
  return undefined;
};

export const setPatternOut = (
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
    setPatternOut(out, blend > 0, blend > 0, 0, blend > 0 ? blend : -1);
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
    const isVoronoi = p.kind === 'voronoi';
    const scale = isVoronoi ? p.cells : Math.max(2, Math.round(Math.sqrt(p.count)));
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
  if (p.kind === 'voronoi' || p.kind === 'crack' || p.kind === 'plank' || p.kind === 'brick')
    return cellularField(p, w, h);
  return undefined;
};

export const preparePattern = (
  spec: SpritePatternSpec,
  w: number,
  h: number,
  wrap: boolean,
  ramps: ReadonlyMap<string, RampLut>,
  baseLut: RampLut,
): PreparedPattern => {
  const altMaterial = patternAltMaterial(spec);
  return {
    spec,
    w,
    h,
    wrap,
    altMaterial,
    altLut: altMaterial !== undefined ? (ramps.get(altMaterial) ?? baseLut) : baseLut,
    sample: prepareField(spec, w, h),
  };
};

export const evaluatePatternInto = (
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
  if (pattern.kind === 'solid') return setPatternOut(out, true, false, 0);
  const x = wrap ? wrapIndex(canvasX, w) : canvasX;
  const y = wrap ? wrapIndex(canvasY, h) : canvasY;
  if (pattern.kind === 'gradient') {
    const t = wrap
      ? gradientProgress(pattern.axis, x, y, w, h, true)
      : gradientProgress(pattern.axis, lx, ly, bw, bh, false);
    return evalGradientInto(out, pattern, x, y, t);
  }
  if (pattern.kind !== 'dither') return prepared.sample!(x, y, out);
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

export const isUnlitFlatShade = (shade: SpriteShade): shade is UnlitSpriteShade =>
  shade.form === 'flat' && (shade.model === undefined || shade.model === 'standard');

export const prepareShade = (
  shade: SpriteShade,
  partSpace: PartShadeSpace | undefined,
  halfThickness: number,
): PreparedShade | null => {
  if (isUnlitFlatShade(shade)) return null;
  const [ldx, ldy] = LIGHTS[shade.light];
  const lLen = Math.hypot(ldx * 0.85, ldy * 0.85, 0.72);
  const lightX = lLen > 1e-6 ? (ldx * 0.85) / lLen : 0;
  const lightY = lLen > 1e-6 ? (ldy * 0.85) / lLen : 0;
  const lightZ = lLen > 1e-6 ? 0.72 / lLen : 1;
  const hLen = Math.hypot(lightX, lightY, lightZ + 1);
  const halfX = hLen > 1e-6 ? lightX / hLen : 0;
  const halfY = hLen > 1e-6 ? lightY / hLen : 0;
  const halfZ = hLen > 1e-6 ? (lightZ + 1) / hLen : 1;
  const [kind, specPower, specStrength, metallic, fresnelWeight] =
    MODEL_PROPS[shade.model ?? 'standard'];
  const partScale = partSpace?.scale ?? 1;
  const bevelW = shade.bevel_width ?? (shade.form === 'bevel' && shade.model === undefined ? 3 : 4);
  let ax0 = 0;
  let ay0 = 0;
  let bx = 1;
  let by = -1;
  let axisDirX = 0;
  let axisDirY = 0;
  if (shade.axis) {
    const [a, b] = shade.axis;
    ax0 = a[0];
    ay0 = a[1];
    bx = b[0] - ax0;
    by = b[1] - ay0;
    const dx = shade.form === 'cylinder' ? -by : bx;
    const dy = shade.form === 'cylinder' ? bx : by;
    const aLen = Math.hypot(dx, dy);
    if (aLen > 1e-6) {
      axisDirX = dx / aLen;
      axisDirY = dy / aLen;
    }
  }
  const bLen = Math.max(1e-5, Math.hypot(bx, by));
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
    bladePerpX: -by / bLen,
    bladePerpY: bx / bLen,
    bladeOriginX: ax0,
    bladeOriginY: ay0,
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
    if (s.form === 'bevel' && s.hasAxis)
      slope *= 1 - 0.4 * Math.abs(s.axisDirX * gx + s.axisDirY * gy);
    setDomeNormal(out, gx, gy, slope * s.bevelScale);
    return 0;
  }
  const domeR =
    kind === 'metal' && s.form === 'flat' ? (1 - smoothstep01(clamp01(depth / bevelW))) * 0.82 : r;
  setDomeNormal(out, gx, gy, domeR);
  return 0;
};

export const evaluateMaterialShadeInto = (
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

export const resolveGrainField = (grain: SpriteGrain): GrainFieldFn | null => {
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
