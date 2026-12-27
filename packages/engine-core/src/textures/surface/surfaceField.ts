import { clamp01, lerp, smoothstep } from '@ashfox/internal-contracts';
import { hash2d } from '../../math/noise';
import type { RecordEntry } from '../../project/stdlib/records';
import { DEFAULT_ASHFOX_SETTINGS, type AshfoxBlockSettings } from '../../settings';
import { srgbFromHex, toLinear } from '../colorSpace';
import type { LinearTriple } from '../procedural/contract';
import { fract, mixRgb, periodicFbm2, periodicVoronoi2 } from '../procedural/noise';
import { compileStructuredMaterial, type MaterialContext } from './materials';
import {
  bindMaterialProfile,
  c4Fbm2,
  clampDryReflectance,
  clampDryRoughness,
  classifyMaterialSymmetry,
  evalVoronoiGrid,
  getRampMeta,
  getVoronoiGrid,
  isDryNonmetal,
  microSignalHeightDelta,
  quantizeRgb,
  resolveCanonicalMaterialId,
  sampleMicroRelief,
  sampleRamp,
  type BoundMaterialProfile,
  type MaterialSample,
  type VoronoiOut,
} from './materials/shared';

type Recipe = RecordEntry<'surface_texture'>['value'];
type RawLayer = Recipe['layers'][number];
export type Layer = Omit<RawLayer, 'bevel' | 'fracture_density' | 'nails'> &
  Partial<Pick<RawLayer, 'bevel' | 'fracture_density' | 'nails'>>;
type RecipeInput = Omit<Recipe, 'layers' | 'source' | 'maps'> & {
  readonly layers: readonly Layer[];
};
export type Texture = RecipeInput | RecordEntry<'leaf_cluster'>['value'];
type Field = (u: number, v: number) => number;
type KernelLayer = Pick<Layer, 'scale' | 'octaves' | 'phase' | 'pattern' | 'joint_depth'> & {
  jitter?: number;
  rows?: number;
  stagger?: number;
  lip?: number;
  amplitude?: number;
  border?: number;
  recess?: number;
  bevel?: number;
  fracture_density?: number;
  nails?: boolean;
};
type Kernel = (layer: KernelLayer, seed: number, width: number) => Field;

const wave = (phase: number) => 0.5 + 0.5 * Math.cos(phase * Math.PI * 2);
const edge = (x: number) => Math.abs(fract(x + 0.5) - 0.5);
const wrapIdx = (value: number, mod: number) => ((value % mod) + mod) % mod;
const joints2 = (x: number, y: number, widthX: number, widthY: number, depth: number) =>
  0.5 -
  depth *
    (1 -
      smoothstep(
        0,
        1,
        Math.min(edge(x) / Math.max(1e-4, widthX), edge(y) / Math.max(1e-4, widthY)),
      ));
const jointFaceMask = (x: number, y: number, widthX: number, widthY: number) =>
  smoothstep(0, 1, Math.min(edge(x) / Math.max(1e-4, widthX), edge(y) / Math.max(1e-4, widthY)));

const overhangLipY = (u: number, lip: number, amplitude: number, seed: number): number => {
  const fu = fract(u);
  const p1 = (seed % 97) * 0.0647;
  const p2 = ((seed * 3) % 89) * 0.0706;
  const p3 = ((seed * 7) % 73) * 0.0861;
  const waveSum =
    0.52 * Math.sin(fu * Math.PI * 2 * 3 + p1) +
    0.3 * Math.sin(fu * Math.PI * 2 * 5 + p2) +
    0.18 * Math.sin(fu * Math.PI * 2 * 9 + p3);
  const jitter = (periodicFbm2(fu, 0.25, 12, 2, 2, seed + 211) - 0.5) * 0.7;
  const offset = Math.max(-1, Math.min(1, waveSum * 0.72 + jitter * 0.45));
  return lip + amplitude * offset;
};

