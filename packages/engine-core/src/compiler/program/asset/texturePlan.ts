import { compareText, declFailure, type DiagnosticDetails } from '@ashfox/internal-contracts';
import { deepFreeze } from '../../../immutable';
import type { AssetId, TextureAsset } from '../../../model';
import { cylinderChartBox } from '../../../model/cylinderLayout';
import { sealCanonicalTextureRaster } from '../../../model/texture';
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
import { groupBy } from '../../rasterKernel';
import { geometrySizeMessage, positiveIntegral } from './geometry';
import {
  ASSET_BUDGET,
  compareDiagnostics,
  withStyleSources,
  type AssetIssue,
  type InstantiatedAssetIr,
  type InstantiatedGeometryNode,
  type InstantiatedSurfaceBinding,
  type TypedAssetHir,
  type TypedSurface,
  type TypedSurfaceContract,
} from './ir';
import { composeTextureCharts, type PreparedChart, type PreparedTexture } from './textureCompose';
import { DEFAULT_CHART_PBR, readPbrProperties, type ChartPbrSettings } from './texturePbr';
import { buildTextureSceneContext } from './textureScene';
import {
  boxRegions,
  createPropReader,
  createTextureExpressionContext,
  createTextureReporter,
  integerContract,
  lowerInlinePaint,
  ownEntries,
  prepareStamps,
  properties,
  readInteger,
  readPalette,
  readRole,
  readTexelVector,
  surfacePayload,
  type AssetTexturePlan,
  type PaletteRole,
  type TextureExpressionContext,
  type TextureRegion,
  type TextureReporter,
  type TextureSceneContext,
} from './textureRaster';
import {
  assetVectorDescriptor,
  readExactScalar,
  type AssetNumberValue,
  type AssetValue,
  type CanonicalBoundary,
} from './value';

// ── Atlas packing & overlap detection ────────────────────────────────────────────────────────

