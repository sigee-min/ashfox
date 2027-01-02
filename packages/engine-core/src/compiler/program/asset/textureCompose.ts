import { isSurfaceTilePx } from '../../../../../library/sdk/spec/surface';
import { bakeLeafCluster } from '../../../textures/surface/leafCluster';
import { formatRgbHex } from '../../../textures/color';
import type { RecordEntry } from '../../../project/stdlib/records';
import { fnv1a32 } from '@ashfox/internal-contracts';
import { createLazyValue } from '../../../lazy';
import type { ChartAuthoringTelemetry } from '../../../model/telemetry';
import type {
  TextureAlphaMask,
  TextureCanvasDetail,
  TexturePbrMaterial,
  TextureUsedArea,
} from '../../../model/texture';
import type {
  GrainRecipe,
  ProgramProperty,
  ProgramTextureChart,
  ProgramTextureGrain,
} from '../../../project/program/syntax/contract';
import { modelSchemas } from '../../../project/program/syntax/modelSchema';
import { bakeChartCurvatureMask } from '../../../textures/curvature';
import {
  PRESERVE_RASTER_MAX_DETAILS,
  PRESERVE_RASTER_MAX_TOTAL_DETAILS,
} from '../../../textures/limits';
import { hasRectMargin } from '../../rasterKernel';
import {
  properties,
  readInteger,
  type PaletteRole,
  type TextureExpressionContext,
} from './textureBinding';
import { dispatchPattern } from './texturePatterns';
import { synthesizeAtlasPbr, type ChartPbrGridEntry, type ChartPbrSettings } from './texturePbr';
import {
  applyAoToGrid,
  applyFaceFill,
  applyGrain,
  applyVoxelTone,
  copyMirroredFace,
  createPaintGridFactory,
  fill,
  forEachMutableRampTexel,
  gridDetails,
  maskFor,
  shiftRampTone,
  stampUse,
  type FacePaint,
  paintStamp,
  type AssetTextureChartPlan,
  type EmitDetail,
  type PaintGrid,
  type PaintGridFactory,
  type PaintTone,
  type PatternApplyCtx,
  type TextureRegion,
  type TextureSceneContext,
  type TextureStamp,
} from './textureRaster';
import { applyAoPattern, computeBentAoForChart } from './textureScene';
import { snapshotChartPreGrain, tonalArea } from './textureTelemetry';

// ── Prepared chart & texture contracts ───────────────────────────────────────────────────────

export interface PreparedChart {
  readonly usageId?: string;
  readonly seedKey?: string;
  readonly copy?: boolean;
  readonly paints?: readonly FacePaint[];
  readonly paintKey: string;
  readonly paint: string | RecordEntry<'leaf_cluster'>['value'];
  readonly chart: ProgramTextureChart;
  readonly abiWidth: number;
  readonly abiHeight: number;
  readonly origin: readonly [number, number];
  readonly autoPacked: boolean;
  readonly regions: readonly TextureRegion[];
  readonly coverage: string | null;
  readonly pbr: ChartPbrSettings;
}
export interface PreparedTexture {
  readonly width: number;
  readonly height: number;
  readonly declaredAtlas: readonly [number, number] | null;
  readonly autoPacked: boolean;
  readonly density: 1 | 2 | 4;
  readonly renderMode: 'default' | 'emissive';
  readonly emissionOnly?: number;
  readonly background: string;
  readonly backgroundAlpha: 0 | 255;
  readonly palette: ReadonlyMap<string, PaletteRole>;
  readonly stamps: ReadonlyMap<string, TextureStamp>;
  readonly charts: readonly PreparedChart[];
  readonly grain: Pick<ProgramTextureGrain, 'recipe' | 'seed' | 'span'>;
  readonly tone: 'none' | 'voxel' | 'painterly';
  readonly defaultPbr: ChartPbrSettings;
}

// ── Gutter & cutout masks ────────────────────────────────────────────────────────────────────