const sampleMicroFracture = (
  u: number,
  v: number,
  scale: number,
  density: number,
  depth: number,
  width: number,
  seed: number,
): number => {
  const warpX =
    (periodicFbm2(u, v, Math.max(2, scale), Math.max(2, scale), 2, seed + 31) - 0.5) * 0.06;
  const warpY =
    (periodicFbm2(u, v, Math.max(2, scale), Math.max(2, scale), 2, seed + 67) - 0.5) * 0.06;
  const wu = fract(u + warpX);
  const wv = fract(v + warpY);
  const primary = periodicVoronoi2(wu, wv, scale, scale, 0.9, seed);
  const crack1 = 1 - smoothstep(0, Math.max(0.003, width * 1.1), primary.edge);
  const secondaryScale = scale * 2;
  const secondary = periodicVoronoi2(wu, wv, secondaryScale, secondaryScale, 0.92, seed + 157);
  const branchMask = smoothstep(1 - clamp01(density), 1, primary.cellHash2);
  const crack2 =
    branchMask * (1 - smoothstep(0, Math.max(0.002, width * 0.75), secondary.edge)) * 0.65;
  const crack = Math.max(crack1, crack2);
  return clamp01(0.5 - crack * depth * 0.68);
};

export const surfaceKernels: Record<
  Exclude<
    Layer['kernel'],
    'plank_grain' | 'masonry_bevel' | 'bevel_frame' | 'turf' | 'overhang' | 'ripples'
  >,
  Kernel
> = {
  fbm:
    ({ scale: s, octaves }, seed) =>
    (u, v) =>
      periodicFbm2(u, v, s, s, octaves, seed),
  voronoi:
    ({ scale: s }, seed) =>
    (u, v) =>
      1 - clamp01(periodicVoronoi2(u, v, s, s, 0.85, seed).f1),
  cracks:
    ({ scale: s, joint_depth: depth, jitter = 0.85 }, seed, w) =>
    (u, v) =>
      0.5 - depth * (1 - smoothstep(0, w, periodicVoronoi2(u, v, s, s, jitter, seed).edge)),
  planks: ({ scale: s, joint_depth: depth }, seed, w) => {
    const rowMod = Math.max(1, Math.round(s));
    const widthX = w / s;
    return (u, v) => {
      const rowIdx = wrapIdx(Math.floor(v * s + 0.5), rowMod);
      const x = u + 0.25 + 0.5 * (rowIdx % 2);
      const y = v * s + 0.5;
      const base = joints2(x, y, widthX, w, depth);
      const face = jointFaceMask(x, y, widthX, w);
      const plankShift =
        depth > 0 ? (hash2d(Math.floor(x + 0.5), rowIdx, seed + 59) - 0.5) * 0.18 * face : 0;
      const grain = (depth > 0 ? 0.18 : 0.3) * (periodicFbm2(u, v, 2, s * 6, 2, seed) - 0.5);
      return clamp01(base + plankShift * Math.min(1, depth * 2) + grain);
    };
  },
  bricks: ({ scale: s, joint_depth: depth, rows = 2 * s, stagger = 0.5 }, seed, w) => {
    const colMod = Math.max(1, Math.round(s));
    const rowMod = Math.max(1, Math.round(rows));
    const widthX = w * (s / rows);
    const widthY = w;
    return (u, v) => {
      const rowIdx = wrapIdx(Math.floor(v * rows + 0.5), rowMod);
      const x = u * s + 0.25 + stagger * (rowIdx % 2);
      const y = v * rows + 0.5;
      const colIdx = wrapIdx(Math.floor(x + 0.5), colMod);
      const base = joints2(x, y, widthX, widthY, depth);
      const face = jointFaceMask(x, y, widthX, widthY);
      const shift = depth > 0 ? (hash2d(colIdx, rowIdx, seed + 41) - 0.5) * 0.14 * face : 0;
      return clamp01(base + shift * Math.min(1, depth * 2));
    };
  },
  tiles:
    ({ scale: s, joint_depth: depth }, _seed, w) =>
    (u, v) =>
      joints2(u * s + 0.5, v * s + 0.5, w, w, depth),
  strata:
    ({ scale: s }, seed) =>
    (u, v) =>
      wave(v * s + periodicFbm2(u, v, 3, 2, 3, seed)),
  speckle:
    ({ scale: s }, seed) =>
    (u, v) =>
      periodicFbm2(u, v, s, s, 1, seed),
  bark:
    ({ scale: s }, seed) =>
    (u, v) => {
      const plates = periodicVoronoi2(u, v, s * 2, s, 0.78, seed);
      const groove = smoothstep(0.018, 0.09 + plates.cellHash * 0.08, plates.edge);
      const knot = Math.hypot(edge(u + (seed % 17) / 17) * 10, edge(v + (seed % 13) / 13) * 5);
      const collar = 1 - smoothstep(0.1, 0.34, Math.abs(knot - 0.84));
      const fibers = periodicFbm2(u, v, s * 6, s, 3, seed);
      return fibers * (0.7 + 0.3 * groove) * (1 - 0.58 * collar) * smoothstep(0.18, 0.56, knot);
    },
  fibers:
    ({ scale: s }, seed) =>
    (u, v) =>
      periodicFbm2(u, v, s * 6, s, 3, seed),
  stripes:
    ({ scale: s, pattern, phase }, _seed, w) =>
    (u, v) => {
      if (pattern === 'dashed' && Math.abs(v - 0.5) > 0.32) return 0.5;
      const radius = Math.hypot(u - 0.5, v - 0.5);
      if (pattern === 'rings' && radius > 0.46) return 0.5;
      const coord = pattern === 'rings' ? radius : pattern === 'horizontal' ? v : u;
      return edge(coord * s + 0.5 + phase) < w * 0.5 ? 1 : 0.5;
    },
  blotch:
    ({ scale: s }, seed) =>
    (u, v) =>
      smoothstep(0.3, 0.7, periodicFbm2(u, v, s, s, 3, seed)),
  micro_fracture:
    ({ scale: s, fracture_density = 0.35, joint_depth: depth }, seed, w) =>
    (u, v) =>
      sampleMicroFracture(u, v, Math.max(1, Math.round(s)), fracture_density, depth, w, seed),
};

