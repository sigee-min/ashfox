import {
  choices,
  compareText,
  declFailure,
  type DiagnosticDetails,
} from '@ashfox/internal-contracts';
import { deepFreeze, freeze } from '../../../immutable';
import type { AssetId, TextureAsset } from '../../../model';
import { cylinderChartBox } from '../../../model/cylinderLayout';
import { sealCanonicalTextureRaster, type TextureRaster } from '../../../model/texture';
import type { AssetDiagnostic } from '../../../project/program/asset/contract';
import type {
  ProgramProperty,
  ProgramTextureChart,
  ProgramTextureDecl,
  ProgramTextureGrain,
  ProgramTexturePalette,
  ProgramTextureStampDecl,
} from '../../../project/program/syntax/contract';
import { CHART_PROPERTY_KEYS } from '../../../project/program/syntax/contract';
import { modelSchemas } from '../../../project/program/syntax/modelSchema';
import type { SourceSpan } from '../../../project/source/contract';
import { docsHint } from '../../../project/source/suggest';
import { sha256Digest } from '../../../provenance/digest';
import { AUTO_ATLAS_GUTTER_PX } from '../../../textures/atlas/contract';
import { packMaxRectsAtlas } from '../../../textures/atlas/maxRects';
import { TEXTURE_MAX_RESOLUTION } from '../../../textures/limits';
import { sampleMask } from '../../../textures/shape/mask';
import { encodeCanonicalPngSummary } from '../../../textures/textureRecipe/png';
import { rasterizeTextureSpec } from '../../../textures/textureRecipe/raster';
import { geometrySizeMessage, positiveIntegral } from './geometry';
import {
  ASSET_BUDGET,
  compareDiagnostics,
  withStyleSources,
  type InstantiatedAssetIr,
  type InstantiatedComponentInstance,
  type InstantiatedGeometryNode,
  type InstantiatedSurfaceBinding,
  type TypedAssetHir,
  type TypedSurface,
  type TypedSurfaceContract,
} from './ir';
import * as textureCompose from './textureCompose';
import {
  buildTextureSceneContext,
  DEFAULT_CHART_PBR,
  readPbrProperties,
  type ChartPbrSettings,
  type PreparedChart,
  type PreparedTexture,
} from './textureCompose';
import {
  boxRegions,
  createTextureExpressionContext,
  createTextureReporter,
  integerContract,
  lowerInlinePaint,
  ownEntries,
  prepareStamps,
  properties,
  propertyIssue,
  readInteger,
  readPalette,
  readRole,
  readTexelVector,
  surfacePayload,
  type AssetTextureIssue,
  type AssetTexturePlan,
  type AssetTextureUsage,
  type PaletteRole,
  type TextureExpressionContext,
  type TextureRegion,
  type TextureReporter,
  type TextureSceneContext,
} from './textureRaster';
import {
  isAssetNumberValueShape,
  toAssetCanonicalNumber,
  type AssetNumberValue,
  type AssetValue,
} from './value';

// ── Atlas packing & overlap detection ────────────────────────────────────────────────────────

const packCharts = (
  items: readonly Readonly<{
    readonly id: string;
    readonly width: number;
    readonly height: number;
  }>[],
  explicitAtlas: readonly [number, number] | null,
): Readonly<{
  readonly atlas: readonly [number, number];
  readonly origins: ReadonlyMap<string, readonly [number, number]>;
}> | null => {
  const pad = Math.max(0, Math.ceil(AUTO_ATLAS_GUTTER_PX / 2));
  const packed = packMaxRectsAtlas(items, {
    gutterPx: pad * 2,
    borderMarginPx: pad,
    minDim: 16,
    maxDim: TEXTURE_MAX_RESOLUTION,
    explicitSize: explicitAtlas,
  });
  if (!packed) return null;
  const origins = new Map<string, readonly [number, number]>();
  for (const [id, placement] of packed.placements) {
    origins.set(id, Object.freeze([placement.x, placement.y] as const));
  }
  return Object.freeze({ atlas: Object.freeze([packed.width, packed.height] as const), origins });
};

const updateSegmentTree = (
  cover: Int32Array,
  maximum: Int32Array,
  node: number,
  left: number,
  right: number,
  low: number,
  high: number,
  delta: number,
): void => {
  if (high <= left || right <= low) return;
  if (low <= left && right <= high) cover[node]! += delta;
  else {
    const middle = Math.floor((left + right) / 2);
    updateSegmentTree(cover, maximum, node * 2, left, middle, low, high, delta);
    updateSegmentTree(cover, maximum, node * 2 + 1, middle, right, low, high, delta);
  }
  maximum[node] =
    cover[node]! + (right - left === 1 ? 0 : Math.max(maximum[node * 2]!, maximum[node * 2 + 1]!));
};

const hasChartOverlap = (rectangles: readonly PreparedChart[]): boolean => {
  if (rectangles.length < 2) return false;
  const ys = [...new Set(rectangles.flatMap((r) => [r.origin[1], r.origin[1] + r.abiHeight]))].sort(
    (a, b) => a - b,
  );
  const positions = new Map(ys.map((value, index) => [value, index]));
  const events = rectangles
    .flatMap((r) => {
      const low = positions.get(r.origin[1])!;
      const high = positions.get(r.origin[1] + r.abiHeight)!;
      return [
        { x: r.origin[0], low, high, delta: 1 },
        { x: r.origin[0] + r.abiWidth, low, high, delta: -1 },
      ];
    })
    .sort((a, b) => a.x - b.x || a.delta - b.delta);
  const maximum = new Int32Array(ys.length * 4);
  const cover = new Int32Array(ys.length * 4);
  for (const event of events) {
    updateSegmentTree(cover, maximum, 1, 0, ys.length - 1, event.low, event.high, event.delta);
    if (maximum[1]! > 1) return true;
  }
  return false;
};

// ── Chart preparation ────────────────────────────────────────────────────────────────────────

interface DraftChart {
  readonly paintKey: string;
  readonly fillRole: string;
  readonly chart: ProgramTextureChart;
  readonly abiWidth: number;
  readonly abiHeight: number;
  readonly origin: readonly [number, number] | null;
  readonly originSpan: SourceSpan;
  readonly regions: readonly TextureRegion[];
  readonly coverage: string | null;
  readonly pbr: ChartPbrSettings;
  readonly surfaceRole?: string;
}

const flatRegion = (width: number, height: number, density: 1 | 2 | 4): TextureRegion =>
  Object.freeze({
    x: 0,
    y: 0,
    width,
    height,
    density,
    pointAt: (x: number, y: number) => [x, y, 0] as const,
  });

const usageMatches = (
  left: AssetTextureUsage['shape'],
  right: AssetTextureUsage['shape'],
): boolean =>
  left.kind === right.kind &&
  left.size.length === right.size.length &&
  left.size.every((value, index) => value === right.size[index]);