const isCutoutChart = (chart: PreparedChart, backgroundAlpha: 0 | 255): boolean =>
  chart.chart.layout === 'flat' && (chart.coverage !== null || backgroundAlpha === 0);

/** The coverage of a chart, and the alpha of the ring around a packed one: clear beside a
 * cut-out, opaque beside a solid island in a clear atlas. */
const emitGutterAlphaMasks = (
  id: string,
  chart: PreparedChart,
  atlasWidth: number,
  atlasHeight: number,
  backgroundAlpha: 0 | 255,
  emit: (mask: TextureAlphaMask) => boolean,
): boolean => {
  const [ox, oy] = chart.origin;
  const { abiWidth: w, abiHeight: h, coverage } = chart;
  if (coverage !== null && !emit(maskFor(id, chart.origin, w, h, coverage))) return false;
  const solid = !isCutoutChart(chart, backgroundAlpha);
  // The ring already has the alpha it needs where the ground has it.
  if (
    solid !== (backgroundAlpha === 0) ||
    (!solid && coverage === null) ||
    !chart.autoPacked ||
    !hasRectMargin(ox, oy, w, h, atlasWidth, atlasHeight)
  )
    return true;
  const horiz = (solid ? '1' : '0').repeat(w + 2);
  const vert = (solid ? '1' : '0').repeat(h);
  return (
    emit(maskFor(`${id}:gtop`, [ox - 1, oy - 1], w + 2, 1, horiz)) &&
    emit(maskFor(`${id}:gbot`, [ox - 1, oy + h], w + 2, 1, horiz)) &&
    emit(maskFor(`${id}:gl`, [ox - 1, oy], 1, h, vert)) &&
    emit(maskFor(`${id}:gr`, [ox + w, oy], 1, h, vert))
  );
};

// ── Chart composition ────────────────────────────────────────────────────────────────────────

type ChartStatement = ProgramTextureChart['statements'][number];
type FaceStatement = Extract<ChartStatement, { kind: 'face' }>;

interface ComposeContext {
  readonly createGrid: PaintGridFactory;
  readonly emitDetail: EmitDetail;
  readonly emitMask: (mask: TextureAlphaMask) => boolean;
  readonly surfaceKey: string;
  readonly prepared: PreparedTexture;
  readonly context: TextureExpressionContext;
  readonly scene: TextureSceneContext | undefined;
  readonly report: TextureExpressionContext['report'];
  readonly usedStamps: Set<string>;
  readonly grainSeed: () => number | null;
}
interface ChartRunState {
  readonly chart: ProgramTextureChart;
  readonly regions: readonly TextureRegion[];
  readonly grid: PaintGrid;
  readonly faceSeen: Set<string>;
  readonly faceGrain: Map<TextureRegion, GrainRecipe>;
  readonly deferredMirrors: {
    readonly statement: FaceStatement;
    readonly region: TextureRegion;
    readonly prop: ProgramProperty;
  }[];
  stampSeen: boolean;
}

const applyPatternStatement = (
  statement: Extract<ChartStatement, { kind: 'pattern' }>,
  state: ChartRunState,
  regions: readonly TextureRegion[],
  compose: ComposeContext,
): boolean => {
  if (state.stampSeen && statement.algorithm !== 'ao')
    return compose.report.reject(
      statement.span,
      'asset.texture.order',
      'Procedural patterns must precede stamp placement.',
    );
  const schema = modelSchemas.patterns[statement.algorithm] ?? modelSchemas.patterns.blotch!;
  const entries = properties(
    statement.properties,
    Object.keys(schema.fields),
    statement.span,
    compose.report,
  );
  if (entries === null) return false;
  const p: PatternApplyCtx = {
    statement,
    entries,
    chartKey: `${compose.surfaceKey}\u0000${state.chart.id}`,
    regions,
    palette: compose.prepared.palette,
    context: compose.context,
    grid: state.grid,
    scene: compose.scene,
  };
  return statement.algorithm === 'ao' ? applyAoPattern(p) : dispatchPattern(statement.algorithm, p);
};