// Ease high-frequency displacements into the periodic boundary. Match the
// identity and its first derivative at the end of the four-texel transition.
const wrapCoordinate = (value: number, span: number) => {
  const t = fract(value);
  const d = Math.min(t, 1 - t);
  if (d >= span) return t;
  const eased = d * (d / span) * (2 - d / span);
  return t < 0.5 ? eased : 1 - eased;
};

const NOISE_KERNELS: ReadonlySet<Layer['kernel']> = new Set(['fbm', 'speckle', 'blotch', 'fibers']);
const EXACT_PERIODIC_KERNELS: ReadonlySet<Layer['kernel']> = new Set([
  'turf',
  'overhang',
  'bevel_frame',
  'bricks',
  'planks',
  'tiles',
  'masonry_bevel',
  'micro_fracture',
  'plank_grain',
]);
const INTEGER_PERIODIC_KERNELS: ReadonlySet<Layer['kernel']> = new Set([
  'fbm',
  'speckle',
  'blotch',
  'fibers',
  'voronoi',
  'cracks',
  'bark',
  'strata',
  'ripples',
]);
const isPeriodicLayer = (layer: Layer): boolean => {
  if (EXACT_PERIODIC_KERNELS.has(layer.kernel)) return true;
  if (INTEGER_PERIODIC_KERNELS.has(layer.kernel)) return Number.isInteger(layer.scale);
  if (layer.kernel === 'stripes') {
    return layer.pattern !== 'dashed' && layer.pattern !== 'rings' && Number.isInteger(layer.scale);
  }
  return false;
};

const assertUnitOpt = (name: string, field: string, value: number | undefined): void => {
  if (value !== undefined && (!Number.isFinite(value) || value < 0 || value > 1))
    throw new RangeError(`${name} requires finite ${field} in [0, 1]`);
};

const assertOpenRange = (
  name: string,
  field: string,
  value: number | undefined,
  max: number,
): void => {
  if (value !== undefined && (!Number.isFinite(value) || value <= 0 || value >= max))
    throw new RangeError(`${name} requires finite ${field} strictly between 0 and ${max}`);
};

const assertPosOpt = (name: string, field: string, value: number | undefined): void => {
  if (value !== undefined && (!Number.isFinite(value) || value <= 0))
    throw new RangeError(`${name} requires positive finite ${field}`);
};