const resolvedChartDimensions = (
  chart: ProgramTextureChart,
  abi: TypedSurfaceContract['charts'][string],
  density: 1 | 2 | 4,
  first: AssetTextureUsage,
  report: TextureReporter,
): readonly [number, number] | null => {
  const shape = first.shape;
  if (shape.kind !== chart.layout) {
    report.issue(
      first.path,
      first.span,
      'asset.texture.chart-layout-mismatch',
      'Geometry usage shape must match its chart layout.',
    );
    return null;
  }
  const inferred: readonly [number, number] =
    shape.kind === 'flat'
      ? [shape.size[0] * density, shape.size[1] * density]
      : [
          (2 * shape.size[0] + 2 * shape.size[2]) * density,
          (shape.size[1] + shape.size[2]) * density,
        ];
  if (abi.width === null || abi.height === null) return inferred;
  const width = integerContract(abi.width, report, abi.span, 'Chart width');
  const height = integerContract(abi.height, report, abi.span, 'Chart height');
  if (width === null || height === null) return null;
  if (width !== inferred[0] || height !== inferred[1]) {
    report.issue(
      first.path,
      first.span,
      'asset.texture.chart-size-mismatch',
      shape.kind === 'flat'
        ? 'Flat geometry size must equal its contract chart dimensions.'
        : 'Box geometry dimensions must equal the contract chart net dimensions.',
    );
    return null;
  }
  return [width, height] as const;
};

const resolveChartRegions = (
  chart: ProgramTextureChart,
  abi: TypedSurfaceContract['charts'][string],
  density: 1 | 2 | 4,
  usages: readonly AssetTextureUsage[],
  report: TextureReporter,
): Readonly<{
  readonly width: number;
  readonly height: number;
  readonly regions: readonly TextureRegion[];
}> | null => {
  if (usages.length === 0) {
    report.report(
      chart.span,
      'asset.texture.unused-chart',
      'Every texture chart must have a geometry usage with exact dimensions.',
    );
    return null;
  }
  const first = usages[0]!;
  const conflict = usages.find((usage) => !usageMatches(first.shape, usage.shape));
  if (conflict) {
    report.issue(
      conflict.path,
      conflict.span,
      'asset.texture.usage-mismatch',
      'A chart may be used more than once only with identical geometry dimensions.',
    );
    return null;
  }
  const dims = resolvedChartDimensions(chart, abi, density, first, report);
  if (dims === null) return null;
  const [width, height] = dims;
  if (first.shape.kind === 'flat')
    return { width, height, regions: Object.freeze([flatRegion(width, height, density)]) };
  const regions = boxRegions(first.shape.size, density);
  if (regions === null || regions.some((r) => r.x + r.width > width || r.y + r.height > height)) {
    report.issue(
      first.path,
      first.span,
      'asset.texture.invalid-chart-layout',
      'Box chart face regions do not fit the declared chart rectangle.',
    );
    return null;
  }
  return { width, height, regions };
};

const readChartMask = (
  chart: ProgramTextureChart,
  width: number,
  height: number,
  density: 1 | 2 | 4,
  policy: TypedSurfaceContract['charts'][string]['coverage'],
  report: TextureReporter,
): string | null => {
  const entries = chart.statements.filter((entry) => entry.kind === 'mask');
  const mask = entries[0];
  if (!mask) {
    if (policy === 'binary')
      report.report(chart.span, 'asset.texture.missing-mask', 'A binary chart requires a mask.');
    return null;
  }
  if (
    entries.length > 1 ||
    chart.layout !== 'flat' ||
    policy === 'opaque' ||
    mask.source.kind !== 'inline'
  ) {
    report.report(
      mask.span,
      'asset.texture.invalid-mask',
      'Expected one resolved mask on a flat binary or optional chart.',
    );
    return null;
  }
  const result = sampleMask(mask.source.shapes, width, height, density);
  if (result.ok) return result.bits;
  report.report(mask.span, 'asset.texture.invalid-mask', result.message);
  return null;
};

const readChartOriginAndFill = (
  chart: ProgramTextureChart,
  context: TextureExpressionContext,
  palette: ReadonlyMap<string, PaletteRole>,
  defaultPbr: ChartPbrSettings,
  report: TextureReporter,
) => {
  const props = chart.statements.filter((e): e is ProgramProperty => e.kind === 'property');
  const entries = properties(
    props,
    CHART_PROPERTY_KEYS,
    chart.span,
    report.path,
    propertyIssue(report),
  );
  if (entries === null) return null;
  const fillEntry = entries.get('fill');
  if (fillEntry === undefined) {
    report.report(
      chart.span,
      'asset.texture.missing-property',
      'Every chart requires a fill property.',
    );
    return null;
  }
  const selected = readRole(
    fillEntry.value,
    palette,
    true,
    report.path,
    propertyIssue(report),
    fillEntry.span,
  );
  const pbr = readPbrProperties(entries, defaultPbr, context, report);
  if (selected === null || pbr === null) return null;
  const key = entries.get('paint_key')?.value;
  if (key && key.kind !== 'name') {
    report.report(
      key.span,
      'asset.texture.invalid-paint-key',
      'A paint key must be an identifier.',
    );
    return null;
  }
  const roleExpr = entries.get('surface_role')?.value;
  if (roleExpr && roleExpr.kind !== 'name') {
    report.report(
      roleExpr.span,
      'asset.texture.invalid-surface-role',
      'A surface_role must be an identifier.',
    );
    return null;
  }
  const originEntry = entries.get('at');
  let origin: readonly [number, number] | null = null;
  let originSpan = chart.span;
  if (originEntry !== undefined) {
    const parsed = readTexelVector(
      originEntry.value,
      context,
      2,
      report.path,
      propertyIssue(report),
      originEntry.span,
    );
    if (parsed === null || parsed[0]! < 0 || parsed[1]! < 0) {
      report.report(
        originEntry.value.span,
        'asset.texture.invalid-origin',
        'Chart origin must be a non-negative integral texel coordinate.',
      );
      return null;
    }
    origin = [parsed[0]!, parsed[1]!] as const;
    originSpan = originEntry.value.span;
  }
  return {
    origin,
    originSpan,
    paintKey: key?.value.replaceAll('__', ':'),
    fillRole: selected.name,
    pbr,
    surfaceRole: roleExpr?.value,
  };
};

const prepareDraftChart = (
  chart: ProgramTextureChart,
  contractChart: TypedSurfaceContract['charts'][string],
  density: 1 | 2 | 4,
  usages: readonly AssetTextureUsage[],
  context: TextureExpressionContext,
  palette: ReadonlyMap<string, PaletteRole>,
  defaultPbr: ChartPbrSettings,
  report: TextureReporter,
  ordinal: number,
  defaultSurfaceRole?: string,
): DraftChart | null => {
  if (chart.layout !== contractChart.layout) {
    report.report(
      chart.span,
      'asset.texture.chart-layout-mismatch',
      'Texture chart layout does not match its contract.',
    );
    return null;
  }
  const resolved = resolveChartRegions(chart, contractChart, density, usages, report);
  const placement = readChartOriginAndFill(chart, context, palette, defaultPbr, report);
  if (resolved === null || placement === null) return null;
  const coverage = readChartMask(
    chart,
    resolved.width,
    resolved.height,
    density,
    contractChart.coverage,
    report,
  );
  if (coverage === null && contractChart.coverage === 'binary') return null;
  const surfaceRole = placement.surfaceRole ?? defaultSurfaceRole;
  return {
    chart,
    abiWidth: resolved.width,
    abiHeight: resolved.height,
    fillRole: placement.fillRole,
    paintKey: placement.paintKey ?? '@' + ordinal.toString().padStart(8, '0'),
    origin: placement.origin,
    originSpan: placement.originSpan,
    regions: resolved.regions,
    coverage,
    pbr: placement.pbr,
    ...(surfaceRole !== undefined ? { surfaceRole } : {}),
  };
};

