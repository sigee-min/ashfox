import { createLazyValue } from '../../../../lazy';
import type { ChartAuthoringTelemetry, GrainMode } from '../../../../model/telemetry';
import type {
  TextureAlphaMask,
  TextureCanvasDetail,
  TexturePbrMaterial,
} from '../../../../model/texture';
import type {
  ProgramProperty,
  ProgramTextureChart,
} from '../../../../project/program/syntax/contract';
import { modelSchemas } from '../../../../project/program/syntax/modelSchema';
import type { SourceSpan } from '../../../../project/source/contract';
import { bakeChartCurvatureMask, type ChartCurvatureMask } from '../../../../textures/curvature';
import {
  applyAoToGrid,
  applyFaceFill,
  applyGrainModes,
  applyPattern,
  applyVoxelTone,
  copyMirroredFace,
  createAtlasLayers,
  createPaintGridFactory,
  fill,
  gridDetails,
  paint,
  readGrainModeProperty,
  roleId,
  type AtlasLayers,
  type FaceDirection,
  type PaintGrid,
  type PaintGridFactory,
  type PaintTone,
  type PatternSettings,
  type TextureRegion,
  type TextureSceneContext,
} from './raster';
import {
  applyBorderPattern,
  applyEdgePattern,
  applyGradientPattern,
  applyStripePattern,
} from './patterns';
import {
  hashText,
  properties,
  propertyIssue,
  readInteger,
  type AssetTextureChartPlan,
  type TextureExpressionContext,
  type TextureReporter,
} from './contract';
import { readRole, type PaletteRole } from './palette';
import { stampUse } from './stamps';

import {
  PreparedChart,
  PreparedTexture,
  PatternStatement,
  applyAoPattern,
  computeBentAoForChart,
} from './ao';
import {
  isCutoutChart,
  emitGutterAlphaMasks,
  createChartDetailEmitter,
  tonalArea,
  snapshotChartPreGrain,
  ChartPbrGridEntry,
  synthesizeAtlasPbr,
} from './pbr';

// ── Pattern statement dispatch ───────────────────────────────────────────────────────────────

const readBlotchScale = (
  expression: ProgramProperty['value'],
  context: TextureExpressionContext,
  report: TextureReporter,
  fallback: SourceSpan,
): readonly [number, number, number] | null => {
  if (
    expression.kind !== 'vector' ||
    !Array.isArray(expression.values) ||
    expression.values.length !== 3
  ) {
    report.report(
      expression.span ?? fallback,
      'asset.texture.invalid-vector',
      'Pattern scale requires three texel scalars.',
    );
    return null;
  }
  const result: number[] = [];
  for (const entry of expression.values) {
    const value = context.evaluate(entry, 'texel');
    if (
      value?.kind !== 'number' ||
      value.value.unit !== 'texel' ||
      value.value.denominator !== 1n
    ) {
      report.report(
        entry.span,
        'asset.texture.invalid-vector',
        'Pattern scale requires integral texel scalars.',
      );
      return null;
    }
    const converted = Number(value.value.numerator);
    if (!Number.isSafeInteger(converted)) {
      report.report(
        entry.span,
        'asset.texture.invalid-vector',
        'Pattern scale exceeds the safe texel range.',
      );
      return null;
    }
    result.push(converted);
  }
  return [result[0]!, result[1]!, result[2]!] as const;
};

const readBlotchSettings = (
  statement: PatternStatement,
  palette: ReadonlyMap<string, PaletteRole>,
  context: TextureExpressionContext,
  report: TextureReporter,
): PatternSettings | null => {
  const entries = properties(
    statement.properties,
    Object.keys(modelSchemas.patterns.blotch!.fields),
    statement.span,
    report.path,
    propertyIssue(report),
  );
  if (entries === null) return null;
  const paintProp = entries.get('paint');
  const densityProp = entries.get('density');
  if (paintProp === undefined || densityProp === undefined) {
    report.report(
      statement.span,
      'asset.texture.missing-property',
      'Blotch pattern is incomplete.',
    );
    return null;
  }
  const selected = readRole(
    paintProp.value,
    palette,
    true,
    report.path,
    propertyIssue(report),
    paintProp.span,
  );
  const scaleProp = entries.get('scale');
  const scaleValue = scaleProp
    ? readBlotchScale(scaleProp.value, context, report, scaleProp.span)
    : ([1, 1, 1] as const);
  const densityEval = context.evaluate(densityProp.value, 'ratio');
  const densityValue =
    densityEval?.kind === 'number' &&
    densityEval.value.unit === 'ratio' &&
    densityEval.value.denominator > 0n
      ? {
          numerator: densityEval.value.numerator,
          denominator: densityEval.value.denominator,
        }
      : null;
  if (densityValue === null) {
    report.report(
      densityProp.value.span ?? densityProp.span,
      'asset.texture.invalid-ratio',
      'Pattern density requires a ratio.',
    );
  }
  const phaseProp = entries.get('phase');
  const phaseValue = phaseProp
    ? readInteger(
        phaseProp.value,
        context,
        'plain',
        report.path,
        propertyIssue(report),
        phaseProp.span,
      )
    : 0n;
  if (selected === null || scaleValue === null || densityValue === null || phaseValue === null)
    return null;
  if (
    !scaleValue.every((v) => v >= 1 && v <= 128) ||
    phaseValue < 0n ||
    phaseValue > 0xffffffffn ||
    densityValue.numerator < 0n ||
    densityValue.numerator > densityValue.denominator
  ) {
    report.report(
      statement.span,
      'asset.texture.invalid-pattern',
      'Blotch settings are outside their closed bounds.',
    );
    return null;
  }
  return {
    paint: selected.name,
    scale: scaleValue,
    density: densityValue,
    phase: Number(phaseValue),
  };
};

