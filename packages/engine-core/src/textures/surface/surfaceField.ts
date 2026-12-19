import { clamp01, lerp, smoothstep } from '@ashfox/internal-contracts';
import { hash2d } from '../../math/noise';
import type { GrainMode } from '../../model/telemetry';
import type { RecordEntry } from '../../project/stdlib/records';
import { DEFAULT_ASHFOX_SETTINGS, type AshfoxBlockSettings } from '../../settings';
import { srgbFromHex, toLinear } from '../colorSpace';
import type { LinearTriple } from '../procedural/contract';
import { fract, mixRgb, periodicFbm2, periodicVoronoi2 } from '../procedural/noise';

type Recipe = RecordEntry<'surface_texture'>['value'];
export type Texture = Recipe | RecordEntry<'leaf_cluster'>['value'];
type Layer = Recipe['layers'][number];
type Field = (u: number, v: number) => number;
type KernelLayer = Pick<Layer, 'scale' | 'octaves' | 'phase' | 'pattern' | 'joint_depth'> & {
  jitter?: number;
  rows?: number;
  stagger?: number;
  lip?: number;
  amplitude?: number;
  border?: number;
  recess?: number;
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

const sampleTurfBlades = (
  u: number,
  v: number,
  cells: number,
  bladeWidthTile: number,
  baseAngle: number,
  peakBase: number,
  seed: number,
): number => {
  const gx = u * cells;
  const gy = v * cells;
  const cx0 = Math.floor(gx);
  const cy0 = Math.floor(gy);
  const widthFloor = Math.max(0.055, bladeWidthTile * cells * 0.55);
  let best = 0;
  for (let oy = -1; oy <= 1; oy += 1) {
    const ry = cy0 + oy;
    const iy = wrapIdx(ry, cells);
    for (let ox = -1; ox <= 1; ox += 1) {
      const rx = cx0 + ox;
      const ix = wrapIdx(rx, cells);
      const px = rx + 0.5 + (hash2d(ix, iy, seed) - 0.5) * 0.56;
      const py = ry + 0.5 + (hash2d(ix, iy, seed + 19) - 0.5) * 0.56;
      const angle = baseAngle + (hash2d(ix, iy, seed + 37) - 0.5) * 0.42;
      const ca = Math.cos(angle);
      const sa = Math.sin(angle);
      const dx = gx - px;
      const dy = gy - py;
      const halfLen = 0.48 + 0.28 * hash2d(ix, iy, seed + 61);
      const along = dx * ca + dy * sa;
      if (Math.abs(along) > halfLen) continue;
      const t = along / halfLen;
      const curve = (hash2d(ix, iy, seed + 97) - 0.5) * 0.65;
      const perp = -dx * sa + dy * ca - curve * (t * t - 0.35) * halfLen;
      const halfW = widthFloor * (0.64 + 0.36 * hash2d(ix, iy, seed + 79));
      const wAt =
        halfW * smoothstep(-1.05, -0.45, t) * smoothstep(1.02, 0.12, t) * (1 - 0.3 * (t + 1) * 0.5);
      if (wAt <= 1e-4 || Math.abs(perp) >= wAt) continue;
      const lat = perp / wAt;
      const arch = Math.sqrt(Math.max(0, 1 - lat * lat));
      const prof = 0.38 + 0.62 * (t + 1) * 0.5;
      const peak = peakBase + 0.32 * hash2d(ix, iy, seed + 127);
      const bladeH = peak * prof * (0.28 + 0.72 * arch);
      if (bladeH > best) best = bladeH;
    }
  }
  return best;
};

const sampleTurfField = (
  u: number,
  v: number,
  scale: number,
  bladeWidthTile: number,
  phase: number,
  seed: number,
): number => {
  const fu = fract(u);
  const fv = fract(v);
  const cells = Math.max(2, Math.round(scale));
  const rot = phase * Math.PI * 2;
  const bladesA = sampleTurfBlades(fu, fv, cells, bladeWidthTile, 0.44 + rot, 0.66, seed);
  const bladesB = sampleTurfBlades(fu, fv, cells, bladeWidthTile, -0.72 + rot, 0.58, seed + 977);
  const clumpP = Math.max(2, Math.round(cells / 2));
  const clump = periodicFbm2(fu, fv, clumpP, clumpP, 2, seed + 53);
  const thatchA = periodicFbm2(fu + fv, fv - fu, cells * 3, cells, 2, seed + 131);
  const thatchB = periodicFbm2(fu + fv, fv - fu, cells, cells * 3, 2, seed + 257);
  const thatch = 0.14 + 0.12 * clump + 0.16 * 0.5 * (thatchA + thatchB);
  return clamp01(Math.max(thatch, bladesA, bladesB));
};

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

const sampleBevelFrame = (
  u: number,
  v: number,
  border: number,
  recess: number,
  grooveWidthTile: number,
  jointDepth: number,
  scale: number,
): number => {
  const dx = Math.min(fract(u), 1 - fract(u));
  const dy = Math.min(fract(v), 1 - fract(v));
  const d = Math.min(dx, dy);
  const gw = Math.max(0.004, grooveWidthTile);
  const outerBevel = Math.min(border * 0.3, 0.045);
  const innerBevel = Math.min(border * 0.32, 0.048);
  const outerRise = smoothstep(gw * 0.35, outerBevel, d);
  const innerDrop = smoothstep(border - innerBevel, border, d);
  const innerBase = Math.max(0.24, 0.54 - recess * 0.55);
  let h = lerp(0.18, 0.88, outerRise) * (1 - innerDrop) + innerBase * innerDrop;
  const inFrame = d > outerBevel * 0.5 && d < border - gw * 0.5 ? 1 : 0;
  const miter = inFrame * (1 - smoothstep(0, gw * 1.1, Math.abs(dx - dy)));
  const frameGroove = 1 - smoothstep(0, gw * 1.25, Math.abs(d - border));
  h -= miter * jointDepth * 0.2 + frameGroove * jointDepth * 0.26;
  if (scale >= 2) {
    const innerD = border + Math.min(0.11, (0.5 - border) * 0.34);
    const innerGroove = 1 - smoothstep(0, gw * 1.1, Math.abs(d - innerD));
    h -= innerGroove * jointDepth * 0.22;
    if (d > innerD) h -= 0.05 * smoothstep(innerD, innerD + gw * 1.5, d);
  }
  if (scale >= 3 && inFrame) {
    const centerTick = 1 - smoothstep(0, gw * 0.9, Math.min(Math.abs(u - 0.5), Math.abs(v - 0.5)));
    h -= centerTick * jointDepth * 0.16;
  }
  return Math.max(0.04, Math.min(0.96, h));
};

export const surfaceKernels: Record<Layer['kernel'], Kernel> = {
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
  ripples:
    ({ scale: s }, seed) =>
    (u, v) =>
      wave(v * s + 0.35 * wave(u * 2 + seed)),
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
  turf:
    ({ scale: s, phase }, seed, w) =>
    (u, v) =>
      sampleTurfField(u, v, s, w / s, phase, seed),
  overhang:
    ({ scale: s, lip = 0.22, amplitude = 0.08 }, seed) =>
    (u, v) => {
      const lipY = overhangLipY(u, lip, amplitude, seed);
      const mask = 1 - smoothstep(lipY - 0.01, lipY + 0.01, v);
      const strand = periodicFbm2(fract(u), v, Math.max(8, s * 2), 2, 2, seed + 17);
      return clamp01(mask * (0.65 + 0.35 * strand));
    },
  bevel_frame:
    ({ scale: s, border = 0.14, recess = 0.42, joint_depth: depth }, _seed, w) =>
    (u, v) =>
      sampleBevelFrame(u, v, border, recess, w / s, depth, s),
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
]);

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
} as const;