const placedChart = (draft: DraftChart, origin: PreparedChart['origin']): PreparedChart =>
  Object.freeze({
    chart: draft.chart,
    paintKey: draft.paintKey,
    fillRole: draft.fillRole,
    abiWidth: draft.abiWidth,
    abiHeight: draft.abiHeight,
    origin,
    autoPacked: draft.origin === null,
    regions: draft.regions,
    coverage: draft.coverage,
    pbr: draft.pbr,
    ...(draft.surfaceRole !== undefined ? { surfaceRole: draft.surfaceRole } : {}),
  });

const pow2AtLeast = (value: number): number => {
  let size = 16;
  while (size < value && size < TEXTURE_MAX_RESOLUTION) size *= 2;
  return size;
};

const chartsOverlap = (a: PreparedChart, b: PreparedChart): boolean =>
  a.origin[0] < b.origin[0] + b.abiWidth &&
  b.origin[0] < a.origin[0] + a.abiWidth &&
  a.origin[1] < b.origin[1] + b.abiHeight &&
  b.origin[1] < a.origin[1] + a.abiHeight;

const reportChartOverlaps = (charts: readonly PreparedChart[], report: TextureReporter): void => {
  if (charts.length >= 32 && !hasChartOverlap(charts)) return;
  for (let left = 0; left < charts.length; left += 1) {
    for (let right = left + 1; right < charts.length; right += 1) {
      if (chartsOverlap(charts[left]!, charts[right]!)) {
        report.report(
          charts[right]!.chart.span,
          'asset.texture.overlap',
          'Texture chart rectangles may not overlap.',
        );
      }
    }
  }
};

const resolveExplicitOrigins = (
  drafts: readonly DraftChart[],
  explicitAtlas: readonly [number, number] | null,
  report: TextureReporter,
): Readonly<{
  readonly atlas: readonly [number, number];
  readonly charts: readonly PreparedChart[];
}> | null => {
  const maxRight = Math.max(...drafts.map((d) => d.origin![0] + d.abiWidth), 16);
  const maxBottom = Math.max(...drafts.map((d) => d.origin![1] + d.abiHeight), 16);
  const atlas: readonly [number, number] =
    explicitAtlas ?? ([pow2AtLeast(maxRight), pow2AtLeast(maxBottom)] as const);
  if (
    maxRight > TEXTURE_MAX_RESOLUTION ||
    maxBottom > TEXTURE_MAX_RESOLUTION ||
    atlas[0] * atlas[1] > TEXTURE_MAX_RESOLUTION ** 2
  ) {
    report.report(
      drafts[0]!.originSpan,
      'asset.texture.out-of-bounds',
      'Charts exceed the maximum atlas dimensions.',
    );
    return null;
  }
  const charts: PreparedChart[] = [];
  for (const draft of drafts) {
    if (
      draft.origin![0] + draft.abiWidth > atlas[0] ||
      draft.origin![1] + draft.abiHeight > atlas[1]
    ) {
      report.report(
        draft.originSpan,
        'asset.texture.out-of-bounds',
        'Chart lies outside the permitted texture atlas.',
      );
      return null;
    }
    charts.push(placedChart(draft, draft.origin!));
  }
  reportChartOverlaps(charts, report);
  return Object.freeze({ atlas, charts: Object.freeze(charts) });
};

const finalizeChartPlacement = (
  drafts: readonly DraftChart[],
  explicitAtlas: readonly [number, number] | null,
  payloadSpan: SourceSpan,
  report: TextureReporter,
): Readonly<{
  readonly atlas: readonly [number, number];
  readonly charts: readonly PreparedChart[];
}> | null => {
  if (drafts.length === 0)
    return Object.freeze({
      atlas: explicitAtlas ?? ([16, 16] as const),
      charts: Object.freeze([]),
    });
  const withOrigin = drafts.filter((d) => d.origin !== null);
  const withoutOrigin = drafts.filter((d) => d.origin === null);
  if (withOrigin.length > 0 && withoutOrigin.length > 0) {
    report.report(
      withOrigin[0]!.originSpan,
      'asset.texture.mixed-origin',
      'Charts in one texture must either all declare origin or all omit origin for auto-packing.',
    );
    return null;
  }
  const sorted = [...drafts].sort((left, right) => compareText(left.paintKey, right.paintKey));
  if (sorted.some((d, i) => i > 0 && d.paintKey === sorted[i - 1]!.paintKey)) {
    report.report(
      payloadSpan,
      'asset.texture.duplicate-paint-key',
      'Each chart needs a unique paint key within its texture.',
    );
    return null;
  }
  if (withoutOrigin.length === 0) return resolveExplicitOrigins(sorted, explicitAtlas, report);
  const packed = packCharts(
    sorted.map((d) => ({ id: d.paintKey, width: d.abiWidth, height: d.abiHeight })),
    explicitAtlas,
  );
  if (packed === null) {
    report.report(
      payloadSpan,
      'asset.texture.out-of-bounds',
      'Auto-packed charts do not fit within the permitted texture atlas.',
    );
    return null;
  }
  return Object.freeze({
    atlas: packed.atlas,
    charts: Object.freeze(
      sorted.map((draft) => placedChart(draft, packed.origins.get(draft.paintKey)!)),
    ),
  });
};

const groupBy = <T>(items: readonly T[], keyOf: (item: T) => string): ReadonlyMap<string, T[]> => {
  const result = new Map<string, T[]>();
  for (const item of items) {
    const key = keyOf(item);
    const list = result.get(key);
    if (list) list.push(item);
    else result.set(key, [item]);
  }
  return result;
};

const paintOrdinals = (usages: readonly AssetTextureUsage[]): ReadonlyMap<string, number> => {
  const order = [...usages].sort(
    (a, b) => compareText(a.path, b.path) || a.span.start.offset - b.span.start.offset,
  );
  const slots = new Map<string, number>();
  for (const use of order) if (!slots.has(use.chart)) slots.set(use.chart, slots.size);
  return slots;
};

const prepareCharts = (
  payload: ProgramTextureDecl,
  contract: TypedSurfaceContract,
  explicitAtlas: readonly [number, number] | null,
  density: 1 | 2 | 4,
  usages: readonly AssetTextureUsage[],
  context: TextureExpressionContext,
  palette: ReadonlyMap<string, PaletteRole>,
  defaultPbr: ChartPbrSettings,
  report: TextureReporter,
  defaultSurfaceRole?: string,
): Readonly<{
  readonly atlas: readonly [number, number];
  readonly charts: readonly PreparedChart[];
}> | null => {
  const sources = payload.statements.filter((e): e is ProgramTextureChart => e.kind === 'chart');
  const sourcesById = groupBy(sources, (s) => s.id);
  const usagesByChart = groupBy(usages, (u) => u.chart);
  const ordinals = paintOrdinals(usages);
  const entries = ownEntries(contract.charts);
  const drafts: DraftChart[] = [];
  for (const [id, abi] of entries) {
    const matches = sourcesById.get(id) ?? [];
    if (matches.length !== 1) {
      report.report(
        matches[1]?.span ?? payload.span,
        'asset.texture.chart-count',
        'Texture must declare each contract chart exactly once.',
      );
      continue;
    }
    const draft = prepareDraftChart(
      matches[0]!,
      abi,
      density,
      usagesByChart.get(id) ?? [],
      context,
      palette,
      defaultPbr,
      report,
      ordinals.get(id)!,
      defaultSurfaceRole,
    );
    if (draft !== null) drafts.push(draft);
  }
  for (const chart of sources) {
    if (contract.charts[chart.id] === undefined) {
      report.report(
        chart.span,
        'asset.texture.unknown-chart',
        'Texture chart is not declared by the surface contract.',
      );
    }
  }
  return drafts.length !== entries.length
    ? null
    : finalizeChartPlacement(drafts, explicitAtlas, payload.span, report);
};

