import { freeze } from '../../../immutable';
import type {
  AssetSurfaceContractDecl,
  AssetSurfaceDecl,
} from '../../../project/program/asset/contract';
import type {
  ChartBody,
  ProgramChartStatement,
  ProgramExpr,
  ProgramProperty,
  ProgramTextureChart,
  ProgramTextureDecl,
  ProgramTextureStampDecl,
  SourceChart,
} from '../../../project/program/syntax/contract';
import type { SourceSpan } from '../../../project/source/contract';
import {
  compileAndEvaluateHirExpression,
  nullRecord,
  withStyleSources,
  type AssemblyContext,
  type AssemblyEntry,
  type AssemblyState,
  type AssetTexelValue,
  type AssetUnloweredTextureSource,
  type HirIssue,
  type TypedChartAbi,
  type TypedSurface,
  type TypedSurfaceContract,
} from './ir';

// ── Styles, surface contracts & concrete surfaces ────────────────────────────────────────────

type ChartStatements = ChartBody['statements'];
type StyleAlgorithm = ChartBody['removals'][number];

interface StyleBody {
  readonly statements: ChartStatements;
  readonly patterns: ReadonlySet<StyleAlgorithm>;
  readonly weight: number;
}

interface ChartResolver {
  readonly resolve: (state: AssemblyState, chart: SourceChart) => ProgramTextureChart;
  readonly stylePath: AssetUnloweredTextureSource['stylePath'];
}

const stmtWeight = (s: ProgramChartStatement): number => {
  if (s.kind === 'face') return s.statements.reduce((sum, c) => sum + stmtWeight(c), 1);
  if (s.kind === 'pattern' || s.kind === 'stamp') return 1 + s.properties.length;
  if (s.kind === 'mask') return s.source.kind === 'inline' ? 1 + s.source.shapes.length : 1;
  return 1;
};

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

const applyInheritedStyleStmt = (
  inherited: ProgramChartStatement,
  removals: ReadonlySet<StyleAlgorithm> | null,
  overrides: ReadonlyMap<ReturnType<typeof stmtKey>, ProgramChartStatement>,
  replaced: Set<ReturnType<typeof stmtKey>>,
  result: ProgramChartStatement[],
): void => {
  if (inherited.kind === 'pattern' && removals?.has(inherited.algorithm)) return;
  const id = stmtKey(inherited);
  const next = overrides.get(id);
  if (next?.kind === 'mask') return;
  if (!next) result.push(inherited);
  else if (!replaced.has(id)) {
    result.push(next);
    replaced.add(id);
  }
};

const mergeStyleBody = (
  base: StyleBody,
  body: ChartBody,
  charge: (count: number) => void,
): ChartStatements => {
  if (!base.statements.length) return body.statements;
  const removals = body.removals.length ? new Set(body.removals) : null;
  const removesAny = removals !== null && [...removals].some((a) => base.patterns.has(a));
  if (!body.statements.length && !removesAny) return base.statements;
  charge(base.weight + body.statements.length);
  const overrides = new Map(body.statements.map((s) => [stmtKey(s), s]));
  const result: ProgramChartStatement[] = [];
  const replaced = new Set<ReturnType<typeof stmtKey>>();
  for (const inherited of base.statements)
    applyInheritedStyleStmt(inherited, removals, overrides, replaced, result);
  for (const own of body.statements) if (!replaced.has(stmtKey(own))) result.push(own);
  return freeze(result);
};

const indexExprSpans = (
  sources: WeakMap<SourceSpan, string>,
  path: string,
  expr: ProgramExpr,
): void => {
  sources.set(expr.span, path);
  if (expr.kind === 'binary') {
    indexExprSpans(sources, path, expr.left);
    indexExprSpans(sources, path, expr.right);
  } else if (expr.kind === 'unary') indexExprSpans(sources, path, expr.operand);
  else if (expr.kind === 'member') indexExprSpans(sources, path, expr.object);
  else if (expr.kind === 'vector') expr.values.forEach((v) => indexExprSpans(sources, path, v));
  else if (expr.kind === 'call') expr.args.forEach((a) => indexExprSpans(sources, path, a));
};

