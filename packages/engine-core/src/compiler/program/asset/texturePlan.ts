import { compareText, declFailure, type DiagnosticDetails } from '@ashfox/internal-contracts';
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
  readEnumOption,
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

const reportChartOverlaps = (charts: readonly PreparedChart[], report: TextureReporter): void => {
  if (charts.length < 2) return;
  const order = charts
    .map((chart, index) => ({ chart, index }))
    .sort((a, b) => a.chart.origin[0] - b.chart.origin[0]);
  for (let i = 0; i < order.length; i += 1) {
    const a = order[i]!;
    const aRight = a.chart.origin[0] + a.chart.abiWidth;
    const aTop = a.chart.origin[1];
    const aBottom = aTop + a.chart.abiHeight;
    for (let j = i + 1; j < order.length && order[j]!.chart.origin[0] < aRight; j += 1) {
      const b = order[j]!;
      if (aTop < b.chart.origin[1] + b.chart.abiHeight && b.chart.origin[1] < aBottom) {
        const later = a.index < b.index ? b.chart : a.chart;
        report.report(
          later.chart.span,
          'asset.texture.overlap',
          'Texture chart rectangles may not overlap.',
        );
      }
    }
  }
};

// ── Chart preparation ────────────────────────────────────────────────────────────────────────

type DraftChart = Omit<PreparedChart, 'origin' | 'autoPacked'> & {
  readonly origin: readonly [number, number] | null;
  readonly originSpan: SourceSpan;
};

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
    return report.fail(
      chart.span,
      'asset.texture.unused-chart',
      'Every texture chart must have a geometry usage with exact dimensions.',
    );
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
    return report.fail(
      mask.span,
      'asset.texture.invalid-mask',
      'Expected one resolved mask on a flat binary or optional chart.',
    );
  }
  const result = sampleMask(mask.source.shapes, width, height, density);
  return result.ok
    ? result.bits
    : report.fail(mask.span, 'asset.texture.invalid-mask', result.message);
};

const readIdentifierProp = (
  entry: ProgramProperty | undefined,
  code: string,
  message: string,
  report: TextureReporter,
  nonEmpty = false,
): string | undefined | null => {
  if (entry === undefined) return undefined;
  if (entry.value.kind === 'name' && (!nonEmpty || entry.value.value.length > 0))
    return entry.value.value;
  return report.fail(entry.value.span, code, message);
};