const validateLayer = (layer: Layer): void => {
  assertPosOpt(layer.kernel, 'scale', layer.scale);
  if (!Number.isFinite(layer.width) || layer.width < 0)
    throw new RangeError(`${layer.kernel} requires non-negative finite width`);
  if (!Number.isFinite(layer.amount) || layer.amount < 0 || layer.amount > 1)
    throw new RangeError(`${layer.kernel} requires finite amount in [0, 1]`);
  if (layer.kernel === 'bricks' || layer.kernel === 'masonry_bevel') {
    assertPosOpt(layer.kernel, 'rows', layer.rows);
    if (layer.kernel === 'masonry_bevel')
      assertOpenRange('masonry_bevel', 'bevel', layer.bevel, 0.45);
  }
  if (layer.kernel === 'micro_fracture') {
    assertUnitOpt('micro_fracture', 'fracture_density', layer.fracture_density);
  }
  if (layer.kernel === 'bevel_frame') assertOpenRange('bevel_frame', 'border', layer.border, 0.5);
  if (layer.kernel === 'overhang') {
    if (layer.amplitude < 0 || layer.amplitude >= layer.lip)
      throw new RangeError('overhang requires 0 <= amplitude < lip');
    if (!layer.under_ramp || layer.under_ramp.length < 2)
      throw new RangeError('overhang requires under_ramp with at least two colours');
    if (!layer.under_roughness) throw new RangeError('overhang requires under_roughness');
  }
};

const SUBSTRATE_LAYER_BASE = {
  rows: undefined,
  octaves: 3,
  phase: 0,
  pattern: 'vertical',
  joint_depth: 0.5,
  stagger: 0.5,
  lip: 0.22,
  amplitude: 0.08,
  under_ramp: undefined,
  under_roughness: undefined,
  under_seed: undefined,
  under_contrast: 1.35,
  border: 0.14,
  recess: 0.42,
  bevel: 0.08,
  fracture_density: 0.35,
  nails: true,
} as const;

const SUBSTRATE_LAYERS: readonly Layer[] = [
  { ...SUBSTRATE_LAYER_BASE, kernel: 'speckle', scale: 48, width: 2, amount: 0.65 },
  { ...SUBSTRATE_LAYER_BASE, kernel: 'fbm', scale: 25, width: 1, amount: 0.35 },
];

const kernelVorOut: VoronoiOut = { f1Sq: 0, f2Sq: 0, f1: 0, edge: 0, cellHash: 0, cellHash2: 0 };

const buildC4LayerField = (layer: Layer, layerSeed: number, w: number): Field | null => {
  if (layer.kernel === 'fbm') return (u, v) => c4Fbm2(u, v, layer.scale, layer.octaves, layerSeed);
  if (layer.kernel === 'speckle') return (u, v) => c4Fbm2(u, v, layer.scale, 1, layerSeed);
  if (layer.kernel === 'blotch')
    return (u, v) => smoothstep(0.3, 0.7, c4Fbm2(u, v, layer.scale, 3, layerSeed));
  if (layer.kernel === 'voronoi') {
    const grid = getVoronoiGrid(layer.scale, layer.scale, 0.85, layerSeed, true);
    return (u, v) => {
      evalVoronoiGrid(u, v, grid, kernelVorOut, true);
      return 1 - clamp01(kernelVorOut.f1);
    };
  }
  if (layer.kernel === 'cracks') {
    const grid = getVoronoiGrid(layer.scale, layer.scale, 0.85, layerSeed, true);
    const depth = layer.joint_depth;
    return (u, v) => {
      evalVoronoiGrid(u, v, grid, kernelVorOut, false);
      return 0.5 - depth * (1 - smoothstep(0, w, kernelVorOut.edge));
    };
  }
  if (layer.kernel !== 'micro_fracture') return null;
  const s = Math.max(1, Math.round(layer.scale));
  const density = layer.fracture_density ?? 0.35;
  const depth = layer.joint_depth;
  const g1 = getVoronoiGrid(s, s, 0.9, layerSeed, true);
  const g2 = getVoronoiGrid(s * 2, s * 2, 0.92, layerSeed + 157, true);
  return (u, v) => {
    evalVoronoiGrid(u, v, g1, kernelVorOut, false);
    const crack1 = 1 - smoothstep(0, Math.max(0.003, w * 1.1), kernelVorOut.edge);
    const branchMask = smoothstep(1 - clamp01(density), 1, kernelVorOut.cellHash2);
    evalVoronoiGrid(u, v, g2, kernelVorOut, false);
    const crack2 =
      branchMask * (1 - smoothstep(0, Math.max(0.002, w * 0.75), kernelVorOut.edge)) * 0.65;
    return clamp01(0.5 - Math.max(crack1, crack2) * depth * 0.68);
  };
};