// ── Texture header & preparation ─────────────────────────────────────────────────────────────

const ALLOWED_TOP_STATEMENTS = new Set([
  'property',
  'palette',
  'chart',
  'grain',
  'tone',
  'stamp-decl',
]);
const TEXTURE_PROPERTY_KEYS = Object.keys(modelSchemas.texture.fields);

const readTextureDensity = (
  entry: ProgramProperty | undefined,
  context: TextureExpressionContext,
  report: TextureReporter,
): 1 | 2 | 4 | null => {
  if (entry === undefined) return 1;
  const val = readInteger(
    entry.value,
    context,
    'plain',
    report.path,
    propertyIssue(report),
    entry.span,
  );
  if (val === 1n || val === 2n || val === 4n) return Number(val) as 1 | 2 | 4;
  report.report(
    entry.value.span,
    'asset.texture.invalid-density',
    'Texture density must be 1, 2, or 4.',
  );
  return null;
};

const readRenderMode = (
  entry: ProgramProperty | undefined,
  report: TextureReporter,
): 'default' | 'emissive' | null => {
  if (entry === undefined) return 'default';
  const raw = entry.value.kind === 'name' ? entry.value.value : '';
  const modes = modelSchemas.texture.fields.render_mode.type.values;
  const mode = modes.find((m) => m === raw);
  if (mode) return mode;
  report.report(
    entry.value.span,
    'asset.texture.invalid-render-mode',
    `Texture render_mode must be one of ${modes.join(', ')}.`,
    docsHint('surface'),
    raw ? choices(raw, modes) : undefined,
  );
  return null;
};

const readAtlasDimensions = (
  atlas: ProgramProperty | undefined,
  context: TextureExpressionContext,
  report: TextureReporter,
): Readonly<{ readonly explicit: readonly [number, number] | null }> | null => {
  if (atlas === undefined) return { explicit: null };
  const val = readTexelVector(
    atlas.value,
    context,
    2,
    report.path,
    propertyIssue(report),
    atlas.span,
  );
  if (
    val === null ||
    val[0]! <= 0 ||
    val[1]! <= 0 ||
    val[0]! > TEXTURE_MAX_RESOLUTION ||
    val[1]! > TEXTURE_MAX_RESOLUTION
  ) {
    report.report(
      atlas.value.span,
      'asset.texture.invalid-atlas',
      `Texture atlas width and height must each be from 1 to ${TEXTURE_MAX_RESOLUTION} texels.`,
    );
    return null;
  }
  return { explicit: [val[0]!, val[1]!] as const };
};

const readBackgroundAlpha = (
  alpha: ProgramProperty,
  context: TextureExpressionContext,
  report: TextureReporter,
): 0 | 255 | null => {
  const val = readInteger(
    alpha.value,
    context,
    'plain',
    report.path,
    propertyIssue(report),
    alpha.span,
  );
  if (val !== 0n && val !== 255n) {
    report.report(
      alpha.value.span,
      'asset.texture.invalid-alpha',
      'Texture background alpha must be exactly zero or 255.',
    );
    return null;
  }
  return val === 0n ? 0 : 255;
};

const readTextureHeader = (
  payload: ProgramTextureDecl,
  context: TextureExpressionContext,
  materialProperties: readonly ProgramProperty[] | undefined,
  report: TextureReporter,
) => {
  const materialPbr =
    materialProperties && materialProperties.length > 0
      ? readPbrProperties(
          new Map(materialProperties.map((p) => [p.name, p])),
          DEFAULT_CHART_PBR,
          context,
          report,
        )
      : DEFAULT_CHART_PBR;
  if (materialPbr === null) return null;
  const top = properties(
    payload.statements.filter((s): s is ProgramProperty => s.kind === 'property'),
    TEXTURE_PROPERTY_KEYS,
    payload.span,
    report.path,
    propertyIssue(report),
  );
  if (top === null) return null;
  const background = top.get('background');
  const alpha = top.get('background_alpha');
  if (background === undefined || alpha === undefined) {
    report.report(
      payload.span,
      'asset.texture.missing-property',
      'Texture requires background and background_alpha properties.',
    );
    return null;
  }
  const dimensions = readAtlasDimensions(top.get('atlas'), context, report);
  const backgroundAlpha = readBackgroundAlpha(alpha, context, report);
  const density = readTextureDensity(top.get('density'), context, report);
  const renderMode = readRenderMode(top.get('render_mode'), report);
  const defaultPbr = readPbrProperties(top, materialPbr, context, report);
  const roleProp = top.get('surface_role');
  let defaultSurfaceRole: string | undefined | null = undefined;
  if (roleProp !== undefined) {
    if (roleProp.value.kind === 'name' && roleProp.value.value.length > 0)
      defaultSurfaceRole = roleProp.value.value;
    else {
      report.report(
        roleProp.value.span,
        'asset.texture.invalid-surface-role',
        'A surface_role must be an identifier.',
      );
      defaultSurfaceRole = null;
    }
  }
  if (
    dimensions === null ||
    backgroundAlpha === null ||
    density === null ||
    renderMode === null ||
    defaultPbr === null ||
    defaultSurfaceRole === null
  ) {
    return null;
  }
  return {
    background,
    explicitAtlas: dimensions.explicit,
    backgroundAlpha,
    density,
    renderMode,
    defaultPbr,
    ...(defaultSurfaceRole !== undefined ? { defaultSurfaceRole } : {}),
  };
};

const readTextureBlocks = (payload: ProgramTextureDecl, report: TextureReporter) => {
  const palettes = payload.statements.filter(
    (e): e is ProgramTexturePalette => e.kind === 'palette',
  );
  const grains = payload.statements.filter((e): e is ProgramTextureGrain => e.kind === 'grain');
  const tones = payload.statements.filter(
    (e): e is Extract<ProgramTextureDecl['statements'][number], { kind: 'tone' }> =>
      e.kind === 'tone',
  );
  if (palettes.length !== 1) {
    report.report(
      payload.span,
      'asset.texture.palette-count',
      'Texture requires exactly one palette block.',
    );
    return null;
  }
  if (grains.length > 1) {
    report.report(
      grains[1]!.span,
      'asset.texture.grain-count',
      'Texture may declare at most one grain block.',
    );
    return null;
  }
  const grain =
    grains[0] ?? ({ kind: 'grain', algorithm: 'none', seed: null, span: payload.span } as const);
  if (grain.seed !== null && grain.seed.name !== 'seed') {
    report.report(
      grain.seed.span,
      'asset.texture.invalid-grain',
      'Grain accepts only the seed property.',
    );
    return null;
  }
  if (tones.length > 1) {
    report.report(
      tones[1]!.span,
      'asset.texture.duplicate-tone',
      'Texture may declare tone only once.',
    );
    return null;
  }
  return { palette: palettes[0]!, grain, tone: tones[0]?.mode ?? ('none' as const) };
};

const validateTopStatements = (payload: ProgramTextureDecl, report: TextureReporter): boolean => {
  for (const statement of payload.statements) {
    if (!ALLOWED_TOP_STATEMENTS.has(statement.kind)) {
      report.report(
        payload.span,
        'asset.texture.invalid-statement',
        'Texture contains an unsupported top-level statement.',
      );
    }
  }
  return !report.bad;
};