const packChartRects = (
  charts: readonly PreparedChart[],
  explicitAtlas: readonly [number, number] | null,
  payloadSpan: SourceSpan,
  report: TextureReporter,
): Readonly<{
  readonly atlas: readonly [number, number];
  readonly charts: readonly PreparedChart[];
}> | null => {
  const pad = Math.max(0, Math.ceil(AUTO_ATLAS_GUTTER_PX / 2));
  const packed = packMaxRectsAtlas(
    charts.map((c) => ({ id: c.paintKey, width: c.abiWidth, height: c.abiHeight })),
    {
      gutterPx: pad * 2,
      borderMarginPx: pad,
      minDim: 16,
      maxDim: TEXTURE_MAX_RESOLUTION,
      explicitSize: explicitAtlas,
    },
  );
  if (!packed)
    return report.fail(
      payloadSpan,
      'asset.texture.out-of-bounds',
      'Auto-packed charts do not fit within the permitted texture atlas.',
    );
  return {
    atlas: [packed.width, packed.height] as const,
    charts: charts.map((c) => {
      const p = packed.placements.get(c.paintKey)!;
      return { ...c, origin: [p.x, p.y] as const };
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
  readonly report: TextureReporter;
  readonly defaultSurfaceRole?: string;
}

const resolveChartRegions = (
  chart: ProgramTextureChart,
  abi: TypedSurfaceContract['charts'][string],
  density: 1 | 2 | 4,
  usages: readonly CollectedUsage[],
  report: TextureReporter,
) => {
  const first = usages[0];
  if (!first)
    return report.fail(
      chart.span,
      'asset.texture.unused-chart',
      'Every texture chart must have a geometry usage with exact dimensions.',
    );
  const conflict = usages.find(
    (u) =>
      u.shape.kind !== first.shape.kind ||
      u.shape.size.length !== first.shape.size.length ||
      !u.shape.size.every((v, i) => v === first.shape.size[i]),
  );
  if (conflict) {
    report.issue(
      conflict.path,
      conflict.span,
      'asset.texture.usage-mismatch',
      'A chart may be used more than once only with identical geometry dimensions.',
    );
    return null;
  }
  const { shape } = first;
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
  let [width, height] = inferred;
  if (abi.width !== null && abi.height !== null) {
    const aw = integerContract(abi.width, report, abi.span, 'Chart width');
    const ah = integerContract(abi.height, report, abi.span, 'Chart height');
    if (aw === null || ah === null) return null;
    if (aw !== inferred[0] || ah !== inferred[1]) {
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
    [width, height] = [aw, ah];
  }
  const regions =
    shape.kind === 'flat'
      ? ([
          {
            x: 0,
            y: 0,
            width,
            height,
            density,
            pointAt: (x: number, y: number) => [x, y, 0] as const,
          },
        ] as readonly TextureRegion[])
      : boxRegions(shape.size, density);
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

const prepareChart = (
  chart: ProgramTextureChart,
  contractChart: TypedSurfaceContract['charts'][string],
  usages: readonly CollectedUsage[],
  ordinal: number,
  env: ChartPlanEnv,
  originSpans: Map<ProgramTextureChart, SourceSpan>,
): PreparedChart | null => {
  if (chart.layout !== contractChart.layout)
    return env.report.fail(
      chart.span,
      'asset.texture.chart-layout-mismatch',
      'Texture chart layout does not match its contract.',
    );
  const resolved = resolveChartRegions(chart, contractChart, env.density, usages, env.report);
  const placement = readChartOriginAndFill(chart, env);
  if (resolved === null || placement === null) return null;
  let coverage: string | null = null;
  const masks = chart.statements.filter((entry) => entry.kind === 'mask');
  const mask = masks[0];
  if (!mask) {
    if (contractChart.coverage === 'binary')
      env.report.report(
        chart.span,
        'asset.texture.missing-mask',
        'A binary chart requires a mask.',
      );
  } else if (
    masks.length > 1 ||
    chart.layout !== 'flat' ||
    contractChart.coverage === 'opaque' ||
    mask.source.kind !== 'inline'
  ) {
    env.report.report(
      mask.span,
      'asset.texture.invalid-mask',
      'Expected one resolved mask on a flat binary or optional chart.',
    );
  } else {
    const result = sampleMask(mask.source.shapes, resolved.width, resolved.height, env.density);
    if (result.ok) coverage = result.bits;
    else env.report.report(mask.span, 'asset.texture.invalid-mask', result.message);
  }
  if (coverage === null && contractChart.coverage === 'binary') return null;
  if (placement.origin !== null) originSpans.set(chart, placement.originSpan);
  const surfaceRole = placement.surfaceRole ?? env.defaultSurfaceRole;
  return {
    chart,
    abiWidth: resolved.width,
    abiHeight: resolved.height,
    fillRole: placement.fillRole,
    paintKey: placement.paintKey ?? '@' + ordinal.toString().padStart(8, '0'),
    origin: placement.origin ?? ([0, 0] as const),
    autoPacked: placement.origin === null,
    regions: resolved.regions,
    coverage,
    pbr: placement.pbr,
    ...(surfaceRole !== undefined ? { surfaceRole } : {}),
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
  const withOrigin = charts.filter((c) => !c.autoPacked);
  const withoutOrigin = charts.filter((c) => c.autoPacked);
  if (withOrigin.length > 0 && withoutOrigin.length > 0)
    return report.fail(
      originSpans.get(withOrigin[0]!.chart) ?? withOrigin[0]!.chart.span,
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
  if (withoutOrigin.length === 0) {
    const pow2 = (v: number) => {
      let s = 16;
      while (s < v && s < TEXTURE_MAX_RESOLUTION) s *= 2;
      return s;
    };
    const maxRight = Math.max(...sorted.map((c) => c.origin[0] + c.abiWidth), 16);
    const maxBottom = Math.max(...sorted.map((c) => c.origin[1] + c.abiHeight), 16);
    const atlas: readonly [number, number] =
      explicitAtlas ?? ([pow2(maxRight), pow2(maxBottom)] as const);
    if (
      maxRight > TEXTURE_MAX_RESOLUTION ||
      maxBottom > TEXTURE_MAX_RESOLUTION ||
      atlas[0] * atlas[1] > TEXTURE_MAX_RESOLUTION ** 2
    )
      return report.fail(
        originSpans.get(sorted[0]!.chart) ?? sorted[0]!.chart.span,
        'asset.texture.out-of-bounds',
        'Charts exceed the maximum atlas dimensions.',
      );
    for (const c of sorted) {
      if (c.origin[0] + c.abiWidth > atlas[0] || c.origin[1] + c.abiHeight > atlas[1])
        return report.fail(
          originSpans.get(c.chart) ?? c.chart.span,
          'asset.texture.out-of-bounds',
          'Chart lies outside the permitted texture atlas.',
        );
    }
    reportChartOverlaps(sorted, report);
    return { atlas, charts: sorted };
  }
  return packChartRects(sorted, explicitAtlas, payloadSpan, report);
};

const readChartOriginAndFill = (chart: ProgramTextureChart, env: ChartPlanEnv) => {
  const { context, palette, defaultPbr, report } = env;
  const props = chart.statements.filter((e): e is ProgramProperty => e.kind === 'property');
  const entries = properties(props, CHART_PROPERTY_KEYS, chart.span, report);
  if (entries === null) return null;
  const fillEntry = entries.get('fill');
  if (fillEntry === undefined)
    return report.fail(
      chart.span,
      'asset.texture.missing-property',
      'Every chart requires a fill property.',
    );
  const r = createPropReader(entries, context, report);
  const selected = readRole(fillEntry.value, palette, true, report, fillEntry.span);
  const pbr = readPbrProperties(entries, defaultPbr, context, report);
  const paintKeyRaw = r.ident(
    'paint_key',
    'asset.texture.invalid-paint-key',
    'A paint key must be an identifier.',
  );
  const surfaceRole = r.ident(
    'surface_role',
    'asset.texture.invalid-surface-role',
    'A surface_role must be an identifier.',
  );
  if (!selected || !pbr || paintKeyRaw === null || surfaceRole === null) return null;
  const originEntry = entries.get('at');
  let origin: readonly [number, number] | null = null;
  let originSpan = chart.span;
  if (originEntry !== undefined) {
    const parsed = readTexelVector(originEntry.value, context, 2, report, originEntry.span);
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
    fillRole: selected.name,
    pbr,
    surfaceRole,
  };
};

const prepareCharts = (
  payload: ProgramTextureDecl,
  contract: TypedSurfaceContract,
  explicitAtlas: readonly [number, number] | null,
  usages: readonly CollectedUsage[],
  env: ChartPlanEnv,
) => {
  const sources = payload.statements.filter((e): e is ProgramTextureChart => e.kind === 'chart');
  const sourcesById = groupBy(sources, (s) => s.id);
  const usagesByChart = groupBy(usages, (u) => u.chart);
  const ordinals = new Map<string, number>();
  for (const use of [...usages].sort(
    (a, b) => compareText(a.path, b.path) || a.span.start.offset - b.span.start.offset,
  ))
    if (!ordinals.has(use.chart)) ordinals.set(use.chart, ordinals.size);
  const entries = ownEntries(contract.charts);
  const charts: PreparedChart[] = [];
  const originSpans = new Map<ProgramTextureChart, SourceSpan>();
  for (const [id, abi] of entries) {
    const matches = sourcesById.get(id) ?? [];
    if (matches.length !== 1) {
      env.report.report(
        matches[1]?.span ?? payload.span,
        'asset.texture.chart-count',
        'Texture must declare each contract chart exactly once.',
      );
      continue;
    }
    const chart = prepareChart(
      matches[0]!,
      abi,
      usagesByChart.get(id) ?? [],
      ordinals.get(id)!,
      env,
      originSpans,
    );
    if (chart !== null) charts.push(chart);
  }
  for (const chart of sources)
    if (contract.charts[chart.id] === undefined)
      env.report.report(
        chart.span,
        'asset.texture.unknown-chart',
        'Texture chart is not declared by the surface contract.',
      );
  return charts.length !== entries.length
    ? null
    : finalizeChartPlacement(charts, originSpans, explicitAtlas, payload.span, env.report);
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

const readTextureHeader = (
  payload: ProgramTextureDecl,
  context: TextureExpressionContext,
  materialProperties: readonly ProgramProperty[] | undefined,
  report: TextureReporter,
) => {
  const materialPbr = materialProperties?.length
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
  const [background, alpha] = [top.get('background'), top.get('background_alpha')];
  if (!background || !alpha)
    return report.fail(
      payload.span,
      'asset.texture.missing-property',
      'Texture requires background and background_alpha properties.',
    );
  const r = createPropReader(top, context, report);
  const modes = modelSchemas.texture.fields.render_mode.type.values;
  let explicitAtlas: readonly [number, number] | null = null;
  const atlasProp = top.get('atlas');
  if (atlasProp !== undefined) {
    const val = readTexelVector(atlasProp.value, context, 2, report, atlasProp.span);
    if (
      val === null ||
      val[0]! <= 0 ||
      val[1]! <= 0 ||
      val[0]! > TEXTURE_MAX_RESOLUTION ||
      val[1]! > TEXTURE_MAX_RESOLUTION
    )
      return report.fail(
        atlasProp.value.span,
        'asset.texture.invalid-atlas',
        `Texture atlas width and height must each be from 1 to ${TEXTURE_MAX_RESOLUTION} texels.`,
      );
    explicitAtlas = [val[0]!, val[1]!] as const;
  }
  const readAllowedInt = <T extends number>(
    key: string,
    allowed: readonly T[],
    fallback: bigint | undefined,
    code: string,
    msg: string,
  ): T | null => {
    const prop = top.get(key);
    const val =
      prop === undefined ? fallback : readInteger(prop.value, context, 'plain', report, prop.span);
    return val !== undefined && val !== null && allowed.some((a) => BigInt(a) === val)
      ? (Number(val) as T)
      : report.fail(prop!.value.span, code, msg);
  };
  const backgroundAlpha = readAllowedInt(
    'background_alpha',
    [0, 255] as const,
    undefined,
    'asset.texture.invalid-alpha',
    'Texture background alpha must be exactly zero or 255.',
  );
  const density = readAllowedInt(
    'density',
    [1, 2, 4] as const,
    1n,
    'asset.texture.invalid-density',
    'Texture density must be 1, 2, or 4.',
  );
  const renderMode = r.enum(
    'render_mode',
    modes,
    'default',
    `Texture render_mode must be one of ${modes.join(', ')}.`,
    'asset.texture.invalid-render-mode',
    docsHint('surface'),
  );
  const defaultPbr = readPbrProperties(top, materialPbr, context, report);
  const defaultSurfaceRole = r.ident(
    'surface_role',
    'asset.texture.invalid-surface-role',
    'A surface_role must be an identifier.',
    true,
  );
  if ([backgroundAlpha, density, renderMode, defaultPbr, defaultSurfaceRole].includes(null))
    return null;
  return {
    background,
    explicitAtlas,
    backgroundAlpha: backgroundAlpha!,
    density: density!,
    renderMode: renderMode!,
    defaultPbr: defaultPbr!,
    ...(defaultSurfaceRole !== undefined ? { defaultSurfaceRole: defaultSurfaceRole! } : {}),
  };
};

const prepareTexture = (
  payload: ProgramTextureDecl,
  context: TextureExpressionContext,
  contract: TypedSurfaceContract,
  usages: readonly CollectedUsage[],
  report: TextureReporter,
  materialProperties?: readonly ProgramProperty[],
): PreparedTexture | null => {
  for (const statement of payload.statements)
    if (!ALLOWED_TOP_STATEMENTS.has(statement.kind))
      report.report(
        payload.span,
        'asset.texture.invalid-statement',
        'Texture contains an unsupported top-level statement.',
      );
  if (report.bad) return null;
  const header = readTextureHeader(payload, context, materialProperties, report);
  if (!header) return null;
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
  if (grain.seed !== null && grain.seed.name !== 'seed')
    return report.fail(
      grain.seed.span,
      'asset.texture.invalid-grain',
      'Grain accepts only the seed property.',
    );
  if (tones.length > 1)
    return report.fail(
      tones[1]!.span,
      'asset.texture.duplicate-tone',
      'Texture may declare tone only once.',
    );
  const palette = readPalette(palettes[0]!, context, report);
  if (!palette) return null;
  const bgRole = readRole(header.background.value, palette, false, report, header.background.span);
  const stampDecls = payload.statements.filter(
    (e): e is ProgramTextureStampDecl => e.kind === 'stamp-decl',
  );
  const stamps = bgRole ? prepareStamps(stampDecls, palette, report) : null;
  if (!bgRole || !stamps) return null;
  const inline = lowerInlinePaint(payload, palette, context, report);
  const layout = prepareCharts(inline.payload, contract, header.explicitAtlas, usages, {
    density: header.density,
    context,
    palette: inline.palette,
    defaultPbr: header.defaultPbr,
    report,
    defaultSurfaceRole: header.defaultSurfaceRole,
  });
  if (layout === null || report.bad) return null;
  return {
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
    grain,
    tone: tones[0]?.mode ?? ('none' as const),
    defaultPbr: header.defaultPbr,
    ...(header.defaultSurfaceRole !== undefined
      ? { defaultSurfaceRole: header.defaultSurfaceRole }
      : {}),
  };
};

// ── Geometry usage collection ────────────────────────────────────────────────────────────────

const MAX_DIAGNOSTICS = ASSET_BUDGET.diagnostics;
const TEXTURE_SIZE_BOUNDARY: CanonicalBoundary = {
  minimum: 1,
  maximum: TEXTURE_MAX_RESOLUTION,
  integral: true,
};
const BOX_SHAPE_KINDS = new Set(['cube', 'taper', 'wedge']);
const SURFACE_NODE_KINDS = new Set(['cube', 'plane', 'taper', 'wedge', 'cylinder']);

interface Location {
  readonly path: string;
  readonly span: SourceSpan;
}
interface CollectedUsage {
  readonly surfaceKey: string;
  readonly path: string;
  readonly chart: string;
  readonly shape: Readonly<
    | { readonly kind: 'box'; readonly size: readonly [number, number, number] }
    | { readonly kind: 'flat'; readonly size: readonly [number, number] }
  >;
  readonly span: SourceSpan;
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
    diagnostics.push({
      ...declFailure(code, message, location.span, details),
      path: location.path,
      ...(hint !== undefined ? { hint } : {}),
    });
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
): readonly AssetNumberValue[] | null => {
  const info = assetVectorDescriptor(type);
  return info &&
    value &&
    typeof value === 'object' &&
    value.kind === 'vector' &&
    value.type === type &&
    Array.isArray(value.values) &&
    value.values.length === info.arity &&
    !value.values.some((entry) => entry.type !== 'unit' || entry.value.unit !== 'unit')
    ? value.values
    : null;
};

const readCanonicalUnit = (
  value: AssetValue | undefined,
  boundary: CanonicalBoundary,
  invalidMsg: string,
  location: Location,
  issue: PlanIssue,
): number | null =>
  readExactScalar(
    value,
    'unit',
    boundary,
    location.span,
    'asset.texture.geometry-size',
    invalidMsg,
    (code, msg) => issue(location, code, msg),
  );

const readUnitSizeVec = (
  values: readonly AssetNumberValue[],
  loc: Location,
  issue: PlanIssue,
): number[] | null => {
  const nums = values.map((v) =>
    readCanonicalUnit(
      v,
      TEXTURE_SIZE_BOUNDARY,
      'Geometry dimensions require exact unit values.',
      loc,
      issue,
    ),
  );
  return nums.some((n): n is null => n === null) ? null : (nums as number[]);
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
  return {
    surfaceKey: node.surface!.surface.key,
    path: node.sourcePath,
    chart: node.surface!.chart,
    shape: { kind: 'box', size: [size[0], size[1], size[2]] },
    span: node.span,
  };
};

const collectSurfaceNodeUsage = (
  node: InstantiatedGeometryNode,
  issue: PlanIssue,
): CollectedUsage | null => {
  if (node.kind === 'cylinder') return collectCylinderUsage(node, issue);
  const location: Location = { path: node.sourcePath, span: node.span };
  const sizes = (Array.isArray(node.properties) ? node.properties : []).filter(
    (p) => p.name === 'size',
  );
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
  const numbers = readUnitSizeVec(values, sizeLoc, issue);
  if (numbers === null) return null;
  return {
    surfaceKey: node.surface!.surface.key,
    path: node.sourcePath,
    chart: node.surface!.chart,
    shape: isBox
      ? { kind: 'box', size: [numbers[0]!, numbers[1]!, numbers[2]!] }
      : { kind: 'flat', size: [numbers[0]!, numbers[1]!] },
    span: size.span,
  };
};

const walkGeometryUsages = (
  nodes: readonly InstantiatedGeometryNode[],
  usages: CollectedUsage[],
  diagnostics: AssetDiagnostic[],
  issue: PlanIssue,
): boolean => {
  for (const node of nodes) {
    if (diagnostics.length >= MAX_DIAGNOSTICS) return false;
    if (node.kind === 'expression_slot') {
      const sizeProp = node.properties.find((p) => p.name === 'size');
      const values = sizeProp ? unitVector(sizeProp.value, 'vec2<unit>') : null;
      const nums =
        sizeProp && values
          ? readUnitSizeVec(values, { path: node.sourcePath, span: sizeProp.span }, issue)
          : (issue(
              { path: node.sourcePath, span: node.span },
              'asset.texture.geometry-size',
              'expression_slot requires a vec2<unit> size.',
            ),
            null);
      if (nums)
        for (const variant of node.expressionVariants ?? [])
          usages.push({
            surfaceKey: variant.surface.surface.key,
            chart: variant.surface.chart,
            shape: { kind: 'flat', size: [nums[0]!, nums[1]!] },
            span: variant.span,
            path: node.sourcePath,
          });
    } else if (SURFACE_NODE_KINDS.has(node.kind)) {
      if (!node.surface)
        issue(
          { path: node.sourcePath, span: node.span },
          'asset.texture.surface-binding',
          `Every ${node.kind} requires exactly one surface chart binding.`,
        );
      else {
        const usage = collectSurfaceNodeUsage(node, issue);
        if (usage !== null) usages.push(usage);
      }
    }
    if (node.children.length > 0 && !walkGeometryUsages(node.children, usages, diagnostics, issue))
      return false;
  }
  return true;
};

// ── Surface materialization & lowering entry point ───────────────────────────────────────────

interface PreparedSurface {
  readonly bindingSpan: SourceSpan;
  readonly surface: TypedSurface;
  readonly path: string;
  readonly payload: ProgramTextureDecl;
  readonly context: TextureExpressionContext;
  readonly report: TextureReporter;
  readonly prepared: PreparedTexture;
}

const buildTextureAsset = (
  surface: TypedSurface,
  textureId: string,
  prepared: PreparedTexture,
  composed: NonNullable<ReturnType<typeof composeTextureCharts>>,
): TextureAsset => {
  const { width, height } = prepared;
  const raster = sealCanonicalTextureRaster({
    background: prepared.background,
    backgroundAlpha: prepared.backgroundAlpha,
    canvasDetails: composed.details,
    alphaMasks: composed.masks,
  });
  const { byteLength, contentHash } = encodeCanonicalPngSummary(
    rasterizeTextureSpec(width, height, raster),
  );
  const surfaceRoles = prepared.charts
    .filter((c): c is PreparedChart & { readonly surfaceRole: string } => Boolean(c.surfaceRole))
    .map((c) => ({
      rect: [c.origin[0], c.origin[1], c.abiWidth, c.abiHeight] as const,
      role: c.surfaceRole,
    }));
  return {
    id: textureId as AssetId,
    name: surface.symbol.name,
    width,
    height,
    source: {
      bucket: 'inline',
      key: `${textureId}.png`,
      contentType: 'image/png',
      contentHash,
      byteLength,
    },
    visible: true,
    sampling: 'nearest',
    colorSpace: 'srgb',
    renderMode: prepared.renderMode,
    renderSides: surface.material === 'double' ? 'double' : 'auto',
    ...(surfaceRoles.length > 0 ? { surfaceRoles } : {}),
    ...(prepared.defaultSurfaceRole !== undefined
      ? { defaultSurfaceRole: prepared.defaultSurfaceRole }
      : {}),
    ...(composed.pbr ? { pbr: composed.pbr } : {}),
    raster,
  };
};

const withTextureDiagnostics = <T>(report: TextureReporter, run: () => T | null): T | null => {
  try {
    return run();
  } catch (error) {
    if (report.sinkFailed) throw error;
    if (!report.bad)
      report.report(
        report.owner,
        'asset.texture.invalid',
        'Texture payload is malformed or exceeds the bounded materialization budget.',
      );
    return null;
  }
};

const prepareSurface = (
  binding: InstantiatedSurfaceBinding,
  surface: TypedSurface,
  contract: TypedSurfaceContract,
  path: string,
  usages: readonly CollectedUsage[],
  paintUses: Map<string, number>,
  issue: AssetIssue,
): PreparedSurface | null => {
  const report = createTextureReporter(
    path,
    surface.span ?? contract.span,
    withStyleSources(surface.textureSource, issue),
  );
  return withTextureDiagnostics(report, () => {
    if (surface.material !== contract.material)
      return report.fail(
        surface.span,
        'asset.texture.material-mismatch',
        'Texture surface material must match its surface contract.',
      );
    let validUsages = true;
    const known = new Set(Object.keys(contract.charts));
    for (const usage of usages)
      if (!known.has(usage.chart)) {
        report.issue(
          usage.path,
          usage.span,
          'asset.texture.unknown-chart',
          'Texture geometry usage names a chart outside the surface contract.',
        );
        validUsages = false;
      }
    if (!validUsages) return null;
    const payload = surfacePayload(surface, report);
    if (payload === null) return null;
    const context = createTextureExpressionContext(surface.span, report);
    const prepared = prepareTexture(
      payload,
      context,
      contract,
      usages,
      report,
      surface.materialProperties,
    );
    if (prepared === null) return null;
    for (const { paintKey } of prepared.charts)
      paintUses.set(paintKey, (paintUses.get(paintKey) ?? 0) + 1);
    return { bindingSpan: binding.span, surface, path, payload, context, report, prepared };
  });
};

const materializeSurface = (
  entry: PreparedSurface,
  target: readonly [number, number] | null,
  scene: TextureSceneContext,
  paintUses: ReadonlyMap<string, number>,
): AssetTexturePlan | null =>
  withTextureDiagnostics(entry.report, () => {
    const { surface, payload, context, report } = entry;
    let prepared: PreparedTexture | null = entry.prepared;
    if (target !== null && (target[0] !== prepared.width || target[1] !== prepared.height)) {
      const packed =
        prepared.charts.length === 0
          ? { atlas: target, charts: prepared.charts }
          : packChartRects(prepared.charts, target, payload.span, report);
      prepared =
        packed === null
          ? null
          : {
              ...prepared,
              width: packed.atlas[0],
              height: packed.atlas[1],
              charts: packed.charts,
            };
    }
    if (prepared === null) return null;
    const sym = surface.symbol;
    const textureId = `${sym.name.length > 0 ? sym.name : 'surface'}_${sha256Digest(sym.key).slice(7, 19)}`;
    const composed = composeTextureCharts(
      prepared,
      context,
      textureId,
      report,
      sym.key,
      scene,
      paintUses,
    );
    if (composed === null || prepared.width <= 0 || prepared.height <= 0 || report.bad) return null;
    const texture = buildTextureAsset(surface, textureId, prepared, composed);
    const surfaceSymbol = {
      modulePath: sym.modulePath,
      name: sym.name,
      kind: sym.kind,
      key: sym.key,
    };
    return {
      surfaceSymbol,
      texture,
      charts: composed.charts,
      telemetry: {
        textureId: texture.id,
        tone: prepared.tone,
        defaultGrain: prepared.grain.algorithm,
        charts: composed.chartTelemetry,
      },
    };
  });

const sharedTargetAtlas = (
  entries: readonly PreparedSurface[],
): readonly [number, number] | null => {
  if (entries.length < 2) return null;
  const declared = entries[0]!.prepared.declaredAtlas;
  let [width, height] = [0, 0];
  for (const { prepared } of entries) {
    const sameDeclared =
      (!prepared.declaredAtlas && !declared) ||
      (prepared.declaredAtlas !== null &&
        declared !== null &&
        prepared.declaredAtlas[0] === declared[0] &&
        prepared.declaredAtlas[1] === declared[1]);
    if (!prepared.autoPacked || !sameDeclared) return null;
    width = Math.max(width, prepared.width);
    height = Math.max(height, prepared.height);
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

const materializePreparedSurfaces = (
  entries: readonly PreparedSurface[],
  scene: TextureSceneContext,
  paintUses: ReadonlyMap<string, number>,
  diagnostics: AssetDiagnostic[],
  issue: PlanIssue,
) => {
  const target = sharedTargetAtlas(entries);
  const plans: AssetTexturePlan[] = [];
  let resolution: readonly [number, number] | null = null;
  for (const entry of entries) {
    const before = diagnostics.length;
    const plan = materializeSurface(entry, target, scene, paintUses);
    if (plan === null) {
      if (diagnostics.length === before)
        issue(
          { path: entry.path, span: entry.bindingSpan },
          'asset.texture.materialization',
          'Selected surface texture could not be materialized.',
        );
      continue;
    }
    if (resolution === null) resolution = [plan.texture.width, plan.texture.height];
    else if (resolution[0] !== plan.texture.width || resolution[1] !== plan.texture.height) {
      issue(
        { path: entry.path, span: entry.bindingSpan },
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
):
  | Readonly<{
      readonly ok: true;
      readonly plans: readonly AssetTexturePlan[];
      readonly resolution: readonly [number, number];
    }>
  | Readonly<{ readonly ok: false; readonly diagnostics: readonly AssetDiagnostic[] }> => {
  const diagnostics: AssetDiagnostic[] = [];
  const issue = createPlanIssue(diagnostics);
  const usages: CollectedUsage[] = [];
  for (const instance of [...ir.instances].sort((a, b) => compareText(a.id, b.id))) {
    if (!walkGeometryUsages(instance.geometry, usages, diagnostics, issue)) break;
  }
  if (diagnostics.length > 0)
    return deepFreeze({ ok: false, diagnostics: [...diagnostics].sort(compareDiagnostics) });
  const bySurface = groupBy(usages, (u) => u.surfaceKey);
  const selectedIds = new Set<string>();
  const selected: {
    binding: InstantiatedSurfaceBinding;
    surface: TypedSurface;
    contract: TypedSurfaceContract;
    path: string;
  }[] = [];
  for (const binding of [...ir.surfaces].sort((a, b) =>
    compareText(a.surface.key, b.surface.key),
  )) {
    const { key } = binding.surface;
    if (selectedIds.has(key)) continue;
    selectedIds.add(key);
    const surface = hir.surfaces[key];
    const contract = surface ? hir.surfaceContracts[surface.contract.key] : undefined;
    if (!surface || !contract) continue;
    selected.push({
      binding,
      surface,
      contract,
      path:
        hir.modules[surface.symbol.modulePath]?.path ??
        bySurface.get(key)?.[0]?.path ??
        hir.rootPath,
    });
  }
  for (const usage of usages)
    if (!selectedIds.has(usage.surfaceKey))
      issue(
        usage,
        'asset.texture.unselected-surface',
        `Geometry selects surface "${usage.surfaceKey}" without an asset surface binding.`,
      );
  selected.sort((a, b) => compareText(a.surface.symbol.key, b.surface.symbol.key));
  if (selected.length === 0 && diagnostics.length === 0)
    issue(
      assetFallbackLocation(hir, ir),
      'asset.texture.missing',
      'The selected asset must materialize at least one surface texture.',
    );
  const scene = buildTextureSceneContext(ir);
  const paintUses = new Map<string, number>();
  const preparedEntries: PreparedSurface[] = [];
  const issueSink: AssetIssue = (path, span, code, message, hint, details) =>
    issue({ path, span }, code, message, hint, details);
  for (const { binding, surface, contract, path } of selected) {
    if (diagnostics.length >= MAX_DIAGNOSTICS) break;
    const surfaceUsages = [...(bySurface.get(surface.symbol.key) ?? [])].sort(compareUsage);
    const before = diagnostics.length;
    const entry = prepareSurface(
      binding,
      surface,
      contract,
      path,
      surfaceUsages,
      paintUses,
      issueSink,
    );
    if (entry !== null) preparedEntries.push(entry);
    else if (diagnostics.length === before)
      issue(
        { path, span: binding.span },
        'asset.texture.materialization',
        'Selected surface texture could not be materialized.',
      );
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