const weightedField = (
  layers: readonly Layer[],
  indices: readonly number[],
  seed: number,
  size: number,
  noiseScale: number,
  c4 = false,
): Field => {
  const entries = indices.map((idx) => {
    const layer = layers[idx]!;
    const kernel = layer.kernel;
    if (!(kernel in surfaceKernels))
      throw new RangeError(`Cannot combine multiple structural patterns including ${kernel}`);
    const unitScale = kernel === 'bricks' ? (layer.rows ?? 2 * layer.scale) : layer.scale;
    const w = (layer.width * unitScale) / size;
    const layerSeed = seed + idx * 103;
    const field =
      (c4 ? buildC4LayerField(layer, layerSeed, w) : null) ??
      surfaceKernels[kernel as keyof typeof surfaceKernels](layer, layerSeed, w);
    return {
      weight: layer.amount,
      isNoise: NOISE_KERNELS.has(layer.kernel),
      isExact: isPeriodicLayer(layer),
      field,
    };
  });
  const total = entries.reduce((sum, entry) => sum + entry.weight, 0);
  const needsWrap = entries.some((entry) => !entry.isExact);
  if (entries.length === 1 && !needsWrap && noiseScale === 1) {
    const field = entries[0]!.field;
    return (u, v) => field(u - Math.floor(u), v - Math.floor(v));
  }
  const span = Math.min(0.125, 4 / size);
  return (u, v) => {
    const rx = fract(u);
    const ry = fract(v);
    const wx = needsWrap ? wrapCoordinate(u, span) : rx;
    const wy = needsWrap ? wrapCoordinate(v, span) : ry;
    let height = 0;
    for (const entry of entries) {
      const raw = entry.isExact ? entry.field(rx, ry) : entry.field(wx, wy);
      const val = noiseScale !== 1 && entry.isNoise ? 0.5 + (raw - 0.5) * noiseScale : raw;
      height += entry.weight * val;
    }
    return height / total;
  };
};

// Exact midpoint contrast inside the linear core, C1 shoulder past 0.45 so deep
// grooves and rounded crowns keep smooth normals instead of clipping flat.
const applyHeightContrast = (height: number, contrast: number): number => {
  const d = (height - 0.5) * contrast;
  const a = Math.abs(d);
  if (a <= 0.45) return 0.5 + d;
  return 0.5 + Math.sign(d) * (0.45 + 0.045 * Math.tanh((a - 0.45) / 0.045));
};

interface SurfaceControls {
  readonly profile: BoundMaterialProfile;
  readonly contrast: number;
  readonly roughBase: number;
  readonly roughFromHeight: number;
  readonly rgbMid: LinearTriple | undefined;
  readonly contrastScale: number;
  readonly quantizeSteps: number;
  readonly clampDryRoughness?: boolean;
  readonly clampDryRgb?: boolean;
}

const scaleRgbContrast = (
  rgb: LinearTriple,
  midRgb: LinearTriple,
  contrastScale: number,
  quantizeSteps: number,
): LinearTriple =>
  quantizeRgb(
    [
      clamp01(midRgb[0] + (rgb[0] - midRgb[0]) * contrastScale),
      clamp01(midRgb[1] + (rgb[1] - midRgb[1]) * contrastScale),
      clamp01(midRgb[2] + (rgb[2] - midRgb[2]) * contrastScale),
    ],
    quantizeSteps,
  );