const prepareTexture = (
  payload: ProgramTextureDecl,
  context: TextureExpressionContext,
  contract: TypedSurfaceContract,
  usages: readonly AssetTextureUsage[],
  report: TextureReporter,
  materialProperties?: readonly ProgramProperty[],
  targetAtlas?: readonly [number, number],
): PreparedTexture | null => {
  if (!validateTopStatements(payload, report)) return null;
  const header = readTextureHeader(payload, context, materialProperties, report);
  const blocks = header ? readTextureBlocks(payload, report) : null;
  if (header === null || blocks === null) return null;
  const palette = readPalette(blocks.palette, context, report.path, propertyIssue(report));
  if (palette === null) return null;
  const bgRole = readRole(
    header.background.value,
    palette,
    false,
    report.path,
    propertyIssue(report),
    header.background.span,
  );
  const stampDecls = payload.statements.filter(
    (e): e is ProgramTextureStampDecl => e.kind === 'stamp-decl',
  );
  const stamps = bgRole ? prepareStamps(stampDecls, palette, report) : null;
  if (bgRole === null || stamps === null) return null;
  const inline = lowerInlinePaint(payload, palette, context, report);
  const layout = prepareCharts(
    inline.payload,
    contract,
    targetAtlas ?? header.explicitAtlas,
    header.density,
    usages,
    context,
    inline.palette,
    header.defaultPbr,
    report,
    header.defaultSurfaceRole,
  );
  if (layout === null || report.bad) return null;
  return Object.freeze({
    width: layout.atlas[0],
    height: layout.atlas[1],
    declaredAtlas: header.explicitAtlas,
    autoPacked: layout.charts.every((c) => c.autoPacked),
    density: header.density,
    renderMode: header.renderMode,
    background: bgRole.role.kind === 'ramp' ? bgRole.role.base : bgRole.role.color,
    backgroundAlpha: header.backgroundAlpha,
    palette: inline.palette,
    stamps,
    charts: layout.charts,
    grain: blocks.grain,
    tone: blocks.tone,
    defaultPbr: header.defaultPbr,
    ...(header.defaultSurfaceRole !== undefined
      ? { defaultSurfaceRole: header.defaultSurfaceRole }
      : {}),
  });
};

// ── Geometry usage collection ────────────────────────────────────────────────────────────────

const MAX_DIAGNOSTICS = ASSET_BUDGET.diagnostics;
const TEXTURE_SIZE_BOUNDARY = Object.freeze({
  minimum: 1,
  maximum: TEXTURE_MAX_RESOLUTION,
  integral: true,
});
const BOX_SHAPE_KINDS = new Set(['cube', 'taper', 'wedge']);
const SURFACE_NODE_KINDS = new Set(['cube', 'plane', 'taper', 'wedge', 'cylinder']);

interface Location {
  readonly path: string;
  readonly span: SourceSpan;
}

interface CollectedUsage extends AssetTextureUsage {
  readonly surfaceKey: string;
}

const addIssue = (
  diagnostics: AssetDiagnostic[],
  seen: Set<string>,
  location: Location,
  code: string,
  message: string,
  hint?: string,
  details?: DiagnosticDetails,
): void => {
  const key = `${location.path}\u0000${location.span.start.offset}\u0000${location.span.end.offset}\u0000${code}\u0000${message}`;
  if (seen.has(key) || diagnostics.length >= MAX_DIAGNOSTICS) return;
  seen.add(key);
  diagnostics.push(
    freeze({
      ...declFailure(code, message, location.span, details),
      path: location.path,
      ...(hint !== undefined ? { hint } : {}),
    }),
  );
};

const compareUsage = (left: CollectedUsage, right: CollectedUsage): number =>
  compareText(left.surfaceKey, right.surfaceKey) ||
  compareText(left.chart, right.chart) ||
  compareText(left.path, right.path) ||
  left.span.start.offset - right.span.start.offset ||
  compareText(JSON.stringify(left.shape), JSON.stringify(right.shape));

const unitVector = (
  value: AssetValue,
  type: 'vec2<unit>' | 'vec3<unit>',
): readonly AssetNumberValue[] | null => {
  if (
    value === null ||
    typeof value !== 'object' ||
    value.kind !== 'vector' ||
    value.type !== type ||
    !Array.isArray(value.values) ||
    value.values.length !== (type === 'vec2<unit>' ? 2 : 3) ||
    !value.values.every(isAssetNumberValueShape) ||
    value.values.some((entry) => entry.type !== 'unit' || entry.value.unit !== 'unit')
  ) {
    return null;
  }
  return value.values;
};

const readUnitInt = (
  value: AssetNumberValue,
  location: Location,
  diagnostics: AssetDiagnostic[],
  seen: Set<string>,
): number | null => {
  if (!isAssetNumberValueShape(value) || value.type !== 'unit' || value.value.unit !== 'unit') {
    addIssue(
      diagnostics,
      seen,
      location,
      'asset.texture.geometry-size',
      'Geometry dimensions require exact unit values.',
    );
    return null;
  }
  const result = toAssetCanonicalNumber(value.value, TEXTURE_SIZE_BOUNDARY, location.span);
  if (!result.ok) {
    for (const item of result.diagnostics)
      addIssue(diagnostics, seen, location, item.code, item.message);
    return null;
  }
  return result.value;
};

const readCylinderDim = (
  value: AssetValue | undefined,
  minimum: number,
  location: Location,
  diagnostics: AssetDiagnostic[],
  seen: Set<string>,
): number | null => {
  if (
    value === undefined ||
    !isAssetNumberValueShape(value as AssetNumberValue) ||
    (value as AssetNumberValue).value.unit !== 'unit'
  ) {
    addIssue(
      diagnostics,
      seen,
      location,
      'asset.texture.geometry-size',
      'Cylinder dimensions require exact unit values.',
    );
    return null;
  }
  const num = toAssetCanonicalNumber(
    (value as AssetNumberValue).value,
    { minimum, maximum: TEXTURE_MAX_RESOLUTION, integral: false },
    location.span,
  );
  if (!num.ok) {
    for (const item of num.diagnostics)
      addIssue(diagnostics, seen, location, item.code, item.message);
    return null;
  }
  return num.value;
};

const collectCylinderUsage = (
  node: InstantiatedGeometryNode,
  diagnostics: AssetDiagnostic[],
  seen: Set<string>,
): CollectedUsage | null => {
  const location: Location = { path: node.sourcePath, span: node.span };
  const props = Array.isArray(node.properties) ? node.properties : [];
  const radius = readCylinderDim(
    props.find((p) => p.name === 'radius')?.value,
    0,
    location,
    diagnostics,
    seen,
  );
  const height = readCylinderDim(
    props.find((p) => p.name === 'height')?.value,
    1e-4,
    location,
    diagnostics,
    seen,
  );
  if (radius === null || height === null) return null;
  const topProp = props.find((p) => p.name === 'radius_top')?.value;
  const radiusTop =
    topProp === undefined ? radius : readCylinderDim(topProp, 0, location, diagnostics, seen);
  if (radiusTop === null) return null;
  if (Math.max(radius, radiusTop) <= 0) {
    addIssue(
      diagnostics,
      seen,
      location,
      'asset.texture.geometry-size',
      'Cylinder requires at least one positive end radius.',
    );
    return null;
  }
  const size = cylinderChartBox(radius, radiusTop, height);
  if (size.some((v) => v > TEXTURE_MAX_RESOLUTION)) {
    addIssue(
      diagnostics,
      seen,
      location,
      'asset.texture.geometry-size',
      `Cylinder chart box exceeds ${TEXTURE_MAX_RESOLUTION} units.`,
    );
    return null;
  }
  return freeze({
    surfaceKey: node.surface!.surface.key,
    path: node.sourcePath,
    chart: node.surface!.chart,
    shape: freeze({ kind: 'box' as const, size: freeze([size[0], size[1], size[2]]) }),
    span: node.span,
  });
};

