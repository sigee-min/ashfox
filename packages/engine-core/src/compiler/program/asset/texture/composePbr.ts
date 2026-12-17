import type {
  TextureAlphaMask,
  TextureCanvasDetail,
  TexturePbrMaterial,
} from '../../../../model/texture';
import { bakeChartCurvatureMask, type ChartCurvatureMask } from '../../../../textures/curvature';
import { computeBentAoForChart } from './ao';
import type { PreparedChart } from './chart';
import { createChartDetailEmitter, emitGutterAlphaMasks, isCutoutChart } from './bleed';
import type { AssetTextureChartPlan } from './contract';
import type { TextureExpressionContext } from './expressions';
import { applyGrainModes, applyVoxelTone } from './grain';
import { hashText } from './cluster';
import { synthesizeAtlasPbr, type ChartPbrGridEntry } from './pbr';
import type { PreparedTexture } from './prepare';
import {
  applyAoToGrid,
  paint,
  type AtlasLayers,
  type FaceDirection,
  gridDetails,
  type PaintGrid,
  type PaintGridFactory,
  type PaintTone,
  type TextureRegion,
  type TextureSceneContext,
} from './raster';
import { propertyIssue, type TextureReporter } from './report';
import { snapshotChartPreGrain } from './telemetry';
import type { ChartAuthoringTelemetry, GrainMode } from '../../../../model/telemetry';
import { tonalArea } from './roleDepth';

const painterlyToneAt = (
  dir: FaceDirection | undefined,
  x: number,
  y: number,
  w: number,
  h: number,
): PaintTone => {
  if (dir === 'up') return w >= 4 && h >= 4 && x >= 1 && x <= w - 2 && y >= 1 && y <= h - 2 ? 4 : 3;
  if (dir === 'down') return 1;
  if (h <= 2) return y === 0 ? 3 : 2;
  const v = y / (h - 1);
  return v < 0.35 ? 3 : v < 0.75 ? 2 : 1;
};

const applyPainterlyTone = (grid: PaintGrid, regions: readonly TextureRegion[]): void => {
  for (const r of regions) {
    for (let y = 0; y < r.height; y += 1) {
      for (let x = 0; x < r.width; x += 1) {
        const index = (r.y + y) * grid.width + r.x + x;
        if (grid.fixed[index] !== 0) continue;
        const roleId = grid.values[index]!;
        if (grid.roles[roleId]?.kind !== 'ramp') continue;
        const delta = painterlyToneAt(r.direction, x, y, r.width, r.height) - 2;
        paint(
          grid,
          r.x + x,
          r.y + y,
          roleId,
          Math.max(0, Math.min(4, grid.tones[index]! + delta)) as PaintTone,
        );
      }
    }
  }
};

export interface ComposeContext {
  readonly createGrid: PaintGridFactory;
  readonly layers: AtlasLayers;
  readonly surfaceKey: string;
  readonly prepared: PreparedTexture;
  readonly context: TextureExpressionContext;
  readonly scene: TextureSceneContext | undefined;
  readonly report: TextureReporter;
  readonly usedStamps: Set<string>;
  readonly grainSeed: () => number | null;
}

const applyChartCoverage = (grid: PaintGrid, coverage: string): void => {
  for (let index = 0; index < coverage.length; index += 1) {
    if (coverage[index] === '0') {
      grid.fixed[index] = 1;
      grid.values[index] = 0;
      grid.tones[index] = 0;
    }
  }
};

const applyToneAndGrain = (
  grid: PaintGrid,
  chart: PreparedChart,
  modeFor: (region: TextureRegion) => GrainMode,
  seed: number,
  compose: ComposeContext,
): boolean => {
  // Directional tone and contact AO are baked into base colour only for unlit (emissive)
  // targets. Lit textures leave face shading to the engine and keep AO in the ORM map.
  if (compose.prepared.renderMode === 'emissive') {
    if (compose.prepared.tone === 'voxel') applyVoxelTone(grid, chart.regions);
    else if (compose.prepared.tone === 'painterly') applyPainterlyTone(grid, chart.regions);
    applyAoToGrid(grid);
  }
  return applyGrainModes(
    grid,
    chart.regions,
    modeFor,
    seed,
    chart.paintKey,
    compose.report.path,
    compose.prepared.grain.span,
    propertyIssue(compose.report),
  );
};

const buildChartCurvature = (
  chartKey: string,
  chart: PreparedChart,
  grid: PaintGrid,
  scene: TextureSceneContext | undefined,
  renderMode: 'default' | 'emissive',
): ChartCurvatureMask | undefined => {
  const bakeContactAo = renderMode === 'default' && scene !== undefined;
  if (chart.pbr.edgeWear <= 0 && !bakeContactAo) return undefined;
  const bentAo = bakeContactAo
    ? computeBentAoForChart(chartKey, chart.abiWidth, chart.abiHeight, chart.regions, scene)
    : undefined;
  if (chart.pbr.edgeWear <= 0 && bentAo === undefined) return undefined;
  return bakeChartCurvatureMask(
    chart.abiWidth,
    chart.abiHeight,
    chart.regions.map((r) => ({
      x: r.x,
      y: r.y,
      width: r.width,
      height: r.height,
      isBoxFace: chart.chart.layout === 'box',
      density: r.density,
    })),
    grid.ao,
    bentAo,
  );
};