const indexStyleSources = (
  sources: WeakMap<SourceSpan, string>,
  path: string,
  statements: readonly ProgramChartStatement[],
): void => {
  for (const item of statements) {
    sources.set(item.span, path);
    if (item.kind === 'property') indexExprSpans(sources, path, item.value);
    else if (item.kind === 'face') indexStyleSources(sources, path, item.statements);
    else if (item.kind === 'pattern' || item.kind === 'stamp') {
      for (const p of item.properties) {
        sources.set(p.span, path);
        indexExprSpans(sources, path, p.value);
      }
    }
  }
};

const bindBodyMasks = (
  context: AssemblyContext,
  state: AssemblyState,
  body: ChartBody,
): ChartBody => {
  let statements: ProgramChartStatement[] | undefined;
  let maskCount = 0;
  body.statements.forEach((stmt, index) => {
    if (stmt.kind !== 'mask') return;
    maskCount += 1;
    if (maskCount === 2)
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
    statements[index] = freeze({
      ...stmt,
      source: freeze({ kind: 'inline' as const, shapes: decl.shapes }),
    });
  });
  return statements ? { ...body, statements: freeze(statements) } : body;
};

interface StyleNode {
  readonly depth: number;
  readonly parent: StyleNode | null;
  readonly body: ChartBody;
  readonly entry: AssemblyEntry;
}

const buildStyleBody = (statements: ChartStatements): StyleBody => {
  let weight = 0;
  const patterns = new Set<StyleAlgorithm>();
  for (const s of statements) {
    weight += stmtWeight(s);
    if (s.kind === 'pattern') patterns.add(s.algorithm);
  }
  return { statements, patterns, weight };
};

const collectStyleNodes = (
  context: AssemblyContext,
  states: ReadonlyMap<string, AssemblyState>,
  styles: readonly { entry: AssemblyEntry }[],
): Map<AssemblyEntry, StyleNode> => {
  const nodes = new Map<AssemblyEntry, StyleNode>();
  const active = new Set<AssemblyEntry>();
  const visit = (entry: AssemblyEntry): StyleNode | null => {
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
    const cached = nodes.get(entry);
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
    const node = {
      entry,
      depth,
      parent,
      body: bindBodyMasks(context, state, style),
    };
    nodes.set(entry, node);
    return node;
  };
  for (const { entry } of styles) visit(entry);
  return nodes;
};

const resolveSingleChart = (
  context: AssemblyContext,
  cache: ReadonlyMap<AssemblyEntry, StyleBody>,
  state: AssemblyState,
  chart: SourceChart,
): ProgramTextureChart => {
  const body = bindBodyMasks(context, state, chart);
  const entry = chart.parent && context.resolve(state, chart.parent, 'style');
  const base = entry ? cache.get(entry) : undefined;
  if (!base)
    return freeze({
      kind: 'chart',
      id: chart.id,
      span: chart.span,
      layout: chart.layout,
      statements: body.statements,
    });
  const charge = (count: number) => context.chargeTree(state.path, chart.span, count);
  const statements = mergeStyleBody(base, body, charge);
  if (statements === base.statements) charge(base.weight);
  if (chart.layout === 'flat' && statements.some((s) => s.kind === 'face')) {
    context.issue(
      state.path,
      chart.span,
      'asset.invalid-scope',
      'Flat charts cannot inherit face scopes.',
    );
  }
  return freeze({
    kind: 'chart',
    id: chart.id,
    span: chart.span,
    layout: chart.layout,
    statements,
  });
};

export const resolveStyles = (
  context: AssemblyContext,
  states: ReadonlyMap<string, AssemblyState>,
  styles: readonly { entry: AssemblyEntry }[],
): ChartResolver => {
  const nodes = collectStyleNodes(context, states, styles);
  const sources = new WeakMap<SourceSpan, string>();
  const cache = new Map<AssemblyEntry, StyleBody>();
  for (const { entry, body, parent } of nodes.values()) {
    indexStyleSources(sources, entry.path, body.statements);
    const base = parent ? cache.get(parent.entry)! : null;
    const statements = base
      ? mergeStyleBody(base, body, (c) => context.chargeTree(entry.path, entry.declaration.span, c))
      : body.statements;
    cache.set(entry, base?.statements === statements ? base : buildStyleBody(statements));
  }
  return {
    stylePath: sources.get.bind(sources),
    resolve: (state, chart) => resolveSingleChart(context, cache, state, chart),
  };
};

