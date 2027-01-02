import { compareText } from '@ashfox/internal-contracts';
import type {
  ProgramProperty,
  ProgramTextureChart,
  ProgramTextureDecl,
} from '../../../project/program/syntax/contract';
import { CHART_PROPERTY_KEYS } from '../../../project/program/syntax/contract';
import type { SourceSpan } from '../../../project/source/contract';
import { AUTO_ATLAS_GUTTER_PX } from '../../../textures/atlas/contract';
import { extendPaddedAtlas, packMaxRectsAtlas } from '../../../textures/atlas/maxRects';
import { TEXTURE_MAX_RESOLUTION } from '../../../textures/limits';
import { sampleMask } from '../../../textures/shape/mask';
import { groupBy, hasRectMargin } from '../../rasterKernel';
import type { TypedSurfaceContract } from './ir';
import {
  integerContract,
  properties,
  readRole,
  readTexelVector,
  texelVector,
  type PaletteRole,
  chartLeafCluster,
  type TextureExpressionContext,
  type TextureReporter,
} from './textureBinding';
import type { PreparedChart } from './textureCompose';
import { readPbrProperties, type ChartPbrSettings } from './texturePbr';
import { boxRegions, type FacePaint, type TextureRegion, type TextureStamp } from './textureRaster';
import type { CollectedUsage } from './textureScene';

// ── Atlas packing & overlap detection ────────────────────────────────────────────────────────

const nextAtlasDim = (v: number): number =>
  Math.min(TEXTURE_MAX_RESOLUTION, 2 ** Math.ceil(Math.log2(Math.max(16, v))));