const composeChartDetailsAndMask = (
  chart: PreparedChart,
  grid: PaintGrid,
  compose: ComposeContext,
  paintKey: string,
): ChartCurvatureMask | undefined | null => {
  const { layers, prepared } = compose;
  const { emitDetail, emitGutter } = createChartDetailEmitter(
    chart,
    prepared.width,
    prepared.height,
    prepared.backgroundAlpha,
    paintKey,
    layers.emitDetail,
  );
  const chartKey = `${compose.surfaceKey}\u0000${chart.chart.id}`;
  const curvature = buildChartCurvature(
    chartKey,
    chart,
    grid,
    compose.scene,
    compose.prepared.renderMode,
  );
  if (!gridDetails(grid, paintKey, chart.origin[0], chart.origin[1], emitDetail)) return null;
  if (!emitGutter()) return null;
  return emitGutterAlphaMasks(
    `${paintKey}:coverage`,
    chart,
    prepared.width,
    prepared.height,
    prepared.backgroundAlpha,
    layers.emitMask,
  )
    ? curvature
    : null;
};

/** Apply coverage, pre-grain telemetry snapshot, tone/grain passes, curvature, details, mask, and PBR grid. */
export const finalizeChartResult = (
  chart: PreparedChart,
  grid: PaintGrid,
  baseRoleId: number,
  faceGrain: ReadonlyMap<TextureRegion, GrainMode>,
  chartGrain: GrainMode | undefined,
  compose: ComposeContext,
  detailKey: string,
): Readonly<{
  readonly telemetry: ChartAuthoringTelemetry;
  readonly pbrGrid: ChartPbrGridEntry;
}> | null => {
  if (chart.coverage !== null) applyChartCoverage(grid, chart.coverage);
  const fallbackGrain = chartGrain ?? compose.prepared.grain.algorithm;
  const modeFor = (region: TextureRegion): GrainMode => faceGrain.get(region) ?? fallbackGrain;
  const telemetry = snapshotChartPreGrain(
    chart.chart.id,
    chart.chart.layout,
    grid,
    chart.regions,
    baseRoleId,
    modeFor,
  );
  const authoredSides = grid.gradientSide;
  delete grid.gradientSide;
  const seed = compose.grainSeed();
  if (seed === null || !applyToneAndGrain(grid, chart, modeFor, seed, compose)) return null;
  const curvature = composeChartDetailsAndMask(chart, grid, compose, detailKey);
  if (curvature === null) {
    compose.report.report(
      chart.chart.span,
      'asset.texture-budget',
      'Texture raster layers exceed the bounded detail budget.',
    );
    return null;
  }
  return Object.freeze({
    telemetry: Object.freeze({
      ...telemetry,
      tonalArea: tonalArea(grid, chart.regions, authoredSides),
    }),
    pbrGrid: {
      origin: chart.origin,
      width: chart.abiWidth,
      height: chart.abiHeight,
      pbr: chart.pbr,
      grid,
      regions: chart.regions,
      regionGrainModes: chart.regions.map(modeFor),
      seed: (seed ^ hashText(chart.paintKey)) >>> 0,
      autoPacked: chart.autoPacked,
      isCutout: isCutoutChart(chart, compose.prepared.backgroundAlpha),
      ...(curvature ? { curvature } : {}),
    },
  });
};

/** Synthesize the atlas PBR material output. */
export const finalizeAtlasOutput = (
  prepared: PreparedTexture,
  details: readonly TextureCanvasDetail[],
  masks: readonly TextureAlphaMask[],
  charts: Readonly<Record<string, AssetTextureChartPlan>>,
  chartTelemetry: readonly ChartAuthoringTelemetry[],
  pbrGrids: readonly ChartPbrGridEntry[],
): Readonly<{
  readonly details: readonly TextureCanvasDetail[];
  readonly masks: readonly TextureAlphaMask[];
  readonly charts: Readonly<Record<string, AssetTextureChartPlan>>;
  readonly chartTelemetry: readonly ChartAuthoringTelemetry[];
  readonly pbr?: TexturePbrMaterial;
}> | null => {
  const pbr = synthesizeAtlasPbr(
    prepared.width,
    prepared.height,
    pbrGrids,
    prepared.defaultPbr,
    prepared.renderMode,
  );
  return Object.freeze({
    details: Object.freeze(details),
    masks: Object.freeze(masks),
    charts: Object.freeze(charts),
    chartTelemetry: Object.freeze(chartTelemetry),
    ...(pbr ? { pbr } : {}),
  });
};