const SUBSTRATE_LAYERS: readonly Layer[] = [
  { ...SUBSTRATE_LAYER_BASE, kernel: 'speckle', scale: 48, width: 2, amount: 0.65 },
  { ...SUBSTRATE_LAYER_BASE, kernel: 'fbm', scale: 25, width: 1, amount: 0.35 },
];

const validateLayer = (layer: Layer): void => {
  if (!Number.isFinite(layer.scale) || layer.scale <= 0)
    throw new RangeError(`${layer.kernel} requires positive finite scale`);
  if (!Number.isFinite(layer.width) || layer.width < 0)
    throw new RangeError(`${layer.kernel} requires non-negative finite width`);
  if (!Number.isFinite(layer.amount) || layer.amount < 0 || layer.amount > 1)
    throw new RangeError(`${layer.kernel} requires finite amount in [0, 1]`);
  if (layer.kernel === 'bricks' && layer.rows !== undefined) {
    if (!Number.isFinite(layer.rows) || layer.rows <= 0)
      throw new RangeError('bricks requires positive finite rows');
  }
  if (layer.kernel === 'bevel_frame') {
    if (layer.border <= 0 || layer.border >= 0.5)
      throw new RangeError('bevel_frame requires border strictly between 0 and 0.5');
  }
  if (layer.kernel === 'overhang') {
    if (layer.amplitude < 0 || layer.amplitude >= layer.lip)
      throw new RangeError('overhang requires 0 <= amplitude < lip');
    if (!layer.under_ramp || layer.under_ramp.length < 2)
      throw new RangeError('overhang requires under_ramp with at least two colours');
    if (!layer.under_roughness) throw new RangeError('overhang requires under_roughness');
  }
};