const collectSurfaceNodeUsage = (
  node: InstantiatedGeometryNode,
  diagnostics: AssetDiagnostic[],
  seen: Set<string>,
): CollectedUsage | null => {
  if (node.kind === 'cylinder') return collectCylinderUsage(node, diagnostics, seen);
  const location: Location = { path: node.sourcePath, span: node.span };
  const props = Array.isArray(node.properties) ? node.properties : [];
  const sizes = props.filter((p) => p.name === 'size');
  if (sizes.length !== 1) {
    addIssue(
      diagnostics,
      seen,
      location,
      'asset.texture.geometry-size',
      `A ${node.kind} requires exactly one size property.`,
    );
    return null;
  }
  const size = sizes[0]!;
  const isBox = BOX_SHAPE_KINDS.has(node.kind);
  const values = unitVector(size.value, isBox ? 'vec3<unit>' : 'vec2<unit>');
  if (values === null) {
    addIssue(
      diagnostics,
      seen,
      { path: node.sourcePath, span: size.span },
      'asset.texture.geometry-size',
      `A ${node.kind} size has the wrong exact type.`,
    );
    return null;
  }
  if (!positiveIntegral(values.map((v) => v.value))) {
    addIssue(
      diagnostics,
      seen,
      { path: node.sourcePath, span: size.span },
      'asset.geometry-size',
      geometrySizeMessage(node.kind),
    );
    return null;
  }
  const numbers = values.map((v) =>
    readUnitInt(v, { path: node.sourcePath, span: size.span }, diagnostics, seen),
  );
  if (numbers.some((v): v is null => v === null)) return null;
  return freeze({
    surfaceKey: node.surface!.surface.key,
    path: node.sourcePath,
    chart: node.surface!.chart,
    shape: isBox
      ? freeze({ kind: 'box' as const, size: freeze([numbers[0]!, numbers[1]!, numbers[2]!]) })
      : freeze({ kind: 'flat' as const, size: freeze([numbers[0]!, numbers[1]!]) }),
    span: size.span,
  });
};

const collectExpressionSlotUsage = (
  node: InstantiatedGeometryNode,
  usages: CollectedUsage[],
  diagnostics: AssetDiagnostic[],
  seen: Set<string>,
): void => {
  const sizeProp = (Array.isArray(node.properties) ? node.properties : []).find(
    (p) => p.name === 'size',
  );
  const values = sizeProp ? unitVector(sizeProp.value, 'vec2<unit>') : null;
  if (!sizeProp || values === null) {
    addIssue(
      diagnostics,
      seen,
      { path: node.sourcePath, span: node.span },
      'asset.texture.geometry-size',
      'expression_slot requires a vec2<unit> size.',
    );
    return;
  }
  const nums = values.map((v) =>
    readUnitInt(v, { path: node.sourcePath, span: sizeProp.span }, diagnostics, seen),
  );
  if (nums.some((n): n is null => n === null)) return;
  for (const variant of node.expressionVariants ?? []) {
    usages.push({
      surfaceKey: variant.surface.surface.key,
      chart: variant.surface.chart,
      shape: freeze({ kind: 'flat' as const, size: freeze([nums[0]!, nums[1]!]) }),
      span: variant.span,
      path: node.sourcePath,
    });
  }
};

const collectBoundSurfaceUsage = (
  node: InstantiatedGeometryNode,
  location: Location,
  usages: CollectedUsage[],
  diagnostics: AssetDiagnostic[],
  seen: Set<string>,
): void => {
  if (node.surface === null || typeof node.surface !== 'object') {
    addIssue(
      diagnostics,
      seen,
      location,
      'asset.texture.surface-binding',
      `Every ${node.kind} requires exactly one surface chart binding.`,
    );
    return;
  }
  if (
    typeof node.surface.surface?.key !== 'string' ||
    !node.surface.surface.key ||
    typeof node.surface.chart !== 'string' ||
    !node.surface.chart
  ) {
    addIssue(
      diagnostics,
      seen,
      { path: node.sourcePath, span: node.surface.span },
      'asset.texture.surface-binding',
      'Geometry surface bindings require a nominal surface and chart.',
    );
    return;
  }
  const usage = collectSurfaceNodeUsage(node, diagnostics, seen);
  if (usage !== null) usages.push(usage);
};

const visitGeometryUsageNode = (
  node: InstantiatedGeometryNode,
  usages: CollectedUsage[],
  diagnostics: AssetDiagnostic[],
  seen: Set<string>,
): void => {
  const location: Location = { path: node.sourcePath, span: node.span };
  if (node.kind === 'expression_slot') {
    collectExpressionSlotUsage(node, usages, diagnostics, seen);
    return;
  }
  if (SURFACE_NODE_KINDS.has(node.kind)) {
    collectBoundSurfaceUsage(node, location, usages, diagnostics, seen);
    return;
  }
  if (node.surface !== null && node.surface !== undefined) {
    addIssue(
      diagnostics,
      seen,
      { path: node.sourcePath, span: node.surface.span },
      'asset.texture.surface-binding',
      'Only cube and plane nodes may own a surface chart binding.',
    );
  } else if (node.kind !== 'bone' && node.kind !== 'locator' && node.kind !== 'face') {
    addIssue(
      diagnostics,
      seen,
      location,
      'asset.texture.geometry-kind',
      'Geometry node kind is not supported by texture lowering.',
    );
  }
};

const walkGeometryUsages = (
  nodes: readonly InstantiatedGeometryNode[],
  usages: CollectedUsage[],
  diagnostics: AssetDiagnostic[],
  seen: Set<string>,
): boolean => {
  for (const node of nodes) {
    if (diagnostics.length >= MAX_DIAGNOSTICS) return false;
    visitGeometryUsageNode(node, usages, diagnostics, seen);
    if (!Array.isArray(node.children)) {
      addIssue(
        diagnostics,
        seen,
        { path: node.sourcePath, span: node.span },
        'asset.texture.geometry-children',
        'Geometry children must be an array.',
      );
      continue;
    }
    if (node.children.length > 0 && !walkGeometryUsages(node.children, usages, diagnostics, seen))
      return false;
  }
  return true;
};

const collectGeometryUsages = (
  instances: readonly InstantiatedComponentInstance[],
  diagnostics: AssetDiagnostic[],
  seen: Set<string>,
): CollectedUsage[] => {
  const usages: CollectedUsage[] = [];
  for (const instance of [...instances].sort((a, b) => compareText(a.id, b.id))) {
    if (!walkGeometryUsages(instance.geometry, usages, diagnostics, seen)) break;
  }
  return usages;
};

// ── Surface materialization & lowering entry point ───────────────────────────────────────────

const textureOperations = freeze({ rasterizeTextureSpec, encodeCanonicalPngSummary });