const applySurfaceControls = (sample: MaterialSample, c: SurfaceControls): MaterialSample => {
  const height = applyHeightContrast(sample.height, c.contrast);
  const rawRgb = c.rgbMid
    ? scaleRgbContrast(sample.rgb, c.rgbMid, c.contrastScale, c.quantizeSteps)
    : sample.rgb;
  const rgb = c.clampDryRgb ? clampDryReflectance(rawRgb) : rawRgb;
  const ref = c.profile.roughness;
  const ratio = c.profile.relief.policy === 'none' || ref <= 0 ? 1 : sample.roughness / ref;
  const scaledR = clamp01((c.roughBase + height * c.roughFromHeight) * ratio);
  const roughness = c.clampDryRoughness ? clampDryRoughness(scaledR) : scaledR;
  return { height, rgb, roughness };
};

const compileStructuredWithControls = (
  layers: readonly Layer[],
  ctx: MaterialContext,
  totalWeight: number,
  controls: SurfaceControls,
): ((u: number, v: number) => MaterialSample) | undefined => {
  const compiled = compileStructuredMaterial(layers, ctx);
  if (!compiled) return undefined;
  if (compiled.residualIndices.length === 0) {
    return (u, v) => applySurfaceControls(compiled.sample(u, v), controls);
  }
  const residualWeight = compiled.residualIndices.reduce((sum, i) => sum + layers[i]!.amount, 0);
  const blend = residualWeight / totalWeight;
  const { c4 } = compiled;
  const residualField = weightedField(
    layers,
    compiled.residualIndices,
    ctx.seed,
    ctx.size,
    ctx.noiseScale,
    c4,
  );
  return (u, v) => {
    const delta = (residualField(u, v) - 0.5) * blend;
    return applySurfaceControls(compiled.sample(u, v, delta), controls);
  };
};

interface OverhangOutputPolicy {
  readonly contrastScale: number;
  readonly quantizeSteps: number;
  readonly turfMidRgb: LinearTriple | undefined;
  readonly underMidRgb: LinearTriple | undefined;
  readonly turfDryRgb: boolean;
  readonly soilDryRgb: boolean;
}

const resolveOverhangRgb = (
  rgb: LinearTriple,
  midRgb: LinearTriple | undefined,
  clampDry: boolean,
  policy: OverhangOutputPolicy,
): LinearTriple => {
  const out = midRgb
    ? scaleRgbContrast(rgb, midRgb, policy.contrastScale, policy.quantizeSteps)
    : rgb;
  return clampDry ? clampDryReflectance(out) : out;
};

const resolveOverhangHeight = (height: number, contrastScale: number): number =>
  contrastScale === 1 ? height : clamp01(0.5 + (height - 0.5) * contrastScale);