const sampleRamp = (
  colors: readonly LinearTriple[],
  height: number,
  quantizeSteps: number,
): LinearTriple => {
  const rampHeight =
    quantizeSteps > 0 ? Math.round(height * quantizeSteps) / quantizeSteps : height;
  const t = clamp01(rampHeight) * (colors.length - 1);
  const lo = Math.min(Math.floor(t), colors.length - 2);
  return mixRgb(colors[lo]!, colors[lo + 1]!, t - lo);
};

const heightSampler = (
  layers: readonly Layer[],
  seed: number,
  size: number,
  contrastIn: number,
  blocks: AshfoxBlockSettings,
): Field => {
  const total = layers.reduce((sum, layer) => sum + layer.amount, 0);
  if (!Number.isFinite(total) || total <= 0)
    throw new RangeError('surface_texture requires a positive total layer weight');
  const fields = layers.map((layer, i) => {
    const unitScale = layer.kernel === 'bricks' ? (layer.rows ?? 2 * layer.scale) : layer.scale;
    return surfaceKernels[layer.kernel](layer, seed + i * 103, (layer.width * unitScale) / size);
  });
  const defaults = DEFAULT_ASHFOX_SETTINGS.blocks;
  const noiseScale =
    blocks.noiseStrength === defaults.noiseStrength
      ? 1
      : blocks.noiseStrength / defaults.noiseStrength;
  const contrast =
    blocks.groundContrastMax === defaults.groundContrastMax
      ? contrastIn
      : contrastIn * (blocks.groundContrastMax / defaults.groundContrastMax);
  const isNoise = layers.map((layer) => NOISE_KERNELS.has(layer.kernel));
  const isExact = layers.map((layer) => EXACT_PERIODIC_KERNELS.has(layer.kernel));
  return (u, v) => {
    const span = Math.min(0.125, 4 / size);
    const wx = wrapCoordinate(u, span);
    const wy = wrapCoordinate(v, span);
    const rx = fract(u);
    const ry = fract(v);
    let height = 0;
    for (let i = 0; i < fields.length; i++) {
      const raw = isExact[i] ? fields[i]!(rx, ry) : fields[i]!(wx, wy);
      const val = noiseScale !== 1 && isNoise[i] ? 0.5 + (raw - 0.5) * noiseScale : raw;
      height += layers[i]!.amount * val;
    }
    return clamp01(0.5 + (height / total - 0.5) * contrast);
  };
};