export const packChartRects = (
  charts: readonly PreparedChart[],
  explicitAtlas: readonly [number, number] | null,
  payloadSpan: SourceSpan,
  report: TextureReporter,
): Readonly<{ atlas: readonly [number, number]; charts: readonly PreparedChart[] }> | null => {
  const pad = Math.max(0, Math.ceil(AUTO_ATLAS_GUTTER_PX / 2));
  const pinned = charts.filter((c) => !c.autoPacked && !c.copy);
  const items = charts.flatMap((c) => [
    ...(c.autoPacked || c.copy ? [{ id: c.paintKey, width: c.abiWidth, height: c.abiHeight }] : []),
    ...(c.paints ?? []).flatMap((p) =>
      p.alternatives.map((a) => ({
        id: `${c.paintKey}/${p.stamp.id}/${p.second}/${a.key}`,
        width: a.stamp.width,
        height: a.stamp.height,
      })),
    ),
  ]);
  const packAroundOrigins = () => {
    const prefix = pinned.map((c) => ({
      x: c.origin[0],
      y: c.origin[1],
      width: c.abiWidth,
      height: c.abiHeight,
    }));
    const extra = extendPaddedAtlas(prefix, items, pad, explicitAtlas ?? TEXTURE_MAX_RESOLUTION);
    if (extra.length !== items.length) return null;
    const rects = [...prefix, ...extra];
    const extent = (axis: 'x' | 'y', dim: 'width' | 'height') =>
      nextAtlasDim(Math.max(16, ...rects.map((r) => r[axis] + r[dim] + ('id' in r ? pad : 0))));
    return {
      placements: new Map(extra.map((p) => [p.id, p])),
      width: explicitAtlas?.[0] ?? extent('x', 'width'),
      height: explicitAtlas?.[1] ?? extent('y', 'height'),
    };
  };
  const packed = pinned.length
    ? packAroundOrigins()
    : packMaxRectsAtlas(items, {
        gutterPx: pad * 2,
        borderMarginPx: pad,
        minDim: 16,
        maxDim: TEXTURE_MAX_RESOLUTION,
        explicitSize: explicitAtlas,
      });
  if (!packed)
    return report.fail(
      payloadSpan,
      'asset.texture.out-of-bounds',
      'Auto-packed charts do not fit within the permitted texture atlas.',
    );
  return {
    atlas: [packed.width, packed.height] as const,
    charts: charts.map((c) => {
      const p = packed.placements.get(c.paintKey);
      const paints = c.paints?.map((paint) => ({
        ...paint,
        alternatives: paint.alternatives.map((a) => {
          const rect = packed.placements.get(
            `${c.paintKey}/${paint.stamp.id}/${paint.second}/${a.key}`,
          )!;
          return { ...a, origin: [rect.x, rect.y] as const };
        }),
      }));
      return { ...c, autoPacked: !!p, origin: p ? ([p.x, p.y] as const) : c.origin, paints };
    }),
  };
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

interface ChartPlanEnv {
  readonly density: 1 | 2 | 4;
  readonly context: TextureExpressionContext;
  readonly palette: ReadonlyMap<string, PaletteRole>;
  readonly defaultPbr: ChartPbrSettings;
}

const resolveChartRegions = (
  chart: ProgramTextureChart,
  abi: TypedSurfaceContract['charts'][string],
  density: 1 | 2 | 4,
  usages: readonly CollectedUsage[],
  report: TextureReporter,
  tileSize?: number,
) => {
  const first = usages[0];
  if (!first)
    return report.fail(
      chart.span,
      'asset.texture.unused-chart',
      'Every texture chart must have a geometry usage with exact dimensions.',
    );
  const failUse = (use: CollectedUsage, code: string, msg: string) => (
    report.issue(use.path, use.span, code, msg),
    null
  );
  const conflict = usages.find(
    (u) =>
      u.shape.kind !== first.shape.kind ||
      u.shape.size.length !== first.shape.size.length ||
      !u.shape.size.every((v, i) => v === first.shape.size[i]),
  );
  if (conflict)
    return failUse(
      conflict,
      'asset.texture.usage-mismatch',
      'A chart may be used more than once only with identical geometry dimensions.',
    );
  const { shape } = first;
  if (shape.kind !== chart.layout)
    return failUse(
      first,
      'asset.texture.chart-layout-mismatch',
      'Geometry usage shape must match its chart layout.',
    );
  const inferred: readonly [number, number] =
    shape.kind === 'flat'
      ? [tileSize ?? shape.size[0] * density, tileSize ?? shape.size[1] * density]
      : [
          (2 * shape.size[0] + 2 * shape.size[2]) * density,
          (shape.size[1] + shape.size[2]) * density,
        ];
  let [width, height] = inferred;
  if (abi.width !== null && abi.height !== null) {
    const aw = integerContract(abi.width, report, abi.span, 'Chart width');
    const ah = integerContract(abi.height, report, abi.span, 'Chart height');
    if (aw === null || ah === null) return null;
    if (aw !== inferred[0] || ah !== inferred[1])
      return failUse(
        first,
        'asset.texture.chart-size-mismatch',
        shape.kind === 'flat'
          ? 'Flat geometry size must equal its contract chart dimensions.'
          : 'Box geometry dimensions must equal the contract chart net dimensions.',
      );
    [width, height] = [aw, ah];
  }
  const regions: readonly TextureRegion[] | null =
    shape.kind === 'flat'
      ? [
          {
            x: 0,
            y: 0,
            width,
            height,
            density: width / shape.size[0],
            pointAt: (x, y) => [x, y, 0],
          },
        ]
      : boxRegions(shape.size, density);
  if (regions === null || regions.some((r) => r.x + r.width > width || r.y + r.height > height))
    return failUse(
      first,
      'asset.texture.invalid-chart-layout',
      'Box chart face regions do not fit the declared chart rectangle.',
    );
  return { width, height, regions };
};

const readChartOriginAndFill = (
  chart: ProgramTextureChart,
  props: readonly ProgramProperty[],
  env: ChartPlanEnv,
) => {
  const { context, palette, defaultPbr } = env;
  const { report } = context;
  const entries = properties(props, CHART_PROPERTY_KEYS, chart.span, report);
  if (entries === null) return null;
  const fillEntry = entries.get('fill');
  if (fillEntry === undefined)
    return report.fail(
      chart.span,
      'asset.texture.missing-property',
      'Every chart requires a fill property.',
    );
  const cluster = chartLeafCluster(fillEntry.value);
  const selected = cluster ?? readRole(fillEntry.value, palette, true, report, fillEntry.span);
  const pbr = readPbrProperties(entries, defaultPbr, context);
  const paintKeyProp = entries.get('paint_key');
  const paintKeyRaw =
    paintKeyProp === undefined
      ? undefined
      : paintKeyProp.value.kind === 'name'
        ? paintKeyProp.value.value
        : report.fail(
            paintKeyProp.value.span,
            'asset.texture.invalid-paint-key',
            'A paint key must be an identifier.',
          );
  if (!selected || !pbr || paintKeyRaw === null) return null;
  const originEntry = entries.get('at');
  let origin: readonly [number, number] | null = null;
  let originSpan = chart.span;
  if (originEntry !== undefined) {
    const parsed = readTexelVector(originEntry.value, context, 2, originEntry.span);
    if (parsed === null || parsed[0]! < 0 || parsed[1]! < 0)
      return report.fail(
        originEntry.value.span,
        'asset.texture.invalid-origin',
        'Chart origin must be a non-negative integral texel coordinate.',
      );
    origin = [parsed[0]!, parsed[1]!] as const;
    originSpan = originEntry.value.span;
  }
  return {
    origin,
    originSpan,
    paintKey: paintKeyRaw?.replaceAll('__', ':'),
    fill: 'name' in selected ? selected.name : selected,
    pbr,
  };
};

const prepareChart = (
  chart: ProgramTextureChart,
  contractChart: TypedSurfaceContract['charts'][string],
  usages: readonly CollectedUsage[],
  ordinal: number,
  env: ChartPlanEnv,
  originSpans: Map<ProgramTextureChart, SourceSpan>,
): PreparedChart | null => {
  const { report } = env.context;
  const props = chart.statements.filter((e): e is ProgramProperty => e.kind === 'property');
  const placement = readChartOriginAndFill(chart, props, env);
  if (!placement) return null;
  const mask = chart.statements.find((e) => e.kind === 'mask');
  const paint = placement.fill;
  const tileSize = typeof paint === 'string' ? undefined : paint.size;
  if (tileSize !== undefined && mask)
    return report.fail(
      chart.span,
      'asset.texture.invalid-mask',
      'A leaf cluster supplies its own mask.',
    );
  const resolved = resolveChartRegions(chart, contractChart, env.density, usages, report, tileSize);
  if (!resolved) return null;
  let coverage: string | null = null;
  if (mask && mask.source.kind === 'inline') {
    const result = sampleMask(mask.source.shapes, resolved.width, resolved.height, env.density);
    if (result.ok) coverage = result.bits;
    else report.report(mask.span, 'asset.texture.invalid-mask', result.message);
  }
  if (coverage === null && !tileSize && contractChart.coverage === 'binary') return null;
  if (placement.origin !== null) originSpans.set(chart, placement.originSpan);
  return {
    chart,
    abiWidth: resolved.width,
    abiHeight: resolved.height,
    paint,
    paintKey: placement.paintKey ?? '@' + ordinal.toString().padStart(8, '0'),
    origin: placement.origin ?? ([0, 0] as const),
    autoPacked: placement.origin === null,
    regions: resolved.regions,
    coverage,
    pbr: placement.pbr,
  };
};

const finalizeChartPlacement = (
  charts: readonly PreparedChart[],
  originSpans: ReadonlyMap<ProgramTextureChart, SourceSpan>,
  explicitAtlas: readonly [number, number] | null,
  payloadSpan: SourceSpan,
  report: TextureReporter,
) => {
  if (charts.length === 0) return { atlas: explicitAtlas ?? ([16, 16] as const), charts: [] };
  const originSpan = (c: PreparedChart) => originSpans.get(c.chart) ?? c.chart.span;
  const withOrigin = charts.find((c) => !c.autoPacked);
  const hasAuto = charts.some((c) => c.autoPacked);
  if (withOrigin && hasAuto)
    return report.fail(
      originSpan(withOrigin),
      'asset.texture.mixed-origin',
      'Charts in one texture must either all declare origin or all omit origin for auto-packing.',
    );
  const sorted = [...charts].sort((left, right) => compareText(left.paintKey, right.paintKey));
  if (sorted.some((c, i) => i > 0 && c.paintKey === sorted[i - 1]!.paintKey))
    return report.fail(
      payloadSpan,
      'asset.texture.duplicate-paint-key',
      'Each chart needs a unique paint key within its texture.',
    );
  if (hasAuto) return packChartRects(sorted, explicitAtlas, payloadSpan, report);
  const originals = sorted.filter((c) => !c.copy);
  const maxRight = Math.max(...originals.map((c) => c.origin[0] + c.abiWidth), 16);
  const maxBottom = Math.max(...originals.map((c) => c.origin[1] + c.abiHeight), 16);
  const atlas: readonly [number, number] =
    explicitAtlas ?? ([nextAtlasDim(maxRight), nextAtlasDim(maxBottom)] as const);
  if (
    maxRight > TEXTURE_MAX_RESOLUTION ||
    maxBottom > TEXTURE_MAX_RESOLUTION ||
    atlas[0] * atlas[1] > TEXTURE_MAX_RESOLUTION ** 2
  )
    return report.fail(
      originSpan(sorted[0]!),
      'asset.texture.out-of-bounds',
      'Charts exceed the maximum atlas dimensions.',
    );
  for (const c of sorted) {
    if (c.origin[0] + c.abiWidth > atlas[0] || c.origin[1] + c.abiHeight > atlas[1])
      return report.fail(
        originSpan(c),
        'asset.texture.out-of-bounds',
        'Chart lies outside the permitted texture atlas.',
      );
  }
  reportChartOverlaps(originals, report);
  if (sorted.some((c) => c.copy || c.paints?.some((p) => p.alternatives.length)))
    return packChartRects(sorted, explicitAtlas, payloadSpan, report);
  return { atlas, charts: sorted };
};

const overlapsPaint = (a: FacePaint, b: FacePaint) =>
  a.x < b.x + b.stamp.width &&
  b.x < a.x + a.stamp.width &&
  a.y < b.y + b.stamp.height &&
  b.y < a.y + a.stamp.height;

const matchingPair = (paints: readonly FacePaint[], paint: FacePaint) => {
  const first = paints.find((p) => !p.second && p.stamp.id === paint.stamp.id);
  return (
    first &&
    paint.initial &&
    first.initial === paint.initial &&
    first.alternatives.length === paint.alternatives.length &&
    first.alternatives.every((a) => paint.alternatives.some((b) => a.key === b.key))
  );
};

const preparePaint = (
  chart: PreparedChart,
  usage: CollectedUsage,
  palette: ReadonlyMap<string, PaletteRole>,
  context: TextureExpressionContext,
): FacePaint[] | null => {
  const paints: FacePaint[] = [];
  for (const patch of usage.paint!.patches!) {
    const fail = (message: string) => {
      context.report.issue(usage.path, patch.span, 'asset.texture.invalid-patch', message);
      return null;
    };
    const region = chart.regions.find((r) => r.direction === patch.face);
    if (!region) return fail('Expected a box face direction.');
    const at = texelVector(
      patch.at.kind === 'vector' ? patch.at.values : [],
      2,
      patch.span,
      context.report,
    );
    if (!at) return null;
    const rows = patch.frames.find((f) => f.key === patch.initial)!.rows;
    const [width, height] = [rows[0]!.length, rows.length];
    if (!hasRectMargin(at[0]!, at[1]!, width, height, region.width, region.height, 0))
      return fail('Patch must fit within the native face grid.');
    const unknown = patch.frames
      .flatMap((f) => f.rows)
      .join('')
      .split('')
      .find((key) => key !== '.' && !palette.has(key));
    if (unknown) return fail(`Unknown patch palette key "${unknown}".`);
    const stamp = (art: readonly string[]): TextureStamp => ({
      id: patch.id,
      width,
      height,
      cells: Array.from(art.join(''), (role) => (role === '.' ? null : { role })),
    });
    const paint: FacePaint = {
      x: region.x + at[0]!,
      y: region.y + at[1]!,
      stamp: stamp(rows),
      initial: patch.initial,
      second: patch.second ?? false,
      alternatives: patch.frames
        .filter((f) => f.key !== patch.initial)
        .map((f) => ({ key: f.key, stamp: stamp(f.rows), origin: [0, 0] })),
    };
    if (
      paints.some(
        (p) => overlapsPaint(p, paint) || (p.stamp.id === patch.id && p.second === paint.second),
      )
    )
      return fail('Patches need distinct names and disjoint rectangles.');
    paints.push(paint);
  }
  if (paints.some((paint) => paint.second && !matchingPair(paints, paint))) {
    context.report.issue(
      usage.path,
      usage.span,
      'asset.texture.invalid-patch',
      'A paired patch requires matching initial and variant keys.',
    );
    return null;
  }
  return paints;
};

const chartPaints = (
  chart: PreparedChart,
  usages: readonly CollectedUsage[],
  palette: ReadonlyMap<string, PaletteRole>,
  context: TextureExpressionContext,
): PreparedChart[] => {
  const result = usages.some((u) => !u.paint) ? [chart] : [];
  for (const usage of usages) {
    if (!usage.paint) continue;
    const paints = preparePaint(chart, usage, palette, context);
    if (!paints) return [];
    result.push({
      ...chart,
      paints,
      usageId: usage.paint.id,
      seedKey: chart.paintKey,
      copy: result.length > 0,
      paintKey: result.length ? `${chart.paintKey}/${usage.paint.id}` : chart.paintKey,
    });
  }
  return result;
};

export const prepareCharts = (
  payload: ProgramTextureDecl,
  contract: TypedSurfaceContract,
  explicitAtlas: readonly [number, number] | null,
  usages: readonly CollectedUsage[],
  env: ChartPlanEnv,
) => {
  const sourceById = new Map(
    payload.statements
      .filter((e): e is ProgramTextureChart => e.kind === 'chart')
      .map((s) => [s.id, s] as const),
  );
  const usagesByChart = groupBy(usages, (u) => u.chart);
  const ordinals = new Map<string, number>();
  for (const use of [...usages].sort(
    (a, b) => compareText(a.path, b.path) || a.span.start.offset - b.span.start.offset,
  ))
    if (!ordinals.has(use.chart)) ordinals.set(use.chart, ordinals.size);
  const charts: PreparedChart[] = [];
  const originSpans = new Map<ProgramTextureChart, SourceSpan>();
  for (const id of Object.keys(contract.charts).sort()) {
    const chart = prepareChart(
      sourceById.get(id)!,
      contract.charts[id]!,
      usagesByChart.get(id) ?? [],
      ordinals.get(id)!,
      env,
      originSpans,
    );
    if (chart === null) return null;
    const placed = chartPaints(chart, usagesByChart.get(id) ?? [], env.palette, env.context);
    if (!placed.length) return null;
    charts.push(...placed);
  }
  return finalizeChartPlacement(
    charts,
    originSpans,
    explicitAtlas,
    payload.span,
    env.context.report,
  );
};