const applyPatternStatement = (
  statement: PatternStatement,
  chartKey: string,
  stampSeen: boolean,
  regions: readonly TextureRegion[],
  prepared: PreparedTexture,
  context: TextureExpressionContext,
  grid: PaintGrid,
  scene: TextureSceneContext | undefined,
  report: TextureReporter,
): boolean => {
  if (stampSeen && statement.algorithm !== 'ao') {
    report.report(
      statement.span,
      'asset.texture.order',
      'Procedural patterns must precede stamp placement.',
    );
    return false;
  }
  if (statement.algorithm === 'gradient') {
    return applyGradientPattern(
      statement,
      chartKey,
      regions,
      prepared.palette,
      context,
      grid,
      scene,
      report,
    );
  }
  if (statement.algorithm === 'border') {
    return applyBorderPattern(statement, regions, prepared.palette, context, grid, report);
  }
  if (statement.algorithm === 'stripe') {
    return applyStripePattern(statement, regions, prepared.palette, context, grid, report);
  }
  if (statement.algorithm === 'ao') {
    return applyAoPattern(statement, chartKey, regions, context, grid, scene, report);
  }
  if (statement.algorithm === 'edge') {
    return applyEdgePattern(statement, regions, context, grid, report);
  }
  const settings = readBlotchSettings(statement, prepared.palette, context, report);
  return (
    settings !== null &&
    applyPattern(grid, regions, settings, propertyIssue(report), report.path, statement.span)
  );
};

// ── Chart composition ────────────────────────────────────────────────────────────────────────

type ChartStatement = ProgramTextureChart['statements'][number];
type FaceStatement = Extract<ChartStatement, { kind: 'face' }>;

interface ComposeContext {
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

interface ChartRunState {
  readonly chart: ProgramTextureChart;
  readonly regions: readonly TextureRegion[];
  readonly grid: PaintGrid;
  readonly faceSeen: Set<string>;
  readonly faceGrain: Map<TextureRegion, GrainMode>;
  readonly deferredMirrors: {
    readonly statement: FaceStatement;
    readonly region: TextureRegion;
    readonly prop: ProgramProperty;
  }[];
  stampSeen: boolean;
}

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
        const rid = grid.values[index]!;
        if (grid.roles[rid]?.kind !== 'ramp') continue;
        const delta = painterlyToneAt(r.direction, x, y, r.width, r.height) - 2;
        paint(
          grid,
          r.x + x,
          r.y + y,
          rid,
          Math.max(0, Math.min(4, grid.tones[index]! + delta)) as PaintTone,
        );
      }
    }
  }
};

const runOneStatement = (
  statement: ChartStatement,
  state: ChartRunState,
  regions: readonly TextureRegion[],
  compose: ComposeContext,
  root: boolean,
): boolean => {
  if (statement.kind === 'property') return true;
  if (statement.kind === 'mask') {
    if (!root) {
      compose.report.report(
        statement.span,
        'asset.texture.invalid-face',
        'A mask belongs only to chart scope.',
      );
      return false;
    }
    return true;
  }
  if (statement.kind === 'pattern') {
    return applyPatternStatement(
      statement,
      `${compose.surfaceKey}\u0000${state.chart.id}`,
      state.stampSeen,
      regions,
      compose.prepared,
      compose.context,
      state.grid,
      compose.scene,
      compose.report,
    );
  }
  if (statement.kind === 'stamp') {
    state.stampSeen = true;
    if (state.chart.layout === 'box' && root) {
      compose.report.report(
        statement.span,
        'asset.texture.invalid-scope',
        'Box stamp placement must belong to a face scope.',
      );
      return false;
    }
    const region = regions[0];
    if (region === undefined) return false;
    compose.usedStamps.add(statement.id);
    stampUse(
      statement,
      region,
      compose.prepared.stamps,
      compose.context,
      compose.prepared.palette,
      state.grid,
      compose.report,
    );
    return true;
  }
  if (statement.kind === 'face') return applyFaceStatement(statement, state, compose, root);
  return true;
};

