import type {
  AssetSurfaceContractDecl,
  AssetSurfaceDecl,
} from '../../../../project/program/asset/contract';
import type {
  ChartBody,
  ProgramChartStatement,
  ProgramExpr,
  ProgramProperty,
  ProgramTextureChart,
  SourceChart,
} from '../../../../project/program/syntax/contract';
import type { SourceSpan } from '../../../../project/source/contract';
import {
  withStyleSources,
  type AssetTexelValue,
  type AssetUnloweredTextureSource,
  type TypedSurface,
  type TypedSurfaceContract,
} from '../ir';
import { exprChildren } from '../value';
import {
  collectRecord,
  exactInt,
  type AssemblyContext,
  type AssemblyEntry,
  type BuildState,
  type LowerScope,
} from './scope';

type ChartStatements = ChartBody['statements'];
type StyleAlgorithm = ChartBody['removals'][number];
interface StyleBody {
  readonly statements: ChartStatements;
  readonly patterns: ReadonlySet<StyleAlgorithm>;
  readonly weight: number;
  readonly depth: number;
}
interface ChartResolver {
  readonly resolve: (state: BuildState, chart: SourceChart) => ProgramTextureChart;
  readonly stylePath: AssetUnloweredTextureSource['stylePath'];
}

const stmtWeight = (s: ProgramChartStatement): number =>
  s.kind === 'face'
    ? s.statements.reduce((sum, c) => sum + stmtWeight(c), 1)
    : s.kind === 'pattern' || s.kind === 'stamp'
      ? 1 + s.properties.length
      : s.kind === 'mask' && s.source.kind === 'inline'
        ? 1 + s.source.shapes.length
        : 1;

const stmtKey = (s: ProgramChartStatement) =>
  s.kind === 'property'
    ? s.name
    : s.kind === 'pattern'
      ? s.algorithm
      : s.kind === 'face'
        ? s.direction
        : s.kind === 'mask'
          ? 'mask'
          : s;

const mergeStyleBody = (
  base: StyleBody,
  body: ChartBody,
  charge: (count: number) => void,
): ChartStatements => {
  if (!base.statements.length) return body.statements;
  const removals = body.removals.length ? new Set(body.removals) : null;
  if (!body.statements.length && !(removals && [...removals].some((a) => base.patterns.has(a))))
    return base.statements;
  charge(base.weight + body.statements.length);
  const overrides = new Map(body.statements.map((s) => [stmtKey(s), s]));
  const result: ProgramChartStatement[] = [];
  const replaced = new Set<ReturnType<typeof stmtKey>>();
  for (const inh of base.statements) {
    if (inh.kind === 'pattern' && removals?.has(inh.algorithm)) continue;
    const id = stmtKey(inh);
    const next = overrides.get(id);
    if (next?.kind === 'mask') continue;
    if (!next) result.push(inh);
    else if (!replaced.has(id)) {
      result.push(next);
      replaced.add(id);
    }
  }
  for (const own of body.statements) if (!replaced.has(stmtKey(own))) result.push(own);
  return result;
};

const indexStyleSources = (
  sources: WeakMap<SourceSpan, string>,
  path: string,
  stmts: readonly ProgramChartStatement[],
): void => {
  const markExpr = (expr: ProgramExpr): void => {
    sources.set(expr.span, path);
    for (const child of exprChildren(expr)) markExpr(child);
  };
  for (const item of stmts) {
    sources.set(item.span, path);
    if (item.kind === 'property') markExpr(item.value);
    else if (item.kind === 'face') indexStyleSources(sources, path, item.statements);
    else if (item.kind === 'pattern' || item.kind === 'stamp') {
      for (const p of item.properties) {
        sources.set(p.span, path);
        markExpr(p.value);
      }
    }
  }
};

