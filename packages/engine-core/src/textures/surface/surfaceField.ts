import { clamp01, smoothstep } from '@ashfox/internal-contracts';
import type { GrainMode } from '../../model/telemetry';
import type { RecordEntry } from '../../project/stdlib/records';
import { DEFAULT_ASHFOX_SETTINGS, type AshfoxBlockSettings } from '../../settings';
import { srgbFromHex, toLinear } from '../colorSpace';
import { fract, mixRgb, periodicFbm2, periodicVoronoi2 } from '../procedural/noise';

type Recipe = RecordEntry<'surface_texture'>['value'];
export type Texture = Recipe | RecordEntry<'leaf_cluster'>['value'];
type Layer = Recipe['layers'][number];
type Field = (u: number, v: number) => number;
type Kernel = (
  layer: Pick<Layer, 'scale' | 'octaves' | 'phase' | 'pattern' | 'joint_depth'> & {
    jitter?: number;
    rows?: number;
    stagger?: number;
  },
  seed: number,
  width: number,
) => Field;
const wave = (phase: number) => 0.5 + 0.5 * Math.cos(phase * Math.PI * 2);
const edge = (x: number) => Math.abs(fract(x + 0.5) - 0.5);
const joints = (x: number, y: number, width: number, depth: number) =>
  0.5 - depth * (1 - smoothstep(0, Math.max(0.001, width), Math.min(edge(x), edge(y))));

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
  planks:
    ({ scale: s, joint_depth: depth }, seed, w) =>
    (u, v) =>
      joints(u + 0.25 + 0.5 * (Math.floor(v * s + 0.5) % 2), v * s + 0.5, w, depth) +
      0.3 * (periodicFbm2(u, v, 2, s * 6, 2, seed) - 0.5),
  bricks:
    ({ scale: s, joint_depth: depth, rows = 2 * s, stagger = 0.5 }, _seed, w) =>
    (u, v) =>
      joints(u * s + 0.25 + stagger * (Math.floor(v * rows + 0.5) % 2), v * rows + 0.5, w, depth),
  tiles:
    ({ scale: s, joint_depth: depth }, _seed, w) =>
    (u, v) =>
      joints(u * s + 0.5, v * s + 0.5, w, depth),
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

const heightSampler = (recipe: Recipe, blocks: AshfoxBlockSettings): Field => {
  const fields = recipe.layers.map((layer, i) =>
    surfaceKernels[layer.kernel](
      layer,
      recipe.seed + i * 103,
      (layer.width * layer.scale) / recipe.size,
    ),
  );
  const total = recipe.layers.reduce((sum, layer) => sum + layer.amount, 0);
  const defaults = DEFAULT_ASHFOX_SETTINGS.blocks;
  const noiseScale =
    blocks.noiseStrength === defaults.noiseStrength
      ? 1
      : blocks.noiseStrength / defaults.noiseStrength;
  const contrast =
    blocks.groundContrastMax === defaults.groundContrastMax
      ? recipe.contrast
      : recipe.contrast * (blocks.groundContrastMax / defaults.groundContrastMax);
  const isNoise = recipe.layers.map((layer) => NOISE_KERNELS.has(layer.kernel));
  return (u, v) => {
    const span = Math.min(0.125, 4 / recipe.size);
    const x = wrapCoordinate(u, span),
      y = wrapCoordinate(v, span);
    let height = 0;
    for (let i = 0; i < fields.length; i++) {
      const raw = fields[i]!(x, y);
      const val = noiseScale !== 1 && isNoise[i] ? 0.5 + (raw - 0.5) * noiseScale : raw;
      height += recipe.layers[i]!.amount * val;
    }
    return clamp01(0.5 + (height / total - 0.5) * contrast);
  };
};
export const surfaceSampler = (
  recipe: Recipe,
  blocks: AshfoxBlockSettings = DEFAULT_ASHFOX_SETTINGS.blocks,
) => {
  const sample = heightSampler(recipe, blocks);
  const colors = recipe.ramp.map((c) => toLinear(srgbFromHex(c)));
  const { base, from_height } = recipe.roughness;
  const quantizeSteps =
    blocks.maxColors === DEFAULT_ASHFOX_SETTINGS.blocks.maxColors ? 0 : blocks.maxColors - 1;
  return (u: number, v: number) => {
    const height = sample(u, v);
    const rampHeight =
      quantizeSteps > 0 ? Math.round(height * quantizeSteps) / quantizeSteps : height;
    const t = rampHeight * (colors.length - 1);
    const lo = Math.min(Math.floor(t), colors.length - 2);
    return {
      height,
      rgb: mixRgb(colors[lo]!, colors[lo + 1]!, t - lo),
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