const readPositiveTexel = (
  expr: ProgramExpr | null,
  path: string,
  owner: SourceSpan,
  issue: HirIssue,
): AssetTexelValue | null => {
  if (expr === null) {
    issue(path, owner, 'asset.missing-size', 'An explicit integral texel size is required.');
    return null;
  }
  const value = compileAndEvaluateHirExpression(expr, 'texel', new Map(), new Map(), path, issue);
  if (
    value?.kind !== 'number' ||
    value.type !== 'texel' ||
    value.value.denominator !== 1n ||
    value.value.numerator <= 0n
  ) {
    issue(
      path,
      expr.span,
      'asset.invalid-size',
      'Atlas and chart dimensions require positive integral texel values.',
    );
    return null;
  }
  return value as AssetTexelValue;
};

export const buildSurfaceContract = (
  context: AssemblyContext,
  state: AssemblyState,
  entry: AssemblyEntry,
  decl: AssetSurfaceContractDecl,
): TypedSurfaceContract | null => {
  if (decl.material === null)
    context.issue(
      state.path,
      decl.span,
      'asset.missing-material',
      'Surface contracts require an explicit material.',
    );
  const charts = nullRecord<TypedChartAbi>();
  for (const chart of decl.charts) {
    if (charts[chart.id] !== undefined)
      context.issue(
        state.path,
        chart.span,
        'asset.duplicate-chart',
        `Surface chart "${chart.id}" is declared more than once.`,
      );
    let width: AssetTexelValue | null = null;
    let height: AssetTexelValue | null = null;
    if (chart.size !== null) {
      if (chart.size.kind !== 'vector' || chart.size.values.length !== 2) {
        context.issue(
          state.path,
          chart.span,
          'asset.invalid-size',
          'Chart size requires (width, height) in pixels.',
        );
        continue;
      }
      width = readPositiveTexel(chart.size.values[0]!, state.path, chart.span, context.issue);
      height = readPositiveTexel(chart.size.values[1]!, state.path, chart.span, context.issue);
      if (width === null || height === null) continue;
    }
    charts[chart.id] = freeze({
      id: chart.id,
      layout: chart.layout,
      width,
      height,
      coverage: chart.coverage,
      span: chart.span,
    });
  }
  return decl.material === null
    ? null
    : freeze({
        symbol: entry.symbol,
        charts: freeze(charts),
        material: decl.material,
        span: decl.span,
      });
};

const readStaticTexelInt = (expr: ProgramExpr): bigint | null => {
  if (expr.kind === 'unary') {
    const val = readStaticTexelInt(expr.operand);
    return val === null ? null : expr.operator === '-' ? -val : val;
  }
  if (expr.kind !== 'number' || expr.unit !== 'texel' || expr.denominator === 0n) return null;
  const d = expr.denominator < 0n ? -expr.denominator : expr.denominator;
  const n = expr.denominator < 0n ? -expr.numerator : expr.numerator;
  return n % d === 0n ? n / d : null;
};

type SurfaceChartInfo = {
  layout: ProgramTextureChart['layout'];
  maskSpan: SourceSpan | null;
  origin: readonly [bigint, bigint] | null;
  originSpan: SourceSpan;
  span: SourceSpan;
};

const readChartOrigin = (
  stmt: ProgramTextureChart,
  path: string,
  issue: (path: string, span: SourceSpan, code: string, message: string) => void,
): { origin: readonly [bigint, bigint] | null; originSpan: SourceSpan } => {
  const atProp =
    stmt.statements.find((e): e is ProgramProperty => e.kind === 'property' && e.name === 'at') ??
    null;
  const originSpan = atProp?.span ?? stmt.span;
  if (atProp === null) return { origin: null, originSpan };
  let origin: readonly [bigint, bigint] | null = null;
  if (atProp.value.kind === 'vector' && atProp.value.values.length === 2) {
    const x = readStaticTexelInt(atProp.value.values[0]!);
    const y = readStaticTexelInt(atProp.value.values[1]!);
    if (x !== null && y !== null) origin = [x, y];
  }
  if (origin === null)
    issue(
      path,
      originSpan,
      'asset.invalid-chart-origin',
      'Surface chart origins require exactly two integral texel coordinates.',
    );
  return { origin, originSpan };
};