const bindBodyMasks = (context: AssemblyContext, state: BuildState, body: ChartBody): ChartBody => {
  let statements: ProgramChartStatement[] | undefined;
  let maskCount = 0;
  body.statements.forEach((stmt, index) => {
    if (stmt.kind !== 'mask') return;
    if (++maskCount === 2)
      context.issue(
        state.path,
        stmt.span,
        'asset.chart-coverage-mismatch',
        'A chart or style may declare a mask only once.',
      );
    if (stmt.source.kind === 'inline') return;
    const decl = context.resolve(state, stmt.source, 'mask')?.declaration;
    if (decl?.kind !== 'mask') return;
    statements ??= body.statements.slice();
    statements[index] = { ...stmt, source: { kind: 'inline' as const, shapes: decl.shapes } };
  });
  return statements ? { ...body, statements } : body;
};

const buildStyleBody = (statements: ChartStatements, depth: number): StyleBody => {
  let weight = 0;
  const patterns = new Set<StyleAlgorithm>();
  for (const s of statements) {
    weight += stmtWeight(s);
    if (s.kind === 'pattern') patterns.add(s.algorithm);
  }
  return { statements, patterns, weight, depth };
};

export const resolveStyles = (
  context: AssemblyContext,
  states: ReadonlyMap<string, BuildState>,
  styles: readonly { entry: AssemblyEntry }[],
): ChartResolver => {
  const sources = new WeakMap<SourceSpan, string>();
  const cache = new Map<AssemblyEntry, StyleBody>();
  const active = new Set<AssemblyEntry>();
  const visit = (entry: AssemblyEntry): StyleBody | null => {
    const style = entry.declaration;
    if (style.kind !== 'style') return null;
    if (active.has(entry)) {
      context.issue(
        entry.path,
        style.span,
        'asset.style-cycle',
        'Style inheritance contains a cycle.',
      );
      return null;
    }
    const cached = cache.get(entry);
    if (cached) return cached;
    if (active.size >= 3) {
      context.issue(
        entry.path,
        style.span,
        'asset.style-depth',
        'Style inheritance allows at most three levels.',
      );
      return null;
    }
    active.add(entry);
    const state = states.get(entry.symbol.modulePath)!;
    const target = style.parent && context.resolve(state, style.parent, 'style');
    const parent = target ? visit(target) : null;
    active.delete(entry);
    const depth = (parent?.depth ?? 0) + 1;
    if (depth > 3)
      context.issue(
        entry.path,
        style.span,
        'asset.style-depth',
        'Style inheritance allows at most three levels.',
      );
    const body = bindBodyMasks(context, state, style);
    indexStyleSources(sources, entry.path, body.statements);
    const statements = parent
      ? mergeStyleBody(parent, body, (c) => context.chargeTree(entry.path, style.span, c))
      : body.statements;
    const resolved =
      parent?.statements === statements ? { ...parent, depth } : buildStyleBody(statements, depth);
    cache.set(entry, resolved);
    return resolved;
  };
  for (const { entry } of styles) visit(entry);
  return {
    stylePath: sources.get.bind(sources),
    resolve: (state, chart) => {
      const body = bindBodyMasks(context, state, chart);
      const entry = chart.parent && context.resolve(state, chart.parent, 'style');
      const base = entry ? cache.get(entry) : undefined;
      const charge = (count: number) => context.chargeTree(state.path, chart.span, count);
      const statements = base ? mergeStyleBody(base, body, charge) : body.statements;
      if (base && statements === base.statements) charge(base.weight);
      if (base && chart.layout === 'flat' && statements.some((s) => s.kind === 'face'))
        context.issue(
          state.path,
          chart.span,
          'asset.invalid-scope',
          'Flat charts cannot inherit face scopes.',
        );
      return { kind: 'chart', id: chart.id, span: chart.span, layout: chart.layout, statements };
    },
  };
};