const applyStampStatement = (
  statement: Extract<ChartStatement, { kind: 'stamp' }>,
  state: ChartRunState,
  regions: readonly TextureRegion[],
  compose: ComposeContext,
  root: boolean,
): boolean => {
  state.stampSeen = true;
  if (state.chart.layout === 'box' && root)
    return compose.report.reject(
      statement.span,
      'asset.texture.invalid-scope',
      'Box stamp placement must belong to a face scope.',
    );
  if (regions[0] === undefined) return false;
  compose.usedStamps.add(statement.id);
  stampUse(
    statement,
    regions[0],
    compose.prepared.stamps,
    compose.context,
    state.grid,
    compose.report,
  );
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
    let ok = true;
    if (statement.kind === 'mask')
      ok =
        root ||
        compose.report.reject(
          statement.span,
          'asset.texture.invalid-face',
          'A mask belongs only to chart scope.',
        );
    else if (statement.kind === 'pattern')
      ok = applyPatternStatement(statement, state, regions, compose);
    else if (statement.kind === 'stamp')
      ok = applyStampStatement(statement, state, regions, compose, root);
    else if (statement.kind === 'face') ok = applyFaceStatement(statement, state, compose, root);
    if (!ok) valid = false;
  }
  return valid;
};

const applyFaceStatement = (
  statement: FaceStatement,
  state: ChartRunState,
  compose: ComposeContext,
  root: boolean,
): boolean => {
  if (state.chart.layout !== 'box' || !root)
    return compose.report.reject(
      statement.span,
      'asset.texture.invalid-scope',
      'Face scopes are only valid inside box charts.',
    );
  if (state.faceSeen.has(statement.direction))
    return compose.report.reject(
      statement.span,
      'asset.texture.duplicate-face',
      'A box chart may declare each face scope only once.',
    );
  state.faceSeen.add(statement.direction);
  const region = state.regions.find((c) => c.direction === statement.direction);
  if (region === undefined)
    return compose.report.reject(
      statement.span,
      'asset.texture.invalid-scope',
      'Box face has no geometry-owned region.',
    );
  const seenProps = new Set<string>();
  let fillProp: ProgramProperty | undefined;
  let mirror: ProgramProperty | undefined;
  for (const entry of statement.statements) {
    if (entry.kind === 'grain') state.faceGrain.set(region, entry.recipe!);
    if (entry.kind !== 'property') continue;
    if (seenProps.has(entry.name))
      return compose.report.reject(
        entry.span,
        'asset.texture.duplicate-property',
        `Duplicate face property "${entry.name}".`,
      );
    seenProps.add(entry.name);
    if (entry.name === 'fill') fillProp = entry;
    else if (entry.name === 'mirror') mirror = entry;
  }
  if (
    fillProp !== undefined &&
    !applyFaceFill(fillProp, region, compose.prepared.palette, state.grid, compose.report)
  )
    return false;
  if (mirror !== undefined) {
    state.deferredMirrors.push({ statement, region, prop: mirror });
    return true;
  }
  return runSubStatements(statement.statements, state, [region], compose, false);
};

const painterlyToneAt = (r: TextureRegion, x: number, y: number): PaintTone => {
  const { direction: dir, width: w, height: h } = r;
  if (dir === 'up') return w >= 4 && h >= 4 && x >= 1 && x <= w - 2 && y >= 1 && y <= h - 2 ? 4 : 3;
  if (dir === 'down') return 1;
  if (h <= 2) return y === 0 ? 3 : 2;
  const v = y / (h - 1);
  return v < 0.35 ? 3 : v < 0.75 ? 2 : 1;
};

