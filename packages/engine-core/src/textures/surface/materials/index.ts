import { clamp01 } from '@ashfox/internal-contracts';
import {
  sampleFrame,
  sampleBarkPlates,
  sampleFiberBundles,
  sampleRoofTiles,
  sampleSandRipples,
} from './architectural';
import { sampleDenseGrass, sampleStructuredSoil } from './grass';
import { compose, masonry, natural } from './compose';
import { buildMasonry, sampleCoursedUnit } from './masonry';
import {
  sampleFracturedRock,
  sampleIsotropicSoil,
  sampleMineralSurface,
  sampleStratifiedRock,
} from './rock';
import {
  getRampMeta,
  classifyMaterialSymmetry,
  type MaterialContext,
  type MaterialSample,
} from './shared';
import { buildWoodPlanks } from './wood';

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

interface CompiledStructuredMaterial {
  readonly sample: SampleFn;
  readonly residualIndices: readonly number[];
}

const findLayerIndex = (layers: readonly StructuredLayerInput[], kernel: string) =>
  layers.findIndex((l) => l.kernel === kernel);

const residualsExcluding = (
  layers: readonly StructuredLayerInput[],
  consumed: ReadonlySet<number>,
) => layers.map((_layer, i) => i).filter((i) => !consumed.has(i));

const compileResult = (
  layers: readonly StructuredLayerInput[],
  sample: SampleFn,
  consumed: ReadonlySet<number>,
): CompiledStructuredMaterial => ({
  sample,
  residualIndices: residualsExcluding(layers, consumed),
});

const buildPlankSampler = (layer: StructuredLayerInput, ctx: MaterialContext): SampleFn => {
  const params = {
    rows: layer.scale,
    stagger: layer.stagger ?? 0.5,
    widthPx: Math.max(1, layer.width),
    jointDepth: layer.joint_depth,
    nails: layer.nails !== false,
  };
  return buildWoodPlanks(params, ctx);
};

const compileComposite = (
  layers: readonly StructuredLayerInput[],
  ctx: MaterialContext,
): CompiledStructuredMaterial | undefined => {
  const masonryIdx = findLayerIndex(layers, 'masonry_bevel');
  if (masonryIdx >= 0) {
    const masonry = layers[masonryIdx]!;
    const params = {
      cols: Math.max(1, Math.round(masonry.scale)),
      rows: Math.max(1, Math.round(masonry.rows ?? 2 * masonry.scale)),
      stagger: masonry.stagger ?? 0.5,
      bevel: masonry.bevel ?? 0.08,
      jointDepth: masonry.joint_depth,
      widthPx: Math.max(1, masonry.width),
    };
    return compileResult(layers, buildMasonry(params, ctx), new Set([masonryIdx]));
  }
  const plankIdx = findLayerIndex(layers, 'plank_grain');
  if (plankIdx >= 0) {
    return compileResult(layers, buildPlankSampler(layers[plankIdx]!, ctx), new Set([plankIdx]));
  }
  const frameIdx = findLayerIndex(layers, 'bevel_frame');
  if (frameIdx >= 0 && findLayerIndex(layers, 'planks') < 0) {
    const frame = layers[frameIdx]!;
    const border = frame.border ?? 0.14;
    const recess = frame.recess ?? 0.42;
    const grooveW = Math.max(0.004, frame.width / ctx.size);
    return compileResult(
      layers,
      compose(ctx, true, { ...natural, wear: 0.4, joint: 0.55 }, (u, v) =>
        sampleFrame(u, v, border, recess, grooveW, frame.joint_depth, frame.scale),
      ),
      new Set([frameIdx]),
    );
  }
  return undefined;
};

type PrimaryBuilder = (
  primary: StructuredLayerInput,
  primaryIdx: number,
  layers: readonly StructuredLayerInput[],
  ctx: MaterialContext,
) => CompiledStructuredMaterial | undefined;