const runSubStatements = (
  statements: readonly ChartStatement[],
  state: ChartRunState,
  regions: readonly TextureRegion[],
  compose: ComposeContext,
  root: boolean,
): boolean => {
  let valid = true;
  for (const statement of statements) {
    if (!runOneStatement(statement, state, regions, compose, root)) valid = false;
  }
  return valid;
};

const validateFaceProps = (
  statement: FaceStatement,
  region: TextureRegion,
  state: ChartRunState,
  compose: ComposeContext,
): Readonly<{
  readonly ok: boolean;
  readonly mirror: ProgramProperty | undefined;
}> => {
  const byName = new Map<string, ProgramProperty>();
  for (const entry of statement.statements) {
    if (entry.kind !== 'property') continue;
    if (byName.has(entry.name)) {
      compose.report.report(
        entry.span,
        'asset.texture.duplicate-property',
        `Duplicate face property "${entry.name}".`,
      );
      return { ok: false, mirror: undefined };
    }
    byName.set(entry.name, entry);
  }
  const grain = readGrainModeProperty(statement.statements, compose.report);
  if (grain === null) return { ok: false, mirror: undefined };
  if (grain !== undefined) state.faceGrain.set(region, grain);
  const fillProp = byName.get('fill');
  if (
    fillProp !== undefined &&
    !applyFaceFill(fillProp, region, compose.prepared.palette, state.grid, compose.report)
  ) {
    return { ok: false, mirror: undefined };
  }
  return { ok: true, mirror: byName.get('mirror') };
};

const applyFaceStatement = (
  statement: FaceStatement,
  state: ChartRunState,
  compose: ComposeContext,
  root: boolean,
): boolean => {
  if (state.chart.layout !== 'box' || !root) {
    compose.report.report(
      statement.span,
      'asset.texture.invalid-scope',
      'Face scopes are only valid inside box charts.',
    );
    return false;
  }
  if (state.faceSeen.has(statement.direction)) {
    compose.report.report(
      statement.span,
      'asset.texture.duplicate-face',
      'A box chart may declare each face scope only once.',
    );
    return false;
  }
  state.faceSeen.add(statement.direction);
  const region = state.regions.find((candidate) => candidate.direction === statement.direction);
  if (region === undefined) {
    compose.report.report(
      statement.span,
      'asset.texture.invalid-scope',
      'Box face has no geometry-owned region.',
    );
    return false;
  }
  const checked = validateFaceProps(statement, region, state, compose);
  if (!checked.ok) return false;
  if (checked.mirror !== undefined) {
    state.deferredMirrors.push({ statement, region, prop: checked.mirror });
    return true;
  }
  return runSubStatements(statement.statements, state, [region], compose, false);
};

const applyDeferredMirrors = (state: ChartRunState, compose: ComposeContext): boolean => {
  const mirroredDirs = new Set(state.deferredMirrors.map((entry) => entry.statement.direction));
  for (const item of state.deferredMirrors) {
    const srcName = item.prop.value.kind === 'name' ? item.prop.value.value : '';
    if (mirroredDirs.has(srcName as FaceStatement['direction'])) {
      compose.report.report(
        item.prop.value.span,
        'asset.texture.invalid-mirror',
        'Face mirror cannot target another mirrored face.',
      );
      return false;
    }
    if (
      !copyMirroredFace(
        item.prop,
        item.statement.direction,
        item.region,
        state.regions,
        state.grid,
        compose.report,
      )
    ) {
      return false;
    }
    if (!runSubStatements(item.statement.statements, state, [item.region], compose, false))
      return false;
  }
  return true;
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

const finalizeChartResult = (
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
  const { layers, prepared } = compose;
  const { emitDetail, emitGutter } = createChartDetailEmitter(
    chart,
    prepared.width,
    prepared.height,
    prepared.backgroundAlpha,
    detailKey,
    layers.emitDetail,
  );
  const curvature = buildChartCurvature(
    `${compose.surfaceKey}\u0000${chart.chart.id}`,
    chart,
    grid,
    compose.scene,
    prepared.renderMode,
  );
  const ok =
    gridDetails(grid, detailKey, chart.origin[0], chart.origin[1], emitDetail) &&
    emitGutter() &&
    emitGutterAlphaMasks(
      `${detailKey}:coverage`,
      chart,
      prepared.width,
      prepared.height,
      prepared.backgroundAlpha,
      layers.emitMask,
    );
  if (!ok) {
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
      isCutout: isCutoutChart(chart, prepared.backgroundAlpha),
      ...(curvature ? { curvature } : {}),
    },
  });
};

