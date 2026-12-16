import type {
  ProgramTextureChart,
  ProgramTextureDecl,
} from '../../../../project/program/syntax/contract';
import type { SourceSpan } from '../../../../project/source/contract';
import { compareText } from '@ashfox/internal-contracts';
import { TEXTURE_MAX_RESOLUTION } from '../../../../textures/limits';
import type { TypedSurfaceContract } from '../contract';
import { prepareDraftChart, type DraftChart } from './chartPatterns';
import type { AssetTextureUsage } from './contract';
import type { TextureExpressionContext } from './expressions';
import { hasChartOverlap } from './overlap';
import { packCharts } from './pack';
import type { PaletteRole } from './palette';
import type { ChartPbrSettings } from './pbr';
import type { TextureRegion } from './raster';
import { ownEntries, type TextureReporter } from './report';

export interface PreparedChart {
  readonly paintKey: string;
  readonly fillRole: string;
  readonly chart: ProgramTextureChart;
  readonly abiWidth: number;
  readonly abiHeight: number;
  readonly origin: readonly [number, number];
  readonly autoPacked: boolean;
  readonly regions: readonly TextureRegion[];
  readonly coverage: string | null;
  readonly pbr: ChartPbrSettings;
  readonly surfaceRole?: string;
}

interface PreparedChartLayout {
  readonly atlas: readonly [number, number];
  readonly charts: readonly PreparedChart[];
}

const groupBy = <T>(items: readonly T[], keyOf: (item: T) => string): ReadonlyMap<string, T[]> => {
  const result = new Map<string, T[]>();
  for (const item of items) {
    const key = keyOf(item);
    const entries = result.get(key);
    if (entries) entries.push(item);
    else result.set(key, [item]);
  }
  return result;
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

const pow2AtLeast = (value: number): number => {
  let size = 16;
  while (size < value && size < TEXTURE_MAX_RESOLUTION) size *= 2;
  return size;
};

const resolveExplicitOrigins = (
  drafts: readonly DraftChart[],
  explicitAtlas: readonly [number, number] | null,
  report: TextureReporter,
): PreparedChartLayout | null => {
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

const finalizeChartPlacement = (
  drafts: readonly DraftChart[],
  explicitAtlas: readonly [number, number] | null,
  payloadSpan: SourceSpan,
  report: TextureReporter,
): PreparedChartLayout | null => {
  if (drafts.length === 0) {
    return Object.freeze({
      atlas: explicitAtlas ?? ([16, 16] as const),
      charts: Object.freeze([]),
    });
  }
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
  const charts = sorted.map((draft) => placedChart(draft, packed.origins.get(draft.paintKey)!));
  return Object.freeze({ atlas: packed.atlas, charts: Object.freeze(charts) });
};

// Rank first geometry uses, so paths and offsets determine ordering but never seed the raster.
const paintOrdinals = (usages: readonly AssetTextureUsage[]) => {
  const order = [...usages].sort(
    (a, b) => compareText(a.path, b.path) || a.span.start.offset - b.span.start.offset,
  );
  const slots = new Map<string, number>();
  for (const use of order) if (!slots.has(use.chart)) slots.set(use.chart, slots.size);
  return slots;
};

/** Prepare and validate every contract-declared chart, auto-packing when origins are omitted. */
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
): PreparedChartLayout | null => {
  const sources = payload.statements.filter(
    (entry): entry is ProgramTextureChart => entry.kind === 'chart',
  );
  const sourcesById = groupBy(sources, (source) => source.id);
  const usagesByChart = groupBy(usages, (usage) => usage.chart);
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
  if (drafts.length !== entries.length) return null;
  return finalizeChartPlacement(drafts, explicitAtlas, payload.span, report);
};