const PRIMARY_BUILDERS: Readonly<Record<string, PrimaryBuilder>> = {
  turf: (p, idx, layers, ctx) =>
    compileResult(layers, (u, v) => sampleDenseGrass(u, v, p.scale, p.phase, ctx), new Set([idx])),
  strata: (p, idx, layers, ctx) =>
    compileResult(layers, (u, v) => sampleStratifiedRock(u, v, p.scale, ctx), new Set([idx])),
  voronoi: (p, idx, layers, ctx) => {
    const cracksIdx = findLayerIndex(layers, 'cracks');
    const consumed = new Set([idx]);
    if (cracksIdx >= 0) consumed.add(cracksIdx);
    const boost = cracksIdx >= 0 ? layers[cracksIdx]!.amount * 3 : 0.25;
    return compileResult(
      layers,
      (u, v) => sampleFracturedRock(u, v, p.scale, boost, ctx),
      consumed,
    );
  },
  cracks: (p, idx, layers, ctx) => {
    const boost = p.amount * 3 + 0.1;
    return compileResult(
      layers,
      (u, v) => sampleFracturedRock(u, v, p.scale, boost, ctx),
      new Set([idx]),
    );
  },
  tiles: (p, idx, layers, ctx) => {
    const n = Math.max(1, Math.round(p.scale));
    const grid = {
      cols: n,
      rows: n,
      stagger: 0,
      bevel: 0.065,
      widthPx: p.width,
      jointDepth: p.joint_depth,
    };
    const clay = getRampMeta(ctx.colors).isWarmClay;
    const sample =
      classifyMaterialSymmetry(layers, ctx.surfaceMaterial) === 'neutral'
        ? compose(ctx, true, { ...masonry, rise: 0.23, joint: 0.4 }, (u, v) =>
            sampleCoursedUnit(u, v, grid, ctx),
          )
        : compose(
            ctx,
            false,
            { ...masonry, rise: 0.14, variation: 0.02, aggregate: 0.75, wear: 0.65 },
            (u, v) => sampleRoofTiles(u, v, p.scale, p.width, clay, ctx),
          );
    return compileResult(layers, sample, new Set([idx]));
  },
  bark: (p, idx, layers, ctx) =>
    compileResult(
      layers,
      compose(ctx, false, { ...natural, aggregate: 0.5 }, (u, v) =>
        sampleBarkPlates(u, v, p.scale, ctx),
      ),
      new Set([idx]),
    ),
  fibers: (p, idx, layers, ctx) =>
    compileResult(
      layers,
      compose(ctx, false, natural, (u, v) => sampleFiberBundles(u, v, p.scale, ctx)),
      new Set([idx]),
    ),
  speckle: (p, idx, layers, ctx) =>
    compileResult(
      layers,
      (u, v) =>
        classifyMaterialSymmetry(layers, ctx.surfaceMaterial) === 'directional'
          ? sampleStructuredSoil(u, v, p.scale, ctx)
          : sampleIsotropicSoil(u, v, p.scale, ctx),
      new Set([idx]),
    ),
  planks: (p, idx, layers, ctx) =>
    p.joint_depth > 0
      ? compileResult(layers, buildPlankSampler(p, ctx), new Set([idx]))
      : undefined,
};

/**
 * Pre-resolves a structured multi-channel PBR sampler strictly from the validated
 * active-layer sequence (zero scene-name, material-ID, camera, or device branches).
 * Returns `undefined` for recipes handled by the caller's height-field path.
 */
export const compileStructuredMaterial = (
  layers: readonly StructuredLayerInput[],
  ctx: MaterialContext,
): CompiledStructuredMaterial | undefined => {
  if (layers.length === 0 || layers.some((l) => l.kernel === 'overhang')) {
    return undefined;
  }
  const composite = compileComposite(layers, ctx);
  if (composite) return composite;
  let primaryIdx = 0;
  for (let i = 1; i < layers.length; i += 1) {
    if (layers[i]!.amount > layers[primaryIdx]!.amount) primaryIdx = i;
  }
  const primary = layers[primaryIdx]!;
  const builder = Object.hasOwn(PRIMARY_BUILDERS, primary.kernel)
    ? PRIMARY_BUILDERS[primary.kernel]
    : undefined;
  if (builder) {
    const built = builder(primary, primaryIdx, layers, ctx);
    if (built) return built;
  }
  const ripplesIdx = findLayerIndex(layers, 'ripples');
  if (ripplesIdx >= 0) {
    const ripples = layers[ripplesIdx]!;
    return compileResult(
      layers,
      compose(ctx, true, natural, (u, v) => sampleSandRipples(u, v, ripples.scale, ctx)),
      new Set([ripplesIdx]),
    );
  }
  if (
    primary.kernel === 'fbm' &&
    layers.every((l) => l.kernel === 'fbm' || l.kernel === 'blotch')
  ) {
    const scale = clamp01(primary.scale / 20) * 8 + 4;
    return compileResult(
      layers,
      (u, v) => sampleMineralSurface(u, v, scale, ctx),
      new Set([primaryIdx]),
    );
  }
  return undefined;
};

export { sampleDenseGrass };
export type { MaterialContext, MaterialSample };