const applyPatch = (
  grid: PaintGrid,
  patch: FacePaint,
  chart: PreparedChart,
  compose: ComposeContext,
  owner: string,
) => {
  const { x, y, stamp } = patch;
  const { width, height } = stamp;
  for (const frame of patch.alternatives) {
    const output = compose.createGrid(width, height);
    for (let row = 0; row < height; row++) {
      const start = (y + row) * grid.width + x;
      output.values.set(grid.values.subarray(start, start + width), row * width);
      output.tones.set(grid.tones.subarray(start, start + width), row * width);
    }
    paintStamp(output, frame.stamp, 0, 0);
    const detailKey = [owner, stamp.id, patch.second, frame.key].join('/');
    const tile = {
      ...chart,
      autoPacked: true,
      abiWidth: width,
      abiHeight: height,
      origin: frame.origin,
    };
    const { width: atlasWidth, height: atlasHeight, backgroundAlpha } = compose.prepared;
    const ringed =
      gridDetails(output, detailKey, ...frame.origin, compose.emitDetail) &&
      emitGutterAlphaMasks(
        `${detailKey}:coverage`,
        { ...tile, coverage: null },
        atlasWidth,
        atlasHeight,
        backgroundAlpha,
        compose.emitMask,
      );
    if (!ringed) return false;
  }
  paintStamp(grid, stamp, x, y);
  return true;
};

const clearUncovered = (chart: PreparedChart, grid: ChartRunState['grid']) => {
  if (chart.coverage !== null)
    for (let i = 0; i < chart.coverage.length; i += 1)
      if (chart.coverage[i] === '0')
        ((grid.fixed[i] = 1), (grid.values[i] = 0), (grid.tones[i] = 0));
};

const finalizeChart = (
  chart: PreparedChart,
  state: ChartRunState,
  baseRoleId: number,
  compose: ComposeContext,
  detailKey: string,
) => {
  const { grid, faceGrain } = state;
  const { prepared } = compose;
  clearUncovered(chart, grid);
  const chartGrain = chart.chart.statements.find((s) => s.kind === 'grain')?.recipe;
  const fallbackGrain = chartGrain ?? prepared.grain.recipe!;
  const grainFor = (region: TextureRegion) => faceGrain.get(region) ?? fallbackGrain;
  const telemetry = snapshotChartPreGrain(
    chart.chart.id,
    chart.chart.layout,
    grid,
    chart.regions,
    baseRoleId,
  );
  const authoredSides = grid.gradientSide;
  delete grid.gradientSide;
  const seed = compose.grainSeed();
  if (seed === null) return null;
  if (prepared.renderMode === 'emissive' && !prepared.emissionOnly) {
    if (prepared.tone === 'voxel') applyVoxelTone(grid, chart.regions);
    else if (prepared.tone === 'painterly')
      forEachMutableRampTexel(grid, chart.regions, (r, x, y, idx, rid) =>
        shiftRampTone(grid, r, x, y, idx, rid, painterlyToneAt(r, x, y) - 2),
      );
    applyAoToGrid(grid);
  }
  if (
    !applyGrain(
      grid,
      chart.regions,
      grainFor,
      seed,
      chart.seedKey ?? chart.paintKey,
      prepared.grain.span,
      compose.report,
    )
  )
    return null;
  for (const patch of chart.paints ?? [])
    if (!applyPatch(grid, patch, chart, compose, detailKey))
      return compose.report.fail(
        chart.chart.span,
        'asset.texture-budget',
        'Patch variants exceed the texture detail budget.',
      );
  const bentAo =
    prepared.renderMode === 'default' && compose.scene !== undefined
      ? computeBentAoForChart(
          `${compose.surfaceKey}\u0000${chart.chart.id}`,
          chart.abiWidth,
          chart.abiHeight,
          chart.regions,
          compose.scene,
        )
      : undefined;
  const curvature =
    chart.pbr.edgeWear > 0 || bentAo !== undefined
      ? bakeChartCurvatureMask(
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
        )
      : undefined;
  const ok =
    gridDetails(grid, detailKey, chart.origin[0], chart.origin[1], compose.emitDetail) &&
    emitGutterAlphaMasks(
      `${detailKey}:coverage`,
      chart,
      prepared.width,
      prepared.height,
      prepared.backgroundAlpha,
      compose.emitMask,
    );
  if (!ok)
    return compose.report.fail(
      chart.chart.span,
      'asset.texture-budget',
      'Texture raster layers exceed the bounded detail budget.',
    );
  return {
    telemetry: { ...telemetry, tonalArea: tonalArea(grid, chart.regions, authoredSides) },
    pbrGrid: {
      origin: chart.origin,
      width: chart.abiWidth,
      height: chart.abiHeight,
      pbr: chart.pbr,
      grid,
      regions: chart.regions,
      regionGrains: chart.regions.map(grainFor),
      seed: (seed ^ fnv1a32(chart.seedKey ?? chart.paintKey)) >>> 0,
      ...(curvature ? { curvature } : {}),
    } satisfies ChartPbrGridEntry,
  };
};

