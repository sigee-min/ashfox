import type {
  TextureAlphaMask,
  TextureCanvasDetail,
  TexturePbrMaterial,
} from '../../../../model/texture';
import {
  applyCurvatureOklch,
  bakeChartCurvatureMask,
  type ChartCurvatureMask,
} from '../../../../textures/curvature';
import { computeBentAoForChart } from './ao';
import type { PreparedChart } from './chart';
import { createChartDetailEmitter, emitGutterAlphaMasks, isCutoutChart } from './bleed';
import type { AssetTextureChartPlan } from './contract';
import type { TextureExpressionContext } from './expressions';
import { applyGrainModes, applyVoxelTone } from './grain';
import { synthesizeAtlasPbr, type ChartPbrGridEntry } from './pbr';
import type { PreparedTexture } from './prepare';
import {
  applyAoToGrid,
  type AtlasLayers,
  type EmitDetail,
  gridDetails,
  type PaintGrid,
  type PaintGridFactory,
  type TextureRegion,
  type TextureSceneContext,
} from './raster';
import { propertyIssue, type TextureReporter } from './report';
import { snapshotChartPreGrain } from './telemetry';
import type { ChartAuthoringTelemetry, GrainMode } from '../../../../model/telemetry';
import { tonalArea } from './roleDepth';
import { applyPainterlyTone, painterlyAlbedo } from './tone';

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
      if (grid.eyePixels.size) grid.eyePixels.delete(index);
      grid.tones[index] = 0;
    }
  }
};

const applyToneAndGrain = (
  grid: PaintGrid,
  chart: PreparedChart,
  modeFor: (region: TextureRegion) => GrainMode,
  compose: ComposeContext,
  paintKey: string,
): number | null => {
  // Directional tone and contact AO are baked into base colour only for unlit (emissive)
  // targets. Lit textures leave face shading to the engine and keep AO in the ORM map.
  if (compose.prepared.renderMode === 'emissive') {
    if (compose.prepared.tone === 'voxel') applyVoxelTone(grid, chart.regions);
    else if (compose.prepared.tone === 'painterly') applyPainterlyTone(grid, chart.regions);
    applyAoToGrid(grid);
  }
  const seed = compose.grainSeed();
  if (seed === null) return null;
  const ok = applyGrainModes(
    grid,
    chart.regions,
    modeFor,
    seed,
    paintKey,
    compose.report.path,
    compose.prepared.grain.span,
    propertyIssue(compose.report),
  );
  return ok ? seed : null;
};

const RELIEF_PATTERNS: ReadonlySet<string> = new Set(['stripe', 'edge']);

const hasReliefStatement = (
  statements: readonly PreparedChart['chart']['statements'][number][],
): boolean =>
  statements.some(
    (stmt) =>
      stmt.kind === 'stamp' ||
      (stmt.kind === 'pattern' && RELIEF_PATTERNS.has(stmt.algorithm)) ||
      (stmt.kind === 'face' && hasReliefStatement(stmt.statements)),
  );

const hasChartReliefSignal = (chart: PreparedChart, grid: PaintGrid): boolean => {
  if (hasReliefStatement(chart.chart.statements)) return true;
  for (let i = 0; i < grid.fixed.length; i += 1) {
    if (grid.fixed[i]! > 0) return true;
  }
  return false;
};

const splitDetailWithCurvature = (
  detail: TextureCanvasDetail,
  origin: readonly [number, number],
  chartWidth: number,
  grid: PaintGrid,
  curvature: ChartCurvatureMask,
  edgeWear: number,
  emit: EmitDetail,
): boolean => {
  const lx0 = detail.x - origin[0];
  const ly = detail.y - origin[1];
  let runStart = 0;
  let runColor = '';
  for (let dx = 0; dx < detail.width; dx += 1) {
    const idx = ly * chartWidth + lx0 + dx;
    const color =
      grid.fixed[idx] !== 0
        ? detail.color
        : applyCurvatureOklch(
            detail.color,
            curvature.convex[idx]!,
            curvature.concave[idx]!,
            edgeWear,
          );
    if (dx === 0) {
      runColor = color;
    } else if (color !== runColor) {
      if (
        !emit(
          Object.freeze({
            ...detail,
            id: `${detail.id}:${runStart}`,
            color: runColor,
            x: detail.x + runStart,
            width: dx - runStart,
          }),
        )
      )
        return false;
      runStart = dx;
      runColor = color;
    }
  }
  return emit(
    Object.freeze({
      ...detail,
      id: runStart === 0 ? detail.id : `${detail.id}:${runStart}`,
      color: runColor,
      x: detail.x + runStart,
      width: detail.width - runStart,
    }),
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
  const wear = chart.pbr.edgeWear;
  const emit: EmitDetail =
    curvature && wear > 0
      ? (detail) =>
          splitDetailWithCurvature(
            detail,
            chart.origin,
            chart.abiWidth,
            grid,
            curvature,
            wear,
            emitDetail,
          )
      : emitDetail;
  if (!gridDetails(grid, paintKey, chart.origin[0], chart.origin[1], emit)) return null;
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
  paintKey: string,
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
  const hasRelief = hasChartReliefSignal(chart, grid);
  const seed = applyToneAndGrain(grid, chart, modeFor, compose, paintKey);
  if (seed === null) return null;
  const albedo =
    compose.prepared.renderMode === 'default' && compose.prepared.tone === 'painterly'
      ? painterlyAlbedo(grid, chart.regions, seed)
      : grid;
  const curvature = composeChartDetailsAndMask(chart, albedo, compose, paintKey);
  if (curvature === null) {
    compose.report.report(
      chart.chart.span,
      'asset.texture-budget',
      'Texture raster layers exceed the bounded detail budget.',
    );
    return null;
  }
  return Object.freeze({
    telemetry: Object.freeze({ ...telemetry, tonalArea: tonalArea(albedo, chart.regions) }),
    pbrGrid: {
      origin: chart.origin,
      width: chart.abiWidth,
      height: chart.abiHeight,
      pbr: chart.pbr,
      grid,
      regions: chart.regions,
      regionGrainModes: chart.regions.map(modeFor),
      baseRoleId,
      seed,
      hasRelief,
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