const buildOverhangSampler = (
  layers: readonly Layer[],
  overhangIdx: number,
  recipe: RecipeInput,
  baseCtx: MaterialContext,
  contrastScale: number,
) => {
  const { colors, quantizeSteps } = baseCtx;
  const overhangLayer = layers[overhangIdx]!;
  const overhangSeed = recipe.seed + overhangIdx * 103;
  const isNeutral = getRampMeta(colors).isNeutralMultiplier;
  const turfDryRough = isDryNonmetal(recipe.metallic, recipe.roughness.base);
  const turfProfile = bindMaterialProfile('terrain_meadow');
  const turfCtx: MaterialContext = { ...baseCtx, profile: turfProfile };
  const turfControls: SurfaceControls = {
    profile: turfProfile,
    contrast: recipe.contrast,
    roughBase: recipe.roughness.base,
    roughFromHeight: recipe.roughness.from_height,
    rgbMid: undefined,
    contrastScale: 1,
    quantizeSteps,
    clampDryRoughness: turfDryRough,
  };
  const top = layers.filter((_, i) => i !== overhangIdx);
  if (!top.some((l) => l.kernel === 'turf'))
    top.unshift({ ...overhangLayer, kernel: 'turf', width: 2 });
  const sampleTurf = compileStructuredWithControls(
    top,
    turfCtx,
    top.reduce((sum, l) => sum + l.amount, 0),
    turfControls,
  )!;
  const underRamp = overhangLayer.under_ramp!.map((c) => toLinear(srgbFromHex(c)));
  const underRough = overhangLayer.under_roughness!;
  const underNeutral = getRampMeta(underRamp).isNeutralMultiplier;
  const soilDryRough = isDryNonmetal(recipe.metallic, underRough.base);
  const soilProfile = bindMaterialProfile('terrain_soil');
  const outPolicy: OverhangOutputPolicy = {
    contrastScale,
    quantizeSteps,
    turfMidRgb: contrastScale !== 1 ? sampleRamp(colors, 0.5, quantizeSteps) : undefined,
    underMidRgb: contrastScale !== 1 ? sampleRamp(underRamp, 0.5, quantizeSteps) : undefined,
    turfDryRgb: turfDryRough && !isNeutral,
    soilDryRgb: soilDryRough && !underNeutral,
  };
  const underCtx: MaterialContext = {
    ...baseCtx,
    colors: underRamp,
    seed: overhangLayer.under_seed ?? recipe.seed + 307,
    reliefDepthM: 0.02,
    profile: soilProfile,
  };
  const soilSample = compileStructuredWithControls(SUBSTRATE_LAYERS, underCtx, 1, {
    profile: soilProfile,
    contrast: overhangLayer.under_contrast,
    roughBase: underRough.base,
    roughFromHeight: underRough.from_height,
    rgbMid: undefined,
    contrastScale: 1,
    quantizeSteps,
    clampDryRoughness: soilDryRough,
  })!;
  const lipCache = new Map<number, number>();
  return (u: number, v: number, size: number = recipe.size) => {
    const fu = fract(u);
    let lipY = lipCache.get(fu);
    if (lipY === undefined) {
      lipY = overhangLipY(fu, overhangLayer.lip, overhangLayer.amplitude, overhangSeed);
      if (lipCache.size < 1024) lipCache.set(fu, lipY);
    }
    const feather = 1.25 / Math.max(1, size);
    const mask = 1 - smoothstep(lipY - feather, lipY + feather, v);
    if (mask >= 1) {
      const turfPbr = sampleTurf(u, v);
      const lipCurl = 0.08 * smoothstep(Math.max(0, lipY - 0.05), lipY, v);
      const turfOutH = Math.min(0.96, 0.44 + 0.48 * clamp01(turfPbr.height + lipCurl));
      return {
        height: resolveOverhangHeight(turfOutH, contrastScale),
        rgb: resolveOverhangRgb(turfPbr.rgb, outPolicy.turfMidRgb, outPolicy.turfDryRgb, outPolicy),
        roughness: turfPbr.roughness,
      };
    }
    const soil = soilSample(u, v);
    const distBelow = v - lipY;
    const lipShadow = distBelow > 0 ? Math.max(0, 1 - distBelow / 0.06) : 0;
    const dirtOutH = Math.max(0.02, soil.height * 0.46 - 0.08 * lipShadow);
    const shade = 1 - 0.08 * lipShadow;
    const dirtRgb: LinearTriple =
      shade === 1 ? soil.rgb : [soil.rgb[0] * shade, soil.rgb[1] * shade, soil.rgb[2] * shade];
    const soilRgb = resolveOverhangRgb(
      dirtRgb,
      outPolicy.underMidRgb,
      outPolicy.soilDryRgb,
      outPolicy,
    );
    if (mask <= 0) {
      return {
        height: resolveOverhangHeight(dirtOutH, contrastScale),
        rgb: soilRgb,
        roughness: soil.roughness,
      };
    }
    const turfPbr = sampleTurf(u, v);
    const lipCurl = 0.08 * smoothstep(Math.max(0, lipY - 0.05), lipY, v);
    const turfOutH = Math.min(0.96, 0.44 + 0.48 * clamp01(turfPbr.height + lipCurl));
    const turfRgb = resolveOverhangRgb(
      turfPbr.rgb,
      outPolicy.turfMidRgb,
      outPolicy.turfDryRgb,
      outPolicy,
    );
    return {
      height: resolveOverhangHeight(clamp01(lerp(dirtOutH, turfOutH, mask)), contrastScale),
      rgb: mixRgb(soilRgb, turfRgb, mask),
      roughness: clamp01(lerp(soil.roughness, turfPbr.roughness, mask)),
    };
  };
};