const readChartOriginAndFill = (
  chart: ProgramTextureChart,
  context: TextureExpressionContext,
  palette: ReadonlyMap<string, PaletteRole>,
  defaultPbr: ChartPbrSettings,
  report: TextureReporter,
) => {
  const props = chart.statements.filter((e): e is ProgramProperty => e.kind === 'property');
  const entries = properties(props, CHART_PROPERTY_KEYS, chart.span, report);
  if (entries === null) return null;
  const fillEntry = entries.get('fill');
  if (fillEntry === undefined) {
    return report.fail(
      chart.span,
      'asset.texture.missing-property',
      'Every chart requires a fill property.',
    );
  }
  const selected = readRole(fillEntry.value, palette, true, report, fillEntry.span);
  const pbr = readPbrProperties(entries, defaultPbr, context, report);
  const paintKeyRaw = readIdentifierProp(
    entries.get('paint_key'),
    'asset.texture.invalid-paint-key',
    'A paint key must be an identifier.',
    report,
  );
  const surfaceRole = readIdentifierProp(
    entries.get('surface_role'),
    'asset.texture.invalid-surface-role',
    'A surface_role must be an identifier.',
    report,
  );
  if (selected === null || pbr === null || paintKeyRaw === null || surfaceRole === null)
    return null;
  const originEntry = entries.get('at');
  let origin: readonly [number, number] | null = null;
  let originSpan = chart.span;
  if (originEntry !== undefined) {
    const parsed = readTexelVector(originEntry.value, context, 2, report, originEntry.span);
    if (parsed === null || parsed[0]! < 0 || parsed[1]! < 0) {
      return report.fail(
        originEntry.value.span,
        'asset.texture.invalid-origin',
        'Chart origin must be a non-negative integral texel coordinate.',
      );
    }
    origin = [parsed[0]!, parsed[1]!] as const;
    originSpan = originEntry.value.span;
  }
  return {
    origin,
    originSpan,
    paintKey: paintKeyRaw?.replaceAll('__', ':'),
    fillRole: selected.name,
    pbr,
    surfaceRole,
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
    return report.fail(
      chart.span,
      'asset.texture.chart-layout-mismatch',
      'Texture chart layout does not match its contract.',
    );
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

const placedChart = (
  { originSpan: _span, ...draft }: DraftChart,
  origin: PreparedChart['origin'],
): PreparedChart => Object.freeze({ ...draft, origin, autoPacked: draft.origin === null });

const pow2AtLeast = (value: number): number => {
  let size = 16;
  while (size < value && size < TEXTURE_MAX_RESOLUTION) size *= 2;
  return size;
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
    return report.fail(
      drafts[0]!.originSpan,
      'asset.texture.out-of-bounds',
      'Charts exceed the maximum atlas dimensions.',
    );
  }
  const charts: PreparedChart[] = [];
  for (const draft of drafts) {
    if (
      draft.origin![0] + draft.abiWidth > atlas[0] ||
      draft.origin![1] + draft.abiHeight > atlas[1]
    ) {
      return report.fail(
        draft.originSpan,
        'asset.texture.out-of-bounds',
        'Chart lies outside the permitted texture atlas.',
      );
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
    return report.fail(
      withOrigin[0]!.originSpan,
      'asset.texture.mixed-origin',
      'Charts in one texture must either all declare origin or all omit origin for auto-packing.',
    );
  }
  const sorted = [...drafts].sort((left, right) => compareText(left.paintKey, right.paintKey));
  if (sorted.some((d, i) => i > 0 && d.paintKey === sorted[i - 1]!.paintKey)) {
    return report.fail(
      payloadSpan,
      'asset.texture.duplicate-paint-key',
      'Each chart needs a unique paint key within its texture.',
    );
  }
  if (withoutOrigin.length === 0) return resolveExplicitOrigins(sorted, explicitAtlas, report);
  const packed = packCharts(
    sorted.map((d) => ({ id: d.paintKey, width: d.abiWidth, height: d.abiHeight })),
    explicitAtlas,
  );
  if (packed === null) {
    return report.fail(
      payloadSpan,
      'asset.texture.out-of-bounds',
      'Auto-packed charts do not fit within the permitted texture atlas.',
    );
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
  const val = readInteger(entry.value, context, 'plain', report, entry.span);
  if (val === 1n || val === 2n || val === 4n) return Number(val) as 1 | 2 | 4;
  return report.fail(
    entry.value.span,
    'asset.texture.invalid-density',
    'Texture density must be 1, 2, or 4.',
  );
};

const readAtlasDimensions = (
  atlas: ProgramProperty | undefined,
  context: TextureExpressionContext,
  report: TextureReporter,
): Readonly<{ readonly explicit: readonly [number, number] | null }> | null => {
  if (atlas === undefined) return { explicit: null };
  const val = readTexelVector(atlas.value, context, 2, report, atlas.span);
  if (
    val === null ||
    val[0]! <= 0 ||
    val[1]! <= 0 ||
    val[0]! > TEXTURE_MAX_RESOLUTION ||
    val[1]! > TEXTURE_MAX_RESOLUTION
  ) {
    return report.fail(
      atlas.value.span,
      'asset.texture.invalid-atlas',
      `Texture atlas width and height must each be from 1 to ${TEXTURE_MAX_RESOLUTION} texels.`,
    );
  }
  return { explicit: [val[0]!, val[1]!] as const };
};

const readBackgroundAlpha = (
  alpha: ProgramProperty,
  context: TextureExpressionContext,
  report: TextureReporter,
): 0 | 255 | null => {
  const val = readInteger(alpha.value, context, 'plain', report, alpha.span);
  if (val !== 0n && val !== 255n) {
    return report.fail(
      alpha.value.span,
      'asset.texture.invalid-alpha',
      'Texture background alpha must be exactly zero or 255.',
    );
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
    report,
  );
  if (top === null) return null;
  const background = top.get('background');
  const alpha = top.get('background_alpha');
  if (background === undefined || alpha === undefined) {
    return report.fail(
      payload.span,
      'asset.texture.missing-property',
      'Texture requires background and background_alpha properties.',
    );
  }
  const modes = modelSchemas.texture.fields.render_mode.type.values;
  const dimensions = readAtlasDimensions(top.get('atlas'), context, report);
  const backgroundAlpha = readBackgroundAlpha(alpha, context, report);
  const density = readTextureDensity(top.get('density'), context, report);
  const renderMode = readEnumOption(
    top.get('render_mode'),
    modes,
    'default',
    'asset.texture.invalid-render-mode',
    `Texture render_mode must be one of ${modes.join(', ')}.`,
    report,
    docsHint('surface'),
  );
  const defaultPbr = readPbrProperties(top, materialPbr, context, report);
  const defaultSurfaceRole = readIdentifierProp(
    top.get('surface_role'),
    'asset.texture.invalid-surface-role',
    'A surface_role must be an identifier.',
    report,
    true,
  );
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
  if (palettes.length !== 1)
    return report.fail(
      payload.span,
      'asset.texture.palette-count',
      'Texture requires exactly one palette block.',
    );
  if (grains.length > 1)
    return report.fail(
      grains[1]!.span,
      'asset.texture.grain-count',
      'Texture may declare at most one grain block.',
    );
  const grain =
    grains[0] ?? ({ kind: 'grain', algorithm: 'none', seed: null, span: payload.span } as const);
  if (grain.seed !== null && grain.seed.name !== 'seed') {
    return report.fail(
      grain.seed.span,
      'asset.texture.invalid-grain',
      'Grain accepts only the seed property.',
    );
  }
  if (tones.length > 1)
    return report.fail(
      tones[1]!.span,
      'asset.texture.duplicate-tone',
      'Texture may declare tone only once.',
    );
  return { palette: palettes[0]!, grain, tone: tones[0]?.mode ?? ('none' as const) };
};

const prepareTexture = (
  payload: ProgramTextureDecl,
  context: TextureExpressionContext,
  contract: TypedSurfaceContract,
  usages: readonly AssetTextureUsage[],
  report: TextureReporter,
  materialProperties?: readonly ProgramProperty[],
): PreparedTexture | null => {
  for (const statement of payload.statements) {
    if (!ALLOWED_TOP_STATEMENTS.has(statement.kind)) {
      report.report(
        payload.span,
        'asset.texture.invalid-statement',
        'Texture contains an unsupported top-level statement.',
      );
    }
  }
  if (report.bad) return null;
  const header = readTextureHeader(payload, context, materialProperties, report);
  const blocks = header ? readTextureBlocks(payload, report) : null;
  if (header === null || blocks === null) return null;
  const palette = readPalette(blocks.palette, context, report);
  if (palette === null) return null;
  const bgRole = readRole(header.background.value, palette, false, report, header.background.span);
  const stampDecls = payload.statements.filter(
    (e): e is ProgramTextureStampDecl => e.kind === 'stamp-decl',
  );
  const stamps = bgRole ? prepareStamps(stampDecls, palette, report) : null;
  if (bgRole === null || stamps === null) return null;
  const inline = lowerInlinePaint(payload, palette, context, report);
  const layout = prepareCharts(
    inline.payload,
    contract,
    header.explicitAtlas,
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

const repackPreparedTexture = (
  initial: PreparedTexture,
  target: readonly [number, number],
  payloadSpan: SourceSpan,
  report: TextureReporter,
): PreparedTexture | null => {
  if (initial.charts.length === 0)
    return Object.freeze({ ...initial, width: target[0], height: target[1] });
  const packed = packCharts(
    initial.charts.map((c) => ({ id: c.paintKey, width: c.abiWidth, height: c.abiHeight })),
    target,
  );
  if (packed === null) {
    return report.fail(
      payloadSpan,
      'asset.texture.out-of-bounds',
      'Auto-packed charts do not fit within the permitted texture atlas.',
    );
  }
  return Object.freeze({
    ...initial,
    width: packed.atlas[0],
    height: packed.atlas[1],
    charts: Object.freeze(
      initial.charts.map((c) => Object.freeze({ ...c, origin: packed.origins.get(c.paintKey)! })),
    ),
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

type PlanIssue = (
  location: Location,
  code: string,
  message: string,
  hint?: string,
  details?: DiagnosticDetails,
) => void;

const createPlanIssue = (diagnostics: AssetDiagnostic[]): PlanIssue => {
  const seen = new Set<string>();
  return (location, code, message, hint, details) => {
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
): readonly AssetNumberValue[] | null =>
  value &&
  typeof value === 'object' &&
  value.kind === 'vector' &&
  value.type === type &&
  Array.isArray(value.values) &&
  value.values.length === (type === 'vec2<unit>' ? 2 : 3) &&
  value.values.every(isAssetNumberValueShape) &&
  !value.values.some((entry) => entry.type !== 'unit' || entry.value.unit !== 'unit')
    ? value.values
    : null;

const readCanonicalUnit = (
  value: AssetValue | undefined,
  boundary: { readonly minimum: number; readonly maximum: number; readonly integral: boolean },
  invalidMsg: string,
  location: Location,
  issue: PlanIssue,
): number | null => {
  if (
    value === undefined ||
    !isAssetNumberValueShape(value as AssetNumberValue) ||
    (value as AssetNumberValue).value.unit !== 'unit' ||
    (boundary.integral && (value as AssetNumberValue).type !== 'unit')
  ) {
    issue(location, 'asset.texture.geometry-size', invalidMsg);
    return null;
  }
  const result = toAssetCanonicalNumber((value as AssetNumberValue).value, boundary, location.span);
  if (!result.ok) {
    for (const item of result.diagnostics) issue(location, item.code, item.message);
    return null;
  }
  return result.value;
};

const collectCylinderUsage = (
  node: InstantiatedGeometryNode,
  issue: PlanIssue,
): CollectedUsage | null => {
  const location: Location = { path: node.sourcePath, span: node.span };
  const props = Array.isArray(node.properties) ? node.properties : [];
  const readDim = (v: AssetValue | undefined, min: number) =>
    readCanonicalUnit(
      v,
      { minimum: min, maximum: TEXTURE_MAX_RESOLUTION, integral: false },
      'Cylinder dimensions require exact unit values.',
      location,
      issue,
    );
  const radius = readDim(props.find((p) => p.name === 'radius')?.value, 0);
  const height = readDim(props.find((p) => p.name === 'height')?.value, 1e-4);
  if (radius === null || height === null) return null;
  const topProp = props.find((p) => p.name === 'radius_top')?.value;
  const radiusTop = topProp === undefined ? radius : readDim(topProp, 0);
  if (radiusTop === null) return null;
  if (Math.max(radius, radiusTop) <= 0) {
    issue(
      location,
      'asset.texture.geometry-size',
      'Cylinder requires at least one positive end radius.',
    );
    return null;
  }
  const size = cylinderChartBox(radius, radiusTop, height);
  if (size.some((v) => v > TEXTURE_MAX_RESOLUTION)) {
    issue(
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
  issue: PlanIssue,
): CollectedUsage | null => {
  if (node.kind === 'cylinder') return collectCylinderUsage(node, issue);
  const location: Location = { path: node.sourcePath, span: node.span };
  const props = Array.isArray(node.properties) ? node.properties : [];
  const sizes = props.filter((p) => p.name === 'size');
  if (sizes.length !== 1) {
    issue(
      location,
      'asset.texture.geometry-size',
      `A ${node.kind} requires exactly one size property.`,
    );
    return null;
  }
  const size = sizes[0]!;
  const sizeLoc: Location = { path: node.sourcePath, span: size.span };
  const isBox = BOX_SHAPE_KINDS.has(node.kind);
  const values = unitVector(size.value, isBox ? 'vec3<unit>' : 'vec2<unit>');
  if (values === null) {
    issue(sizeLoc, 'asset.texture.geometry-size', `A ${node.kind} size has the wrong exact type.`);
    return null;
  }
  if (!positiveIntegral(values.map((v) => v.value))) {
    issue(sizeLoc, 'asset.geometry-size', geometrySizeMessage(node.kind));
    return null;
  }
  const numbers = values.map((v) =>
    readCanonicalUnit(
      v,
      TEXTURE_SIZE_BOUNDARY,
      'Geometry dimensions require exact unit values.',
      sizeLoc,
      issue,
    ),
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
  issue: PlanIssue,
): void => {
  const sizeProp = (Array.isArray(node.properties) ? node.properties : []).find(
    (p) => p.name === 'size',
  );
  const values = sizeProp ? unitVector(sizeProp.value, 'vec2<unit>') : null;
  if (!sizeProp || values === null) {
    issue(
      { path: node.sourcePath, span: node.span },
      'asset.texture.geometry-size',
      'expression_slot requires a vec2<unit> size.',
    );
    return;
  }
  const nums = values.map((v) =>
    readCanonicalUnit(
      v,
      TEXTURE_SIZE_BOUNDARY,
      'Geometry dimensions require exact unit values.',
      { path: node.sourcePath, span: sizeProp.span },
      issue,
    ),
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

const visitGeometryUsageNode = (
  node: InstantiatedGeometryNode,
  usages: CollectedUsage[],
  issue: PlanIssue,
): void => {
  const location: Location = { path: node.sourcePath, span: node.span };
  if (node.kind === 'expression_slot') {
    collectExpressionSlotUsage(node, usages, issue);
    return;
  }
  if (SURFACE_NODE_KINDS.has(node.kind)) {
    if (!node.surface || typeof node.surface !== 'object') {
      issue(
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
      issue(
        { path: node.sourcePath, span: node.surface.span },
        'asset.texture.surface-binding',
        'Geometry surface bindings require a nominal surface and chart.',
      );
      return;
    }
    const usage = collectSurfaceNodeUsage(node, issue);
    if (usage !== null) usages.push(usage);
    return;
  }
  if (node.surface !== null && node.surface !== undefined) {
    issue(
      { path: node.sourcePath, span: node.surface.span },
      'asset.texture.surface-binding',
      'Only cube and plane nodes may own a surface chart binding.',
    );
  } else if (node.kind !== 'bone' && node.kind !== 'locator' && node.kind !== 'face') {
    issue(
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
  issue: PlanIssue,
): boolean => {
  for (const node of nodes) {
    if (diagnostics.length >= MAX_DIAGNOSTICS) return false;
    visitGeometryUsageNode(node, usages, issue);
    if (!Array.isArray(node.children)) {
      issue(
        { path: node.sourcePath, span: node.span },
        'asset.texture.geometry-children',
        'Geometry children must be an array.',
      );
      continue;
    }
    if (node.children.length > 0 && !walkGeometryUsages(node.children, usages, diagnostics, issue))
      return false;
  }
  return true;
};

const collectGeometryUsages = (
  instances: readonly InstantiatedComponentInstance[],
  diagnostics: AssetDiagnostic[],
  issue: PlanIssue,
): CollectedUsage[] => {
  const usages: CollectedUsage[] = [];
  for (const instance of [...instances].sort((a, b) => compareText(a.id, b.id))) {
    if (!walkGeometryUsages(instance.geometry, usages, diagnostics, issue)) break;
  }
  return usages;
};

// ── Surface materialization & lowering entry point ───────────────────────────────────────────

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
  readonly initial: PreparedTexture;
}

const textureIdFor = (key: string, name: string): string =>
  (name.length > 0 ? name : 'surface') + '_' + sha256Digest(key).slice(7, 19);

const buildTextureAsset = (
  surface: TypedSurface,
  textureId: string,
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
  const { byteLength, contentHash } = encodeCanonicalPngSummary(
    rasterizeTextureSpec(width, height, rasterSpec),
  );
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
  const report = createTextureReporter(
    path,
    surface.span ?? contract.span,
    withStyleSources(surface.textureSource, issue),
  );
  return withTextureDiagnostics(report, () => {
    if (surface.material !== contract.material) {
      return report.fail(
        surface.span,
        'asset.texture.material-mismatch',
        'Texture surface material must match its surface contract.',
      );
    }
    if (!validateUsagesForContract(usages, contract, report)) return null;
    const payload = surfacePayload(surface, report);
    if (payload === null) return null;
    const context = createTextureExpressionContext(surface.span, report);
    const initial = prepareTexture(
      payload,
      context,
      contract,
      usages,
      report,
      surface.materialProperties,
    );
    if (initial === null) return null;
    for (const { paintKey } of initial.charts) {
      paintUses.set(paintKey, (paintUses.get(paintKey) ?? 0) + 1);
    }
    return { item, payload, context, report, initial };
  });
};

const materializeSurfaceEntry = (
  entry: PreparedSurfaceEntry,
  target: readonly [number, number] | null,
  scene: TextureSceneContext,
  paintUses: ReadonlyMap<string, number>,
): AssetTexturePlan | null =>
  withTextureDiagnostics(entry.report, () => {
    const { item, payload, context, report, initial } = entry;
    const resized =
      target !== null && (target[0] !== initial.width || target[1] !== initial.height);
    const prepared = resized
      ? repackPreparedTexture(initial, target, payload.span, report)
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
    const texture = buildTextureAsset(item.surface, textureId, prepared, composed);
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
  issue: PlanIssue,
): SelectedSurface | null => {
  const path = hir.modules[binding.surface.modulePath]?.path ?? hir.rootPath;
  const location: Location = { path, span: binding.span };
  const key = binding.surface?.key;
  if (typeof key !== 'string' || key.length === 0) {
    issue(
      location,
      'asset.texture.surface-reference',
      'Selected texture surfaces require a complete nominal identity.',
    );
    return null;
  }
  if (selected.has(key)) {
    issue(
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
    issue(
      location,
      'asset.texture.missing-surface',
      `Selected surface "${key}" is not present in typed HIR.`,
    );
    return null;
  }
  if (contract === undefined || binding.contract.key !== surface.contract.key) {
    issue(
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
  issue: PlanIssue,
): readonly SelectedSurface[] => {
  const result: SelectedSurface[] = [];
  const selected = new Set<string>();
  for (const binding of [...ir.surfaces].sort((a, b) =>
    compareText(a.surface.key, b.surface.key),
  )) {
    const entry = selectSurfaceBinding(binding, hir, bySurface, selected, issue);
    if (entry !== null) result.push(entry);
  }
  for (const usage of usages) {
    if (!selected.has(usage.surfaceKey)) {
      issue(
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
  if (asset !== undefined)
    return { path: hir.modules[asset.symbol.modulePath]?.path ?? hir.rootPath, span: asset.span };
  const instance = [...ir.instances].sort((a, b) => compareText(a.id, b.id))[0];
  if (instance !== undefined) return { path: instance.sourcePath, span: instance.span };
  const binding = [...ir.surfaces].sort((a, b) => compareText(a.surface.key, b.surface.key))[0];
  if (binding !== undefined)
    return {
      path: hir.modules[binding.surface.modulePath]?.path ?? hir.rootPath,
      span: binding.span,
    };
  throw new Error('Texture lowering requires a validated asset source span.');
};

const reportMaterializationFailure = (item: SelectedSurface, issue: PlanIssue): void =>
  issue(
    { path: item.path, span: item.binding.span },
    'asset.texture.materialization',
    'Selected surface texture could not be materialized.',
  );

const materializePreparedSurfaces = (
  entries: readonly PreparedSurfaceEntry[],
  scene: TextureSceneContext,
  paintUses: ReadonlyMap<string, number>,
  diagnostics: AssetDiagnostic[],
  issue: PlanIssue,
): Readonly<{
  readonly plans: readonly AssetTexturePlan[];
  readonly resolution: readonly [number, number] | null;
}> => {
  const target = sharedTargetAtlas(entries);
  const plans: AssetTexturePlan[] = [];
  let resolution: readonly [number, number] | null = null;
  for (const entry of entries) {
    const before = diagnostics.length;
    const plan = materializeSurfaceEntry(entry, target, scene, paintUses);
    if (plan === null) {
      if (diagnostics.length === before) reportMaterializationFailure(entry.item, issue);
      continue;
    }
    if (resolution === null) resolution = freeze([plan.texture.width, plan.texture.height]);
    else if (resolution[0] !== plan.texture.width || resolution[1] !== plan.texture.height) {
      issue(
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
): AssetTextureBindingResult => {
  const diagnostics: AssetDiagnostic[] = [];
  const issue = createPlanIssue(diagnostics);
  const usages = collectGeometryUsages(ir.instances, diagnostics, issue);
  if (diagnostics.length > 0)
    return deepFreeze({ ok: false, diagnostics: [...diagnostics].sort(compareDiagnostics) });
  const bySurface = groupBy(usages, (u) => u.surfaceKey);
  const selected = selectSurfaces(hir, ir, bySurface, usages, issue);
  if (selected.length === 0 && diagnostics.length === 0) {
    issue(
      assetFallbackLocation(hir, ir),
      'asset.texture.missing',
      'The selected asset must materialize at least one surface texture.',
    );
  }
  const scene = buildTextureSceneContext(ir);
  const paintUses = new Map<string, number>();
  const preparedEntries: PreparedSurfaceEntry[] = [];
  const issueSink: AssetTextureIssue = (path, span, code, message, hint, details) =>
    issue({ path, span }, code, message, hint, details);
  for (const item of selected) {
    if (diagnostics.length >= MAX_DIAGNOSTICS) break;
    const surfaceUsages = [...(bySurface.get(item.surface.symbol.key) ?? [])].sort(compareUsage);
    const before = diagnostics.length;
    const entry = prepareSurfaceEntry(item, surfaceUsages, paintUses, issueSink);
    if (entry !== null) preparedEntries.push(entry);
    else if (diagnostics.length === before) reportMaterializationFailure(item, issue);
  }
  const { plans, resolution } = materializePreparedSurfaces(
    preparedEntries,
    scene,
    paintUses,
    diagnostics,
    issue,
  );
  if (diagnostics.length > 0)
    return deepFreeze({ ok: false, diagnostics: [...diagnostics].sort(compareDiagnostics) });
  return deepFreeze({ ok: true, plans, resolution: resolution! });
};