export const buildSurfaceContract = (
  s: LowerScope,
  entry: AssemblyEntry,
  decl: AssetSurfaceContractDecl,
): TypedSurfaceContract | null => {
  if (decl.material === null)
    s.issue(decl.span, 'asset.missing-material', 'Surface contracts require an explicit material.');
  const readDim = (expr: ProgramExpr): AssetTexelValue | null => {
    const value = s.eval(expr, 'texel');
    const n = exactInt(value, 'texel');
    return n !== null && n > 0n
      ? (value as AssetTexelValue)
      : s.fail(
          expr.span,
          'asset.invalid-size',
          'Atlas and chart dimensions require positive integral texel values.',
        );
  };
  const charts = collectRecord(
    s,
    decl.charts,
    'asset.duplicate-chart',
    (id) => `Surface chart "${id}" is declared more than once.`,
    (chart) => {
      let width: AssetTexelValue | null = null;
      let height: AssetTexelValue | null = null;
      if (chart.size !== null) {
        if (chart.size.kind !== 'vector' || chart.size.values.length !== 2)
          return s.fail(
            chart.span,
            'asset.invalid-size',
            'Chart size requires (width, height) in pixels.',
          );
        [width, height] = [readDim(chart.size.values[0]!), readDim(chart.size.values[1]!)];
        if (!width || !height) return null;
      }
      return {
        id: chart.id,
        layout: chart.layout,
        width,
        height,
        coverage: chart.coverage,
        span: chart.span,
      };
    },
  );
  return decl.material === null
    ? null
    : { symbol: entry.symbol, charts, material: decl.material, span: decl.span };
};

const readStaticTexelInt = (expr: ProgramExpr): bigint | null => {
  if (expr.kind === 'unary') {
    const val = readStaticTexelInt(expr.operand);
    return val === null ? null : expr.operator === '-' ? -val : val;
  }
  if (expr.kind !== 'number' || expr.unit !== 'texel' || expr.denominator === 0n) return null;
  const [n, d] =
    expr.denominator < 0n
      ? [-expr.numerator, -expr.denominator]
      : [expr.numerator, expr.denominator];
  return n % d === 0n ? n / d : null;
};

const readChartOrigin = (
  stmt: ProgramTextureChart,
  issue: (span: SourceSpan, code: string, message: string) => void,
) => {
  const atProp = stmt.statements.find(
    (e): e is ProgramProperty => e.kind === 'property' && e.name === 'at',
  );
  const originSpan = atProp?.span ?? stmt.span;
  if (!atProp) return { origin: null as readonly [bigint, bigint] | null, originSpan };
  let origin: readonly [bigint, bigint] | null = null;
  if (atProp.value.kind === 'vector' && atProp.value.values.length === 2) {
    const [x, y] = [
      readStaticTexelInt(atProp.value.values[0]!),
      readStaticTexelInt(atProp.value.values[1]!),
    ];
    if (x !== null && y !== null) origin = [x, y];
  }
  if (!origin)
    issue(
      originSpan,
      'asset.invalid-chart-origin',
      'Surface chart origins require exactly two integral texel coordinates.',
    );
  return { origin, originSpan };
};

const validateConcreteSurfaceCharts = (
  source: AssetUnloweredTextureSource | null,
  def: TypedSurfaceContract,
  ownerSpan: SourceSpan,
  issue: (span: SourceSpan, code: string, message: string) => void,
): void => {
  const texture = source?.payload ?? null;
  if (!texture)
    issue(
      ownerSpan,
      'asset.missing-surface-texture',
      'A concrete surface must directly own an explicit texture payload.',
    );
  const charts = new Map<
    string,
    {
      layout: ProgramTextureChart['layout'];
      maskSpan: SourceSpan | null;
      origin: readonly [bigint, bigint] | null;
      originSpan: SourceSpan;
      span: SourceSpan;
    }
  >();
  for (const stmt of texture?.statements ?? []) {
    if (stmt.kind !== 'chart') continue;
    if (charts.has(stmt.id))
      issue(
        stmt.span,
        'asset.duplicate-chart',
        `Surface texture chart "${stmt.id}" is declared more than once.`,
      );
    charts.set(stmt.id, {
      layout: stmt.layout,
      maskSpan: stmt.statements.find((c) => c.kind === 'mask')?.span ?? null,
      ...readChartOrigin(stmt, issue),
      span: stmt.span,
    });
  }
  for (const chart of Object.values(def.charts)) {
    const c = charts.get(chart.id);
    if (!c) {
      issue(
        source?.span ?? ownerSpan,
        'asset.missing-chart',
        `Surface texture is missing ABI chart "${chart.id}".`,
      );
      continue;
    }
    if (c.layout !== chart.layout)
      issue(
        c.span,
        'asset.chart-layout-mismatch',
        `Surface chart "${chart.id}" has the wrong layout.`,
      );
    if (c.origin && (c.origin[0] < 0n || c.origin[1] < 0n))
      issue(
        c.originSpan,
        'asset.chart-out-of-bounds',
        `Surface chart "${chart.id}" lies outside its texture atlas.`,
      );
    if (chart.coverage === 'binary' && !c.maskSpan)
      issue(
        c.span,
        'asset.missing-coverage',
        `Binary chart "${chart.id}" requires an explicit mask.`,
      );
    if (c.maskSpan && c.layout !== 'flat')
      issue(c.maskSpan, 'asset.chart-coverage-mismatch', 'Only flat charts can use masks.');
    if (chart.coverage === 'opaque' && c.maskSpan)
      issue(
        c.maskSpan,
        'asset.chart-coverage-mismatch',
        `Opaque chart "${chart.id}" cannot declare transparent coverage.`,
      );
  }
  for (const [id, c] of charts)
    if (!def.charts[id])
      issue(
        c.span,
        'asset.unknown-chart',
        `Surface texture declares chart "${id}" outside its ABI.`,
      );
  if (texture && texture.statements.length === 0)
    issue(texture.span, 'asset.missing-chart', 'Surface texture must contain its ABI charts.');
};