// A cluster owns the full colour and coverage tile. Rasterize only after
// atlas packing has checked the chart dimensions and total texture budget.
const paintChart = (chart: PreparedChart, compose: ComposeContext) => {
  const grid = compose.createGrid(chart.abiWidth, chart.abiHeight);
  const { paint } = chart;
  if (typeof paint === 'string') {
    const baseRoleId = grid.roleIds.get(paint);
    if (baseRoleId === undefined) throw new Error(`Missing prepared chart fill ${paint}`);
    fill(grid, 0, 0, chart.abiWidth, chart.abiHeight, baseRoleId, 2);
    return { grid, baseRoleId, coverage: chart.coverage };
  }
  if (!isSurfaceTilePx(paint.size))
    return compose.report.fail(
      chart.chart.span,
      'asset.texture.chart-size-mismatch',
      'A leaf cluster requires a supported surface tile size.',
    );
  const { rgba } = bakeLeafCluster(paint, paint.size);
  const ids = new Map<string, number>();
  const roles = [...grid.roles];
  let coverage = '';
  for (let i = 0; i < grid.values.length; i++) {
    const offset = i * 4;
    const opaque = rgba[offset + 3]! >= 128;
    coverage += opaque ? '1' : '0';
    if (!opaque) continue;
    const color = formatRgbHex(rgba[offset]!, rgba[offset + 1]!, rgba[offset + 2]!);
    if (!ids.has(color)) ids.set(color, roles.push({ kind: 'color', color }) - 1);
    if (roles.length > 65536)
      return compose.report.fail(
        chart.chart.span,
        'asset.texture-budget',
        'Chart palette exceeds the paint grid capacity.',
      );
    grid.values[i] = ids.get(color)!;
  }
  return { grid: { ...grid, roles }, baseRoleId: 0, coverage };
};

const applyChart = (chart: PreparedChart, compose: ComposeContext, detailKey: string) => {
  const painted = paintChart(chart, compose);
  if (!painted) return null;
  const { grid, baseRoleId, coverage } = painted;
  const state: ChartRunState = {
    chart: chart.chart,
    regions: chart.regions,
    grid,
    faceSeen: new Set<string>(),
    faceGrain: new Map<TextureRegion, GrainRecipe>(),
    deferredMirrors: [],
    stampSeen: false,
  };
  if (
    !runSubStatements(chart.chart.statements, state, chart.regions, compose, true) ||
    compose.report.bad
  )
    return null;
  const mirroredDirs = new Set(state.deferredMirrors.map((e) => e.statement.direction));
  for (const item of state.deferredMirrors) {
    const srcName = item.prop.value.kind === 'name' ? item.prop.value.value : '';
    if (mirroredDirs.has(srcName as FaceStatement['direction']))
      return compose.report.fail(
        item.prop.value.span,
        'asset.texture.invalid-mirror',
        'Face mirror cannot target another mirrored face.',
      );
    if (
      !copyMirroredFace(
        item.prop,
        item.statement.direction,
        item.region,
        state.regions,
        state.grid,
        compose.report,
      ) ||
      !runSubStatements(item.statement.statements, state, [item.region], compose, false)
    )
      return null;
  }
  return compose.report.bad
    ? null
    : finalizeChart({ ...chart, coverage }, state, baseRoleId, compose, detailKey);
};