const collectConcreteCharts = (
  texture: ProgramTextureDecl | null,
  path: string,
  issue: (path: string, span: SourceSpan, code: string, message: string) => void,
): Map<string, SurfaceChartInfo> => {
  const charts = new Map<string, SurfaceChartInfo>();
  for (const stmt of texture?.statements ?? []) {
    if (stmt.kind !== 'chart') continue;
    if (charts.has(stmt.id))
      issue(
        path,
        stmt.span,
        'asset.duplicate-chart',
        'Surface texture chart "' + stmt.id + '" is declared more than once.',
      );
    const { origin, originSpan } = readChartOrigin(stmt, path, issue);
    charts.set(stmt.id, {
      layout: stmt.layout,
      maskSpan: stmt.statements.find((c) => c.kind === 'mask')?.span ?? null,
      origin,
      originSpan,
      span: stmt.span,
    });
  }
  return charts;
};

const validateConcreteChart = (
  chart: TypedChartAbi,
  concrete: SurfaceChartInfo | undefined,
  fallbackSpan: SourceSpan,
  path: string,
  issue: (path: string, span: SourceSpan, code: string, message: string) => void,
): void => {
  if (concrete === undefined) {
    issue(
      path,
      fallbackSpan,
      'asset.missing-chart',
      'Surface texture is missing ABI chart "' + chart.id + '".',
    );
    return;
  }
  if (concrete.layout !== chart.layout)
    issue(
      path,
      concrete.span,
      'asset.chart-layout-mismatch',
      'Surface chart "' + chart.id + '" has the wrong layout.',
    );
  if (concrete.origin !== null && (concrete.origin[0] < 0n || concrete.origin[1] < 0n)) {
    issue(
      path,
      concrete.originSpan,
      'asset.chart-out-of-bounds',
      'Surface chart "' + chart.id + '" lies outside its texture atlas.',
    );
  }
  if (chart.coverage === 'binary' && concrete.maskSpan === null)
    issue(
      path,
      concrete.span,
      'asset.missing-coverage',
      'Binary chart "' + chart.id + '" requires an explicit mask.',
    );
  if (concrete.maskSpan !== null && concrete.layout !== 'flat')
    issue(
      path,
      concrete.maskSpan,
      'asset.chart-coverage-mismatch',
      'Only flat charts can use masks.',
    );
  if (chart.coverage === 'opaque' && concrete.maskSpan !== null)
    issue(
      path,
      concrete.maskSpan,
      'asset.chart-coverage-mismatch',
      'Opaque chart "' + chart.id + '" cannot declare transparent coverage.',
    );
};

const validateConcreteSurfaceCharts = (
  source: AssetUnloweredTextureSource | null,
  definition: TypedSurfaceContract,
  path: string,
  ownerSpan: SourceSpan,
  issue: (path: string, span: SourceSpan, code: string, message: string) => void,
): void => {
  const texture: ProgramTextureDecl | null = source?.payload ?? null;
  if (texture === null) {
    issue(
      path,
      ownerSpan,
      'asset.missing-surface-texture',
      'A concrete surface must directly own an explicit texture payload.',
    );
  }
  const charts = collectConcreteCharts(texture, path, issue);
  for (const chart of Object.values(definition.charts)) {
    validateConcreteChart(chart, charts.get(chart.id), source?.span ?? ownerSpan, path, issue);
  }
  for (const [id, concrete] of charts) {
    if (definition.charts[id] === undefined)
      issue(
        path,
        concrete.span,
        'asset.unknown-chart',
        'Surface texture declares chart "' + id + '" outside its ABI.',
      );
  }
  if (texture !== null && texture.statements.length === 0)
    issue(
      path,
      texture.span,
      'asset.missing-chart',
      'Surface texture must contain its ABI charts.',
    );
};