type AssetTextureBindingResult =
  | Readonly<{
      readonly ok: true;
      readonly plans: readonly AssetTexturePlan[];
      readonly resolution: readonly [number, number];
    }>
  | Readonly<{ readonly ok: false; readonly diagnostics: readonly AssetDiagnostic[] }>;

interface SelectedSurface {
  readonly binding: InstantiatedSurfaceBinding;
  readonly surface: TypedSurface;
  readonly contract: TypedSurfaceContract;
  readonly path: string;
}

interface PreparedSurfaceEntry {
  readonly item: SelectedSurface;
  readonly payload: ProgramTextureDecl;
  readonly context: TextureExpressionContext;
  readonly report: TextureReporter;
  readonly usages: readonly CollectedUsage[];
  readonly initial: PreparedTexture;
}

const textureIdFor = (key: string, name: string): string =>
  (name.length > 0 ? name : 'surface') + '_' + sha256Digest(key).slice(7, 19);

const buildTextureAsset = (
  surface: TypedSurface,
  textureId: string,
  operations: typeof textureOperations,
  prepared: PreparedTexture,
  composed: NonNullable<ReturnType<typeof textureCompose.composeTextureCharts>>,
): TextureAsset => {
  const { width, height } = prepared;
  const rasterSpec: TextureRaster = sealCanonicalTextureRaster({
    background: prepared.background,
    backgroundAlpha: prepared.backgroundAlpha,
    canvasDetails: composed.details,
    alphaMasks: composed.masks,
  });
  const raster = operations.rasterizeTextureSpec(width, height, rasterSpec);
  const { byteLength, contentHash } = operations.encodeCanonicalPngSummary(raster);
  const surfaceRoles = prepared.charts
    .filter((chart): chart is PreparedChart & { readonly surfaceRole: string } =>
      Boolean(chart.surfaceRole),
    )
    .map((chart) =>
      freeze({
        rect: freeze([chart.origin[0], chart.origin[1], chart.abiWidth, chart.abiHeight] as const),
        role: chart.surfaceRole,
      }),
    );
  return freeze({
    id: textureId as AssetId,
    name: surface.symbol.name,
    width,
    height,
    source: freeze({
      bucket: 'inline',
      key: textureId + '.png',
      contentType: 'image/png',
      contentHash,
      byteLength,
    }),
    visible: true,
    sampling: 'nearest',
    colorSpace: 'srgb',
    renderMode: prepared.renderMode,
    renderSides: surface.material === 'double' ? 'double' : 'auto',
    ...(surfaceRoles.length > 0 ? { surfaceRoles: freeze(surfaceRoles) } : {}),
    ...(prepared.defaultSurfaceRole !== undefined
      ? { defaultSurfaceRole: prepared.defaultSurfaceRole }
      : {}),
    ...(composed.pbr ? { pbr: composed.pbr } : {}),
    raster: rasterSpec,
  });
};

const withTextureDiagnostics = <T>(report: TextureReporter, run: () => T | null): T | null => {
  try {
    return run();
  } catch (error) {
    if (report.sinkFailed) throw error;
    if (!report.bad) {
      report.report(
        report.owner,
        'asset.texture.invalid',
        'Texture payload is malformed or exceeds the bounded materialization budget.',
      );
    }
    return null;
  }
};

const validateUsagesForContract = (
  usages: readonly AssetTextureUsage[],
  contract: TypedSurfaceContract,
  report: TextureReporter,
): boolean => {
  let valid = true;
  const known = new Set(Object.keys(contract.charts));
  for (const usage of usages) {
    if (!known.has(usage.chart)) {
      report.issue(
        usage.path,
        usage.span,
        'asset.texture.unknown-chart',
        'Texture geometry usage names a chart outside the surface contract.',
      );
      valid = false;
    }
  }
  return valid;
};

const prepareSurfaceEntry = (
  item: SelectedSurface,
  usages: readonly CollectedUsage[],
  paintUses: Map<string, number>,
  issue: AssetTextureIssue,
): PreparedSurfaceEntry | null => {
  const { surface, contract, path } = item;
  const owner = surface.span ?? contract.span;
  const report = createTextureReporter(path, owner, withStyleSources(surface.textureSource, issue));
  return withTextureDiagnostics(report, () => {
    if (surface.material !== contract.material) {
      report.report(
        surface.span,
        'asset.texture.material-mismatch',
        'Texture surface material must match its surface contract.',
      );
      return null;
    }
    if (!validateUsagesForContract(usages, contract, report)) return null;
    const payload = surfacePayload(surface, report);
    if (payload === null) return null;
    const context = createTextureExpressionContext(path, surface.span, propertyIssue(report));
    const initial = prepareTexture(
      payload,
      context,
      contract,
      usages,
      report,
      surface.materialProperties,
    );
    if (initial === null) return null;
    for (const { paintKey } of initial.charts)
      paintUses.set(paintKey, (paintUses.get(paintKey) ?? 0) + 1);
    return { item, payload, context, report, usages, initial };
  });
};

const materializeSurfaceEntry = (
  entry: PreparedSurfaceEntry,
  target: readonly [number, number] | null,
  scene: TextureSceneContext,
  paintUses: ReadonlyMap<string, number>,
  operations: typeof textureOperations,
): AssetTexturePlan | null =>
  withTextureDiagnostics(entry.report, () => {
    const { item, payload, context, report, usages, initial } = entry;
    const resized =
      target !== null && (target[0] !== initial.width || target[1] !== initial.height);
    const prepared = resized
      ? prepareTexture(
          payload,
          context,
          item.contract,
          usages,
          report,
          item.surface.materialProperties,
          target,
        )
      : initial;
    if (prepared === null) return null;
    const textureId = textureIdFor(item.surface.symbol.key, item.surface.symbol.name);
    const composed = textureCompose.composeTextureCharts(
      prepared,
      context,
      textureId,
      report,
      item.surface.symbol.key,
      scene,
      paintUses,
    );
    if (composed === null || prepared.width <= 0 || prepared.height <= 0 || report.bad) return null;
    const texture = buildTextureAsset(item.surface, textureId, operations, prepared, composed);
    return freeze({
      surfaceSymbol: freeze({
        modulePath: item.surface.symbol.modulePath,
        name: item.surface.symbol.name,
        kind: item.surface.symbol.kind,
        key: item.surface.symbol.key,
      }),
      texture,
      charts: composed.charts,
      telemetry: freeze({
        textureId: texture.id,
        tone: prepared.tone,
        defaultGrain: prepared.grain.algorithm,
        charts: composed.chartTelemetry,
      }),
    });
  });

const selectSurfaceBinding = (
  binding: InstantiatedSurfaceBinding,
  hir: TypedAssetHir,
  bySurface: ReadonlyMap<string, readonly CollectedUsage[]>,
  selected: Set<string>,
  diagnostics: AssetDiagnostic[],
  seen: Set<string>,
): SelectedSurface | null => {
  const path = hir.modules[binding.surface.modulePath]?.path ?? hir.rootPath;
  const location: Location = { path, span: binding.span };
  const key = binding.surface?.key;
  if (typeof key !== 'string' || key.length === 0) {
    addIssue(
      diagnostics,
      seen,
      location,
      'asset.texture.surface-reference',
      'Selected texture surfaces require a complete nominal identity.',
    );
    return null;
  }
  if (selected.has(key)) {
    addIssue(
      diagnostics,
      seen,
      location,
      'asset.texture.duplicate-surface',
      `Surface "${key}" is selected more than once.`,
    );
    return null;
  }
  selected.add(key);
  const surface = hir.surfaces[key];
  const contract = surface === undefined ? undefined : hir.surfaceContracts[surface.contract.key];
  if (surface === undefined) {
    addIssue(
      diagnostics,
      seen,
      location,
      'asset.texture.missing-surface',
      `Selected surface "${key}" is not present in typed HIR.`,
    );
    return null;
  }
  if (contract === undefined || binding.contract.key !== surface.contract.key) {
    addIssue(
      diagnostics,
      seen,
      location,
      'asset.texture.contract-mismatch',
      `Selected surface "${key}" does not resolve to its typed contract.`,
    );
    return null;
  }
  const surfaceUsages = bySurface.get(key) ?? [];
  return {
    binding,
    surface,
    contract,
    path: hir.modules[surface.symbol.modulePath]?.path ?? surfaceUsages[0]?.path ?? hir.rootPath,
  };
};