export const surfaceSampler = (
  recipe: RecipeInput,
  blocks: AshfoxBlockSettings = DEFAULT_ASHFOX_SETTINGS.blocks,
  targetSize?: number,
  surfaceMaterial?: string,
  masonryCap = false,
) => {
  for (const layer of recipe.layers) validateLayer(layer);
  const overhangCount = recipe.layers.filter((layer) => layer.kernel === 'overhang').length;
  if (overhangCount > 1) throw new RangeError('overhang cannot be composed recursively');

  const layers = recipe.layers.filter((layer) => layer.amount > 0);
  const totalWeight = layers.reduce((sum, layer) => sum + layer.amount, 0);
  if (!Number.isFinite(totalWeight) || totalWeight <= 0)
    throw new RangeError('surface_texture requires a positive total layer weight');

  const colors = recipe.ramp.map((c) => toLinear(srgbFromHex(c)));
  const { base, from_height } = recipe.roughness;
  const defaults = DEFAULT_ASHFOX_SETTINGS.blocks;
  const quantizeSteps = blocks.maxColors === defaults.maxColors ? 0 : blocks.maxColors - 1;
  const noiseScale =
    blocks.noiseStrength === defaults.noiseStrength
      ? 1
      : blocks.noiseStrength / defaults.noiseStrength;
  const contrastScale =
    blocks.groundContrastMax === defaults.groundContrastMax
      ? 1
      : blocks.groundContrastMax / defaults.groundContrastMax;
  const effectiveSize = targetSize ?? recipe.size;
  const overhangIdx = layers.findIndex((layer) => layer.kernel === 'overhang');
  const profile = bindMaterialProfile(
    overhangIdx >= 0
      ? 'terrain_meadow'
      : resolveCanonicalMaterialId(layers, colors, recipe.metallic, surfaceMaterial),
  );
  const baseCtx: MaterialContext = {
    colors,
    seed: recipe.seed,
    size: effectiveSize,
    quantizeSteps,
    noiseScale,
    surfaceMaterial,
    masonryCap,
    reliefDepthM: recipe.relief,

    profile,
  };

  if (overhangIdx >= 0) {
    return buildOverhangSampler(layers, overhangIdx, recipe, baseCtx, contrastScale);
  }

  const dryRough = isDryNonmetal(recipe.metallic, base);
  const dryRgb = dryRough && !getRampMeta(colors).isNeutralMultiplier;
  const contrast = recipe.contrast * contrastScale;
  const structured = compileStructuredWithControls(layers, baseCtx, totalWeight, {
    profile,
    contrast,
    roughBase: base,
    roughFromHeight: from_height,
    rgbMid: contrastScale === 1 ? undefined : sampleRamp(colors, 0.5, quantizeSteps),
    contrastScale,
    quantizeSteps,
    clampDryRoughness: dryRough,
    clampDryRgb: dryRgb,
  });
  if (structured) return structured;

  const c4 = classifyMaterialSymmetry(layers, surfaceMaterial) === 'neutral';
  const sample = weightedField(
    layers,
    layers.map((_layer, i) => i),
    recipe.seed,
    effectiveSize,
    noiseScale,
    c4,
  );
  const applyMicro =
    profile.relief.policy === 'detail' &&
    !layers.every((l) => l.kernel === 'stripes' && l.width === 0);
  return (u: number, v: number) => {
    const microSignal = applyMicro
      ? sampleMicroRelief(u, v, recipe.seed, effectiveSize, profile, c4, noiseScale)
      : 0;
    const height = clamp01(
      0.5 +
        (sample(u, v) - 0.5) * contrast +
        microSignalHeightDelta(microSignal, profile, recipe.relief),
    );
    const rawRgb = sampleRamp(colors, height, quantizeSteps);
    const rawR = clamp01(
      base + height * from_height - microSignal * profile.relief.roughnessFromRelief,
    );
    return {
      height,
      rgb: dryRgb ? clampDryReflectance(rawRgb) : rawRgb,
      roughness: dryRough ? clampDryRoughness(rawR) : rawR,
    };
  };
};