const resolveStampDecl = (
  stamp: ProgramTextureStampDecl,
  context: AssemblyContext,
  state: AssemblyState,
): ProgramTextureStampDecl => {
  if (stamp.source.kind === 'inline') return stamp;
  const { target, args } = stamp.source;
  const template = context.resolve(state, target, 'stamp')?.declaration;
  if (template?.kind !== 'stamp') return stamp;
  if (args.length !== template.parameters.length) {
    context.issue(
      state.path,
      stamp.span,
      'asset.stamp-arity',
      'Expected ' + template.parameters.length + ' stamp color arguments.',
    );
    return stamp;
  }
  const roles = new Map(template.parameters.map((key, i) => [key, args[i]!]));
  const layers = template.body.layers.map((layer) =>
    freeze({
      ...layer,
      fill: roles.get(layer.fill.value) ?? freeze({ ...layer.fill, span: target.span }),
    }),
  );
  return freeze({
    ...stamp,
    source: freeze({ ...template.body, layers: freeze(layers) }),
  });
};

const buildUnloweredTextureSource = (
  context: AssemblyContext,
  state: AssemblyState,
  decl: AssetSurfaceDecl,
  resolveChart: ChartResolver,
): AssetUnloweredTextureSource | null => {
  if (decl.texture === null) return null;
  const statements = decl.texture.statements.map((item) =>
    item.kind === 'stamp-decl'
      ? resolveStampDecl(item, context, state)
      : item.kind === 'chart'
        ? resolveChart.resolve(state, item)
        : item,
  );
  return freeze({
    kind: 'unlowered-texture-source',
    stylePath: resolveChart.stylePath,
    payload: freeze({ ...decl.texture, statements: freeze(statements) }),
    span: decl.texture.span,
  });
};

const inferSurfaceContract = (
  context: AssemblyContext,
  state: AssemblyState,
  entry: AssemblyEntry,
  decl: AssetSurfaceDecl,
  textureSource: AssetUnloweredTextureSource | null,
): TypedSurfaceContract | null =>
  buildSurfaceContract(context, state, entry, {
    ...decl,
    kind: 'surface-contract',
    charts: (textureSource?.payload.statements ?? [])
      .filter((s) => s.kind === 'chart')
      .map((chart) => ({
        kind: 'chart-abi',
        id: chart.id,
        layout: chart.layout,
        size: null,
        coverage: chart.statements.some((s) => s.kind === 'mask') ? 'binary' : 'opaque',
        span: chart.span,
      })),
  });

export const buildSurface = (
  context: AssemblyContext,
  state: AssemblyState,
  entry: AssemblyEntry,
  contracts: Record<string, TypedSurfaceContract>,
  resolveChart: ChartResolver,
): TypedSurface | null => {
  const decl = entry.declaration as AssetSurfaceDecl;
  const contractEntry =
    decl.contract === null ? entry : context.resolve(state, decl.contract, 'surface-contract');
  if (!contractEntry) return null;
  const textureSource = buildUnloweredTextureSource(context, state, decl, resolveChart);
  const contract =
    decl.contract === null
      ? inferSurfaceContract(context, state, entry, decl, textureSource)
      : contracts[contractEntry.symbol.key];
  if (!contract) return null;
  if (decl.contract === null) contracts[entry.symbol.key] = contract;
  if (decl.material === null || decl.material !== contract.material) {
    context.issue(
      state.path,
      decl.span,
      'asset.material-mismatch',
      'A concrete surface must explicitly use its contract material.',
    );
  }
  validateConcreteSurfaceCharts(
    textureSource,
    contract,
    state.path,
    decl.span,
    withStyleSources(textureSource, context.issue),
  );
  return freeze({
    symbol: entry.symbol,
    contract: contract.symbol,
    textureSource,
    material: decl.material ?? contract.material,
    ...(decl.materialProperties !== undefined
      ? { materialProperties: decl.materialProperties }
      : {}),
    span: decl.span,
  });
};