export const surfaceSampler = (
  recipe: Recipe,
  blocks: AshfoxBlockSettings = DEFAULT_ASHFOX_SETTINGS.blocks,
) => {
  for (const layer of recipe.layers) validateLayer(layer);
  const overhangCount = recipe.layers.filter((layer) => layer.kernel === 'overhang').length;
  if (overhangCount > 1) throw new RangeError('overhang cannot be composed recursively');

  const layers = recipe.layers.filter(
    (layer) => !(layer.kernel === 'overhang' && layer.amount <= 0),
  );
  const overhangIdx = layers.findIndex((layer) => layer.kernel === 'overhang');

  const colors = recipe.ramp.map((c) => toLinear(srgbFromHex(c)));
  const { base, from_height } = recipe.roughness;
  const quantizeSteps =
    blocks.maxColors === DEFAULT_ASHFOX_SETTINGS.blocks.maxColors ? 0 : blocks.maxColors - 1;

  if (overhangIdx >= 0) {
    const overhangLayer = layers[overhangIdx]!;
    const overhangSeed = recipe.seed + overhangIdx * 103;
    const turfLayers = layers.filter((l) => l.kernel !== 'overhang' && l.amount > 0);
    const hasCustomTurf = turfLayers.length > 0;
    const turfSample = hasCustomTurf
      ? heightSampler(turfLayers, recipe.seed, recipe.size, recipe.contrast, blocks)
      : undefined;
    const underRamp = overhangLayer.under_ramp!.map((c) => toLinear(srgbFromHex(c)));
    const underRough = overhangLayer.under_roughness!;
    const underSeed = overhangLayer.under_seed ?? recipe.seed + 307;
    const underSample = heightSampler(
      SUBSTRATE_LAYERS,
      underSeed,
      recipe.size,
      overhangLayer.under_contrast,
      blocks,
    );
    const lipScale = Math.max(8, overhangLayer.scale * 2);
    return (u: number, v: number, size: number = recipe.size) => {
      const fu = fract(u);
      const lipY = overhangLipY(fu, overhangLayer.lip, overhangLayer.amplitude, overhangSeed);
      const feather = 1.25 / Math.max(1, size);
      const mask = 1 - smoothstep(lipY - feather, lipY + feather, v);
      const turfStrand = periodicFbm2(fu, v, lipScale, 2, 2, overhangSeed + 17);
      const turfFine = periodicFbm2(fu, v, lipScale * 2, 3, 2, overhangSeed + 83);
      const turfBase = turfSample ? turfSample(u, v) : 0.48 + 0.52 * turfStrand;
      const turfRaw = clamp01(turfBase * 0.72 + (0.6 * turfStrand + 0.4 * turfFine) * 0.28);
      const lipCurl = 0.12 * smoothstep(Math.max(0, lipY - 0.055), lipY, v);
      const turfOutH = Math.min(0.96, 0.48 + 0.44 * clamp01(turfRaw + lipCurl));
      const turfRgb = sampleRamp(colors, turfRaw, quantizeSteps);
      const turfRough = clamp01(base + turfRaw * from_height);

      const dirtRaw = underSample(u, v);
      const distBelow = v - lipY;
      const lipShadow = distBelow > 0 ? Math.max(0, 1 - distBelow / 0.055) : 0;
      const dirtOutH = Math.max(0.02, 0.06 + 0.38 * dirtRaw - 0.06 * lipShadow);
      const dirtBaseRgb = sampleRamp(underRamp, dirtRaw, quantizeSteps);
      const shade = 1 - 0.24 * lipShadow;
      const dirtRgb: LinearTriple = [
        dirtBaseRgb[0] * shade,
        dirtBaseRgb[1] * shade,
        dirtBaseRgb[2] * shade,
      ];
      const dirtRough = clamp01(underRough.base + dirtRaw * underRough.from_height);

      return {
        height: clamp01(lerp(dirtOutH, turfOutH, mask)),
        rgb: mixRgb(dirtRgb, turfRgb, mask),
        roughness: clamp01(lerp(dirtRough, turfRough, mask)),
      };
    };
  }

  const sample = heightSampler(layers, recipe.seed, recipe.size, recipe.contrast, blocks);
  return (u: number, v: number) => {
    const height = sample(u, v);
    return {
      height,
      rgb: sampleRamp(colors, height, quantizeSteps),
      roughness: clamp01(base + height * from_height),
    };
  };
};

const MODEL_LAYER = { octaves: 3, phase: 0, pattern: 'vertical', joint_depth: 0.5 } as const;
export const modelSurfaceField = (mode: GrainMode, seed: number): Field => {
  if (mode === 'brushed' || mode === 'fur' || mode === 'cloth') {
    const f = surfaceKernels.fibers({ ...MODEL_LAYER, scale: 1 }, seed, 0);
    if (mode === 'fur') return f;
    return mode === 'brushed' ? (u, v) => f(v, u) : (u, v) => 0.5 * (f(u, v) + f(v, u));
  }
  if (mode === 'wood') return surfaceKernels.strata({ ...MODEL_LAYER, scale: 4 }, seed, 0);
  if (mode === 'soft') return surfaceKernels.voronoi({ ...MODEL_LAYER, scale: 6 }, seed, 0);
  const clustered = mode === 'clustered';
  return surfaceKernels.fbm(
    { ...MODEL_LAYER, scale: clustered ? 4 : 3, octaves: clustered ? 3 : 2 },
    seed,
    0,
  );
};
export const modelSurfaceRoughness = (base: number, height: number, variation: number): number =>
  clamp01(base + (0.5 - height) * variation);
