import { clamp01 } from '@ashfox/internal-contracts';
import {
  sampleBevelFramePbr,
  sampleBarkPlates,
  sampleFiberBundles,
  sampleRoofTiles,
  sampleSandRipples,
} from './architectural';
import { sampleDenseGrass, sampleStructuredSoil } from './grass';
import { sampleMasonry } from './masonry';
import { sampleFracturedRock, sampleMineralSurface, sampleStratifiedRock } from './rock';
import type { MaterialContext, MaterialSample } from './shared';
import { sampleWoodPlanks } from './wood';

interface StructuredLayerInput {
  readonly kernel: string;
  readonly scale: number;
  readonly rows?: number;
  readonly stagger?: number;
  readonly bevel?: number;
  readonly joint_depth: number;
  readonly width: number;
  readonly amount: number;
  readonly phase: number;
  readonly pattern: string;
  readonly fracture_density?: number;
  readonly nails?: boolean;
  readonly border?: number;
  readonly recess?: number;
}

type SampleFn = (u: number, v: number) => MaterialSample;

const findLayer = (layers: readonly StructuredLayerInput[], kernel: string) =>
  layers.find((l) => l.kernel === kernel && l.amount > 0);

const buildPlankSampler = (layer: StructuredLayerInput, ctx: MaterialContext): SampleFn => {
  const params = {
    rows: layer.scale,
    stagger: layer.stagger ?? 0.5,
    widthPx: Math.max(1, layer.width),
    jointDepth: layer.joint_depth,
    nails: layer.nails !== false,
  };
  return (u, v) => sampleWoodPlanks(u, v, params, ctx);
};

const compileComposite = (
  layers: readonly StructuredLayerInput[],
  ctx: MaterialContext,
): SampleFn | undefined => {
  const masonry = findLayer(layers, 'masonry_bevel');
  if (masonry) {
    const frac = findLayer(layers, 'micro_fracture');
    const params = {
      cols: Math.max(1, Math.round(masonry.scale)),
      rows: Math.max(1, Math.round(masonry.rows ?? 2 * masonry.scale)),
      stagger: masonry.stagger ?? 0.5,
      bevel: masonry.bevel ?? 0.08,
      jointDepth: masonry.joint_depth,
      widthPx: Math.max(1, masonry.width),
      fractureDensity: frac?.fracture_density ?? 0.3,
    };
    return (u, v) => sampleMasonry(u, v, params, ctx);
  }
  const plank = findLayer(layers, 'plank_grain');
  if (plank) return buildPlankSampler(plank, ctx);
  const frame = findLayer(layers, 'bevel_frame');
  if (frame && !findLayer(layers, 'planks')) {
    const border = frame.border ?? 0.14;
    const recess = frame.recess ?? 0.42;
    const grooveW = Math.max(0.004, frame.width / ctx.size);
    return (u, v) =>
      sampleBevelFramePbr(u, v, border, recess, grooveW, frame.joint_depth, frame.scale, ctx);
  }
  return undefined;
};

type PrimaryBuilder = (
  primary: StructuredLayerInput,
  layers: readonly StructuredLayerInput[],
  ctx: MaterialContext,
) => SampleFn | undefined;

const PRIMARY_BUILDERS: Readonly<Record<string, PrimaryBuilder>> = {
  turf: (p, _layers, ctx) => (u, v) => sampleDenseGrass(u, v, p.scale, p.phase, ctx),
  strata: (p, _layers, ctx) => (u, v) => sampleStratifiedRock(u, v, p.scale, ctx),
  voronoi: (p, layers, ctx) => {
    const cracks = findLayer(layers, 'cracks');
    const boost = cracks ? cracks.amount * 3 : 0.25;
    return (u, v) => sampleFracturedRock(u, v, p.scale, boost, ctx);
  },
  cracks: (p, layers, ctx) => {
    const boost = p.amount * 3 + (findLayer(layers, 'cracks') ? 0.1 : 0);
    return (u, v) => sampleFracturedRock(u, v, p.scale, boost, ctx);
  },
  tiles: (p, _layers, ctx) => {
    const widthPx = Math.max(1, p.width);
    return (u, v) => sampleRoofTiles(u, v, p.scale, widthPx, ctx);
  },
  bark: (p, _layers, ctx) => (u, v) => sampleBarkPlates(u, v, p.scale, ctx),
  fibers: (p, _layers, ctx) => (u, v) => sampleFiberBundles(u, v, p.scale, ctx),
  speckle: (p, _layers, ctx) => (u, v) => sampleStructuredSoil(u, v, p.scale, ctx),
  planks: (p, _layers, ctx) => (p.joint_depth > 0 ? buildPlankSampler(p, ctx) : undefined),
};

/**
 * Pre-resolves a structured multi-channel PBR sampler strictly from recipe kernel structure
 * (zero scene-name, material-ID, camera, or device branches). Returns `undefined` for
 * specialized recipes (e.g. stripes/rings/overhang) handled by the caller's composition path.
 */
export const compileStructuredMaterial = (
  layers: readonly StructuredLayerInput[],
  ctx: MaterialContext,
): SampleFn | undefined => {
  if (layers.length === 0 || layers.some((l) => l.kernel === 'overhang' && l.amount > 0)) {
    return undefined;
  }
  const composite = compileComposite(layers, ctx);
  if (composite) return composite;
  const primary = layers.reduce((best, cur) => (cur.amount > best.amount ? cur : best), layers[0]!);
  const builder = Object.hasOwn(PRIMARY_BUILDERS, primary.kernel)
    ? PRIMARY_BUILDERS[primary.kernel]
    : undefined;
  if (builder) {
    const built = builder(primary, layers, ctx);
    if (built) return built;
  }
  const ripples = findLayer(layers, 'ripples');
  if (ripples) return (u, v) => sampleSandRipples(u, v, ripples.scale, ctx);
  if (
    primary.kernel === 'fbm' &&
    layers.every((l) => l.kernel === 'fbm' || l.kernel === 'blotch')
  ) {
    const scale = clamp01(primary.scale / 20) * 8 + 4;
    return (u, v) => sampleMineralSurface(u, v, scale, ctx);
  }
  return undefined;
};

export { sampleDenseGrass, sampleStructuredSoil };
export type { MaterialContext, MaterialSample };