/** What the packer placed for a chart: its net, and a tile for each paint variant. */
const usedAreas = (chart: PreparedChart): TextureUsedArea[] => {
  const { abiWidth: width, abiHeight: height, coverage } = chart;
  const [x, y] = chart.origin;
  const tiles = (chart.paints ?? []).flatMap((paint) => paint.alternatives);
  return [
    { x, y, width, height, ...(coverage !== null && { bits: coverage }) },
    ...tiles.map(({ origin: [u, v], stamp }) => ({
      x: u,
      y: v,
      width: stamp.width,
      height: stamp.height,
    })),
  ];
};

export const composeTextureCharts = (
  prepared: PreparedTexture,
  context: TextureExpressionContext,
  owner: string,
  surfaceKey: string,
  scene: TextureSceneContext,
  paintUses: ReadonlyMap<string, number>,
): Readonly<{
  readonly details: readonly TextureCanvasDetail[];
  readonly masks: readonly TextureAlphaMask[];
  readonly used: readonly TextureUsedArea[];
  readonly charts: Readonly<Record<string, AssetTextureChartPlan>>;
  readonly chartTelemetry: readonly ChartAuthoringTelemetry[];
  readonly pbr?: TexturePbrMaterial;
}> | null => {
  const { report } = context;
  const details: TextureCanvasDetail[] = [];
  const masks: TextureAlphaMask[] = [];
  const emitBounded = <T>(layer: T[], value: T): boolean => {
    if (
      layer.length >= PRESERVE_RASTER_MAX_DETAILS ||
      details.length + masks.length >= PRESERVE_RASTER_MAX_TOTAL_DETAILS
    )
      return false;
    layer.push(value);
    return true;
  };
  const chartTelemetry: ChartAuthoringTelemetry[] = [];
  const pbrGrids: ChartPbrGridEntry[] = [];
  const charts = Object.create(null) as Record<string, AssetTextureChartPlan>;
  const compose: ComposeContext = {
    emitDetail: (d) => emitBounded(details, d),
    emitMask: (m) => emitBounded(masks, m),
    surfaceKey,
    prepared,
    context,
    scene,
    report,
    createGrid: createPaintGridFactory(prepared.palette),
    usedStamps: new Set<string>(),
    grainSeed: createLazyValue(() => {
      const seed =
        prepared.grain.seed === null
          ? 0n
          : readInteger(prepared.grain.seed.value, context, 'plain', prepared.grain.seed.span);
      if (seed === null || seed < 0n || seed > 0xffffffffn)
        return report.fail(
          prepared.grain.seed?.value.span ?? prepared.grain.span,
          'asset.texture.invalid-grain',
          'Grain seed must be an unsigned 32-bit integer.',
        );
      return Number(seed);
    }),
  };
  for (const chart of prepared.charts) {
    const key = chart.paintKey;
    const detailKey = (paintUses?.get(key) ?? 1) > 1 ? `${owner}:@:${key}` : key;
    const result = applyChart(chart, compose, detailKey);
    if (result === null) return null;
    chartTelemetry.push(result.telemetry);
    pbrGrids.push(result.pbrGrid);
    const id = chart.usageId ?? chart.chart.id;
    charts[id] = {
      ...(typeof chart.paint !== 'string' ? { leafCluster: true } : {}),
      paints: chart.paints,
      id,
      layout: chart.chart.layout,
      origin: chart.origin,
      width: chart.abiWidth,
      height: chart.abiHeight,
      density: prepared.density,
    };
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
  const used = prepared.charts.flatMap(usedAreas);
  const pbr = synthesizeAtlasPbr(
    prepared.width,
    prepared.height,
    pbrGrids,
    used,
    prepared.defaultPbr,
    prepared.renderMode,
  );
  return {
    details,
    masks,
    used,
    charts,
    chartTelemetry,
    ...(pbr ? { pbr } : {}),
  };
};
