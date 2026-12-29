import {
  sampleFrame,
  samplePlate,
  sampleBarkPlates,
  sampleFiberBundles,
  sampleRoofTiles,
  sampleSandRipples,
} from './architectural';
import { buildGrass } from './grass';
import { compose, masonry, natural } from './compose';
import { buildMasonry, sampleCoursedUnit } from './masonry';
import {
  sampleFracturedRock,
  sampleSoil,
  sampleMineralSurface,
  sampleStratifiedRock,
} from './rock';
import { weightedSrgbLuminance } from '../../color';
import {
  type Layer,
  primaryLayer,
  classifyMaterialSymmetry,
  type MaterialContext,
  type MaterialSample,
} from './shared';
import { buildWoodPlanks } from './wood';

type Builder = (
  layer: Layer,
  ctx: MaterialContext,
  c4: boolean,
) => (u: number, v: number, delta?: number) => MaterialSample;

const planks: Builder = (p, ctx) =>
  buildWoodPlanks(
    {
      rows: p.scale,
      stagger: p.stagger,
      widthPx: p.width,
      jointDepth: p.joint_depth,
      nails: p.nails !== false,
    },
    ctx,
  );

const builders: Partial<Record<Layer['kernel'], Builder>> = {
  bricks: (p, ctx) => {
    const rows = p.rows ?? 2 * p.scale;
    const grid = {
      cols: p.scale,
      rows,
      stagger: p.stagger,
      bevel: 0.045,
      widthPx: p.width,
      jointDepth: p.joint_depth,
    };
    return compose(ctx, false, { ...masonry, variation: 0.025, joint: 0.45 }, (u, v) =>
      sampleCoursedUnit(u + 0.25 / p.scale, v + 0.5 / rows, grid, ctx),
    );
  },
  turf: (p, ctx) => buildGrass(p.scale, p.phase, p.width, ctx),
  masonry_bevel: (p, ctx) =>
    buildMasonry(
      {
        cols: p.scale,
        rows: p.rows ?? 2 * p.scale,
        stagger: p.stagger,
        bevel: p.bevel ?? 0.08,
        jointDepth: p.joint_depth,
        widthPx: p.width,
      },
      ctx,
    ),
  plank_grain: planks,
  planks,
  bevel_frame: (p, ctx) =>
    compose(ctx, true, { ...natural, wear: 0.4, joint: 0.55 }, (u, v) =>
      sampleFrame(u, v, p.border, p.recess, p.width / ctx.size, p.joint_depth, p.scale),
    ),
  strata: (p, ctx) =>
    compose(ctx, false, { ...masonry, rise: 0.36, aggregate: 0.8, wear: 0.6, joint: 0.5 }, (u, v) =>
      sampleStratifiedRock(u, v, p.scale, ctx),
    ),
  cracks: (p, ctx) =>
    compose(
      ctx,
      true,
      { ...masonry, detailGain: 0.23, rise: 0.045, variation: 0.16, joint: 0.12 },
      (u, v) =>
        sampleFracturedRock(
          u,
          v,
          Math.round(p.scale * 2) | 1,
          ctx,
          (p.width * p.scale) / ctx.size,
          p.joint_depth,
        ),
    ),
  voronoi: (p, ctx) =>
    compose(
      ctx,
      true,
      {
        ...masonry,
        rise: 0.26,
        variation: ctx.profile?.variation ?? 0,
        joint: 0.55,
      },
      (u, v) => sampleFracturedRock(u, v, p.scale, ctx),
    ),
  tiles: (p, ctx, c4) => {
    const n = Math.max(1, Math.round(p.scale));
    const grid = {
      cols: n,
      rows: n,
      stagger: 0,
      bevel: 0.065,
      widthPx: p.width,
      jointDepth: p.joint_depth,
    };
    const clay = ctx.profile?.clay ?? false;
    return c4
      ? compose(ctx, true, { ...masonry, rise: 0.23, joint: 0.4 }, (u, v) =>
          sampleCoursedUnit(u, v, grid, ctx),
        )
      : compose(
          ctx,
          false,
          { ...masonry, rise: 0.14, variation: 0.02, aggregate: 0.75, wear: 0.65 },
          (u, v) => sampleRoofTiles(u, v, p.scale, p.width, clay, ctx),
        );
  },
  bark: (p, ctx) =>
    compose(ctx, false, { ...natural, aggregate: 0.5 }, (u, v) =>
      sampleBarkPlates(u, v, p.scale, ctx),
    ),
  fibers: (p, ctx) =>
    ctx.profile?.plate
      ? compose(
          ctx,
          false,
          {
            ...masonry,
            detailGain: 0.82,
            aggregate: 0.25,
            wear: 0.6,
            rise: 0.23,
            joint: 1,
            variation: 0.1,
          },
          (u, v) => samplePlate(u, v, p.scale, ctx),
        )
      : compose(ctx, false, { ...natural, detailGain: 0.76, contrast: 0.24 }, (u, v) =>
          sampleFiberBundles(u, v, p.scale, ctx),
        ),
  speckle: (p, ctx, c4) => {
    const mid = ctx.colors[Math.floor(ctx.colors.length / 2)]!;
    const bright = weightedSrgbLuminance(mid[0], mid[1], mid[2]) > 0.42;
    return compose(ctx, c4, natural, (u, v) => sampleSoil(c4, bright, u, v, p.scale, ctx));
  },
  ripples: (p, ctx) => compose(ctx, true, natural, (u, v) => sampleSandRipples(u, v, p.scale, ctx)),
  fbm: (p, ctx) =>
    compose(ctx, true, natural, (u, v) => sampleMineralSurface(u, v, p.scale, p.octaves, ctx)),
};

export const compileStructuredMaterial = (layers: readonly Layer[], ctx: MaterialContext) => {
  const index = primaryLayer(layers);
  const p = layers[index]!;
  if (p.kernel === 'planks' && p.joint_depth === 0) return;
  if (p.kernel === 'fbm' && layers.some((l) => l.kernel !== 'fbm' && l.kernel !== 'blotch')) return;
  const build = builders[p.kernel];
  if (!build) return;
  const c4 =
    ctx.masonryCap || classifyMaterialSymmetry(layers, ctx.profile?.directional) === 'neutral';
  return {
    sample: build(p, ctx, c4),
    residualIndices: layers.map((_, i) => i).filter((i) => i !== index),
    c4,
  };
};
