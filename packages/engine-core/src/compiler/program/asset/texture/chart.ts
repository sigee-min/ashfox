import { compareText } from '@ashfox/internal-contracts';
import type {
  ProgramProperty,
  ProgramTextureChart,
  ProgramTextureDecl,
} from '../../../../project/program/syntax/contract';
import { CHART_PROPERTY_KEYS } from '../../../../project/program/syntax/contract';
import type { SourceSpan } from '../../../../project/source/contract';
import { AUTO_ATLAS_GUTTER_PX } from '../../../../textures/atlas/contract';
import { packMaxRectsAtlas } from '../../../../textures/atlas/maxRects';
import { TEXTURE_MAX_RESOLUTION } from '../../../../textures/limits';
import { sampleMask } from '../../../../textures/shape/mask';
import { type TypedSurfaceContract } from '../ir';
import { type ChartPbrSettings, type PreparedChart } from './ao';
import { readPbrProperties } from './pbr';
import { boxRegions, type TextureRegion } from './raster';
import {
  integerContract,
  ownEntries,
  properties,
  propertyIssue,
  readTexelVector,
  type AssetTextureUsage,
  type TextureExpressionContext,
  type TextureReporter,
} from './contract';
import { readRole, type PaletteRole } from './palette';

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
  return Object.freeze({
    atlas: Object.freeze([packed.width, packed.height] as const),
    origins,
  });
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
    return {
      width,
      height,
      regions: Object.freeze([flatRegion(width, height, density)]),
    };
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
    sorted.map((d) => ({
      id: d.paintKey,
      width: d.abiWidth,
      height: d.abiHeight,
    })),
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

export const groupBy = <T>(
  items: readonly T[],
  keyOf: (item: T) => string,
): ReadonlyMap<string, T[]> => {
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

export const prepareCharts = (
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