export const buildSurface = (
  s: LowerScope,
  entry: AssemblyEntry,
  resolveChart: ChartResolver,
): TypedSurface | null => {
  const decl = entry.declaration as AssetSurfaceDecl;
  const contractEntry =
    decl.contract === null ? entry : s.resolve(decl.contract, 'surface-contract');
  if (!contractEntry) return null;
  let textureSource: AssetUnloweredTextureSource | null = null;
  if (decl.texture !== null) {
    const statements = decl.texture.statements.map((item) => {
      if (item.kind === 'chart') return resolveChart.resolve(s.state, item);
      if (item.kind !== 'stamp-decl' || item.source.kind === 'inline') return item;
      const { target, args } = item.source;
      const tpl = s.resolve(target, 'stamp')?.declaration;
      if (tpl?.kind !== 'stamp') return item;
      if (args.length !== tpl.parameters.length) {
        s.issue(
          item.span,
          'asset.stamp-arity',
          `Expected ${tpl.parameters.length} stamp color arguments.`,
        );
        return item;
      }
      const roles = new Map(tpl.parameters.map((key, i) => [key, args[i]!]));
      const layers = tpl.body.layers.map((l) => ({
        ...l,
        fill: roles.get(l.fill.value) ?? { ...l.fill, span: target.span },
      }));
      return { ...item, source: { ...tpl.body, layers } };
    });
    textureSource = {
      kind: 'unlowered-texture-source',
      stylePath: resolveChart.stylePath,
      payload: { ...decl.texture, statements },
      span: decl.texture.span,
    };
  }
  const contract =
    decl.contract === null
      ? buildSurfaceContract(s, entry, {
          ...decl,
          kind: 'surface-contract',
          charts: (textureSource?.payload.statements ?? [])
            .filter((st) => st.kind === 'chart')
            .map((ch) => ({
              kind: 'chart-abi',
              id: ch.id,
              layout: ch.layout,
              size: null,
              coverage: ch.statements.some((st) => st.kind === 'mask') ? 'binary' : 'opaque',
              span: ch.span,
            })),
        })
      : s.tables.surfaceContracts[contractEntry.symbol.key];
  if (!contract) return null;
  if (decl.contract === null) s.tables.surfaceContracts[entry.symbol.key] = contract;
  if (decl.material === null || decl.material !== contract.material)
    s.issue(
      decl.span,
      'asset.material-mismatch',
      'A concrete surface must explicitly use its contract material.',
    );
  const styleIssue = withStyleSources(textureSource, s.context.issue);
  validateConcreteSurfaceCharts(textureSource, contract, decl.span, (span, code, msg) =>
    styleIssue(s.path, span, code, msg),
  );
  return {
    symbol: entry.symbol,
    contract: contract.symbol,
    textureSource,
    material: decl.material ?? contract.material,
    ...(decl.materialProperties !== undefined
      ? { materialProperties: decl.materialProperties }
      : {}),
    span: decl.span,
  };
};