const selectSurfaces = (
  hir: TypedAssetHir,
  ir: InstantiatedAssetIr,
  bySurface: ReadonlyMap<string, readonly CollectedUsage[]>,
  usages: readonly CollectedUsage[],
  diagnostics: AssetDiagnostic[],
  seen: Set<string>,
): readonly SelectedSurface[] => {
  const result: SelectedSurface[] = [];
  const selected = new Set<string>();
  for (const binding of [...ir.surfaces].sort((a, b) =>
    compareText(a.surface.key, b.surface.key),
  )) {
    const entry = selectSurfaceBinding(binding, hir, bySurface, selected, diagnostics, seen);
    if (entry !== null) result.push(entry);
  }
  for (const usage of usages) {
    if (!selected.has(usage.surfaceKey)) {
      addIssue(
        diagnostics,
        seen,
        usage,
        'asset.texture.unselected-surface',
        `Geometry selects surface "${usage.surfaceKey}" without an asset surface binding.`,
      );
    }
  }
  return result.sort((a, b) => compareText(a.surface.symbol.key, b.surface.symbol.key));
};

const sharedTargetAtlas = (
  entries: readonly PreparedSurfaceEntry[],
): readonly [number, number] | null => {
  if (entries.length < 2) return null;
  const declared = entries[0]!.initial.declaredAtlas;
  let width = 0;
  let height = 0;
  for (const { initial } of entries) {
    const sameDeclared =
      (!initial.declaredAtlas && !declared) ||
      (initial.declaredAtlas !== null &&
        declared !== null &&
        initial.declaredAtlas[0] === declared[0] &&
        initial.declaredAtlas[1] === declared[1]);
    if (!initial.autoPacked || !sameDeclared) return null;
    width = Math.max(width, initial.width);
    height = Math.max(height, initial.height);
  }
  return [width, height];
};

const assetFallbackLocation = (hir: TypedAssetHir, ir: InstantiatedAssetIr): Location => {
  const asset =
    hir.assets[ir.asset.key] ??
    Object.values(hir.assets).sort((a, b) => compareText(a.symbol.key, b.symbol.key))[0];
  if (asset !== undefined) {
    return { path: hir.modules[asset.symbol.modulePath]?.path ?? hir.rootPath, span: asset.span };
  }
  const instance = [...ir.instances].sort((a, b) => compareText(a.id, b.id))[0];
  if (instance !== undefined) return { path: instance.sourcePath, span: instance.span };
  const binding = [...ir.surfaces].sort((a, b) => compareText(a.surface.key, b.surface.key))[0];
  if (binding !== undefined) {
    return {
      path: hir.modules[binding.surface.modulePath]?.path ?? hir.rootPath,
      span: binding.span,
    };
  }
  throw new Error('Texture lowering requires a validated asset source span.');
};

const reportMaterializationFailure = (
  item: SelectedSurface,
  diagnostics: AssetDiagnostic[],
  seen: Set<string>,
): void => {
  addIssue(
    diagnostics,
    seen,
    { path: item.path, span: item.binding.span },
    'asset.texture.materialization',
    'Selected surface texture could not be materialized.',
  );
};

const materializePreparedSurfaces = (
  entries: readonly PreparedSurfaceEntry[],
  scene: TextureSceneContext,
  paintUses: ReadonlyMap<string, number>,
  diagnostics: AssetDiagnostic[],
  seen: Set<string>,
  operations: typeof textureOperations,
): Readonly<{
  readonly plans: readonly AssetTexturePlan[];
  readonly resolution: readonly [number, number] | null;
}> => {
  const target = sharedTargetAtlas(entries);
  const plans: AssetTexturePlan[] = [];
  let resolution: readonly [number, number] | null = null;
  for (const entry of entries) {
    const before = diagnostics.length;
    const plan = materializeSurfaceEntry(entry, target, scene, paintUses, operations);
    if (plan === null) {
      if (diagnostics.length === before)
        reportMaterializationFailure(entry.item, diagnostics, seen);
      continue;
    }
    if (resolution === null) resolution = freeze([plan.texture.width, plan.texture.height]);
    else if (resolution[0] !== plan.texture.width || resolution[1] !== plan.texture.height) {
      addIssue(
        diagnostics,
        seen,
        { path: entry.item.path, span: entry.item.binding.span },
        'asset.texture.resolution-mismatch',
        'All selected surfaces must use one exact atlas resolution.',
      );
      continue;
    }
    plans.push(plan);
  }
  return { plans, resolution };
};

export const lowerAssetTextures = (
  hir: TypedAssetHir,
  ir: InstantiatedAssetIr,
  operations = textureOperations,
): AssetTextureBindingResult => {
  const diagnostics: AssetDiagnostic[] = [];
  const seen = new Set<string>();
  const usages = collectGeometryUsages(ir.instances, diagnostics, seen);
  if (diagnostics.length > 0) {
    return deepFreeze({ ok: false, diagnostics: [...diagnostics].sort(compareDiagnostics) });
  }
  const bySurface = groupBy(usages, (u) => u.surfaceKey);
  const selected = selectSurfaces(hir, ir, bySurface, usages, diagnostics, seen);
  if (selected.length === 0 && diagnostics.length === 0) {
    addIssue(
      diagnostics,
      seen,
      assetFallbackLocation(hir, ir),
      'asset.texture.missing',
      'The selected asset must materialize at least one surface texture.',
    );
  }
  const scene = buildTextureSceneContext(ir);
  const paintUses = new Map<string, number>();
  const preparedEntries: PreparedSurfaceEntry[] = [];
  const issueSink: AssetTextureIssue = (path, span, code, message, hint, details) =>
    addIssue(diagnostics, seen, { path, span }, code, message, hint, details);
  for (const item of selected) {
    if (diagnostics.length >= MAX_DIAGNOSTICS) break;
    const surfaceUsages = [...(bySurface.get(item.surface.symbol.key) ?? [])].sort(compareUsage);
    const before = diagnostics.length;
    const entry = prepareSurfaceEntry(item, surfaceUsages, paintUses, issueSink);
    if (entry !== null) preparedEntries.push(entry);
    else if (diagnostics.length === before) reportMaterializationFailure(item, diagnostics, seen);
  }
  const { plans, resolution } = materializePreparedSurfaces(
    preparedEntries,
    scene,
    paintUses,
    diagnostics,
    seen,
    operations,
  );
  if (diagnostics.length > 0) {
    return deepFreeze({ ok: false, diagnostics: [...diagnostics].sort(compareDiagnostics) });
  }
  return deepFreeze({ ok: true, plans, resolution: resolution! });
};