const applyChart = (
  chart: PreparedChart,
  compose: ComposeContext,
  owner: string,
): ReturnType<typeof finalizeChartResult> => {
  const grid = compose.createGrid(chart.abiWidth, chart.abiHeight);
  const baseRoleId = roleId(grid, chart.fillRole);
  if (baseRoleId === null) throw new Error(`Missing prepared chart fill ${chart.fillRole}`);
  fill(grid, 0, 0, chart.abiWidth, chart.abiHeight, baseRoleId, 2);
  const chartGrain = readGrainModeProperty(chart.chart.statements, compose.report);
  if (chartGrain === null) return null;
  const state: ChartRunState = {
    chart: chart.chart,
    regions: chart.regions,
    grid,
    faceSeen: new Set<string>(),
    faceGrain: new Map<TextureRegion, GrainMode>(),
    deferredMirrors: [],
    stampSeen: false,
  };
  if (
    !runSubStatements(chart.chart.statements, state, chart.regions, compose, true) ||
    compose.report.bad
  ) {
    return null;
  }
  if (!applyDeferredMirrors(state, compose) || compose.report.bad) return null;
  return finalizeChartResult(chart, grid, baseRoleId, state.faceGrain, chartGrain, compose, owner);
};

const readGrainSeed = (
  prepared: PreparedTexture,
  context: TextureExpressionContext,
  report: TextureReporter,
): number | null => {
  const seed =
    prepared.grain.seed === null
      ? 0n
      : readInteger(
          prepared.grain.seed.value,
          context,
          'plain',
          report.path,
          propertyIssue(report),
          prepared.grain.seed.span,
        );
  if (seed === null || seed < 0n || seed > 0xffffffffn) {
    report.report(
      prepared.grain.seed?.value.span ?? prepared.grain.span,
      'asset.texture.invalid-grain',
      'Grain seed must be an unsigned 32-bit integer.',
    );
    return null;
  }
  return Number(seed);
};

export const composeTextureCharts = (
  prepared: PreparedTexture,
  context: TextureExpressionContext,
  owner: string,
  report: TextureReporter,
  surfaceKey = owner,
  scene?: TextureSceneContext,
  paintUses?: ReadonlyMap<string, number>,
): Readonly<{
  readonly details: readonly TextureCanvasDetail[];
  readonly masks: readonly TextureAlphaMask[];
  readonly charts: Readonly<Record<string, AssetTextureChartPlan>>;
  readonly chartTelemetry: readonly ChartAuthoringTelemetry[];
  readonly pbr?: TexturePbrMaterial;
}> | null => {
  const layers = createAtlasLayers();
  const chartTelemetry: ChartAuthoringTelemetry[] = [];
  const pbrGrids: ChartPbrGridEntry[] = [];
  const charts = Object.create(null) as Record<string, AssetTextureChartPlan>;
  const compose: ComposeContext = {
    layers,
    surfaceKey,
    prepared,
    context,
    scene,
    report,
    createGrid: createPaintGridFactory(prepared.palette),
    usedStamps: new Set<string>(),
    grainSeed: createLazyValue(() => readGrainSeed(prepared, context, report)),
  };
  for (const chart of prepared.charts) {
    const key = chart.paintKey;
    const detailKey = (paintUses?.get(key) ?? 1) > 1 ? owner + ':@:' + key : key;
    const result = applyChart(chart, compose, detailKey);
    if (result === null) return null;
    chartTelemetry.push(result.telemetry);
    pbrGrids.push(result.pbrGrid);
    charts[chart.chart.id] = Object.freeze({
      id: chart.chart.id,
      layout: chart.chart.layout,
      origin: chart.origin,
      width: chart.abiWidth,
      height: chart.abiHeight,
      density: prepared.density,
      coverage: chart.coverage,
      span: chart.chart.span,
    });
  }
  let unused = false;
  for (const [name, stamp] of prepared.stamps) {
    if (compose.usedStamps.has(name)) continue;
    report.report(
      stamp.span ?? report.owner,
      'asset.texture.unused-stamp',
      `Stamp "${name}" is declared but never placed on any chart or face.`,
    );
    unused = true;
  }
  if (unused) return null;
  const pbr = synthesizeAtlasPbr(
    prepared.width,
    prepared.height,
    pbrGrids,
    prepared.defaultPbr,
    prepared.renderMode,
  );
  return Object.freeze({
    details: Object.freeze(layers.details),
    masks: Object.freeze(layers.masks),
    charts: Object.freeze(charts),
    chartTelemetry: Object.freeze(chartTelemetry),
    ...(pbr ? { pbr } : {}),
  });
};
