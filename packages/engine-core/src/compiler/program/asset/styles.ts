import type {
  ChartBody,
  ProgramChartStatement,
  ProgramExpr,
  ProgramProperty,
  ProgramTextureChart,
  SourceChart,
} from '../../../project/program/syntax/contract';
import type { SourceSpan } from '../../../project/source/contract';
import { freeze } from '../../../immutable';
import type { AssemblyContext, AssemblyEntry, AssemblyState } from './assembly';
import type { AssetUnloweredTextureSource } from './contract';
import type { AssetTextureIssue } from './texture/contract';

type Statements = ChartBody['statements'];
type Algorithm = ChartBody['removals'][number];

interface StyleBody {
  readonly statements: Statements;
  readonly patterns: ReadonlySet<Algorithm>;
  readonly weight: number;
}

const weightOf = (s: ProgramChartStatement): number => {
  if (s.kind === 'face') return s.statements.reduce((sum, c) => sum + weightOf(c), 1);
  if (s.kind === 'pattern' || s.kind === 'stamp') return 1 + s.properties.length;
  if (s.kind === 'mask') return s.source.kind === 'inline' ? 1 + s.source.shapes.length : 1;
  return 1;
};

const styleBody = (statements: Statements): StyleBody => {
  let weight = 0;
  const patterns = new Set<Algorithm>();
  for (const s of statements) {
    weight += weightOf(s);
    if (s.kind === 'pattern') patterns.add(s.algorithm);
  }
  return { statements, patterns, weight };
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

const applyStyleOverrides = (
  base: Statements,
  local: Statements,
  removals: ReadonlySet<Algorithm> | null,
): Statements => {
  const overrides = new Map(local.map((s) => [stmtKey(s), s]));
  const result: ProgramChartStatement[] = [];
  const replaced = new Set<ReturnType<typeof stmtKey>>();
  for (const inherited of base) {
    if (inherited.kind === 'pattern' && removals?.has(inherited.algorithm)) continue;
    const id = stmtKey(inherited);
    const next = overrides.get(id);
    if (next?.kind === 'mask') continue;
    if (!next) result.push(inherited);
    else if (!replaced.has(id)) {
      result.push(next);
      replaced.add(id);
    }
  }
  for (const own of local) if (!replaced.has(stmtKey(own))) result.push(own);
  return freeze(result);
};

const mergeStyle = (
  base: StyleBody,
  body: ChartBody,
  charge: (count: number) => void,
): Statements => {
  if (!base.statements.length) return body.statements;
  const removals = body.removals.length ? new Set(body.removals) : null;
  const removesAny = removals !== null && [...removals].some((a) => base.patterns.has(a));
  if (!body.statements.length && !removesAny) return base.statements;
  charge(base.weight + body.statements.length);
  return applyStyleOverrides(base.statements, body.statements, removals);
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
  const indexProp = (item: ProgramProperty) => {
    sources.set(item.span, path);
    indexExprSpans(sources, path, item.value);
  };
  for (const item of statements) {
    if (item.kind === 'property') indexProp(item);
    else {
      sources.set(item.span, path);
      if (item.kind === 'face') indexStyleSources(sources, path, item.statements);
      if (item.kind === 'pattern' || item.kind === 'stamp') item.properties.forEach(indexProp);
    }
  }
};

export const withStyleSources =
  (source: AssetUnloweredTextureSource | null, issue: AssetTextureIssue): AssetTextureIssue =>
  (path, span, ...details) =>
    issue(source?.stylePath(span) ?? path, span, ...details);

export interface ChartResolver {
  readonly resolve: (state: AssemblyState, chart: SourceChart) => ProgramTextureChart;
  readonly stylePath: AssetUnloweredTextureSource['stylePath'];
}

// Bind each named mask before inheritance can change its module scope.
const bindMasks = (context: AssemblyContext, state: AssemblyState, body: ChartBody): ChartBody => {
  let statements: ProgramChartStatement[] | undefined;
  let maskCount = 0;
  body.statements.forEach((stmt, index) => {
    if (stmt.kind !== 'mask') return;
    maskCount++;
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

const maxDepth = 3;

const ancestry = (context: AssemblyContext, states: ReadonlyMap<string, AssemblyState>) => {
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
    if (active.size >= maxDepth) {
      reportDepth(context, entry);
      return null;
    }
    active.add(entry);
    const state = states.get(entry.symbol.modulePath)!;
    const target = style.parent && context.resolve(state, style.parent, 'style');
    const parent = target ? visit(target) : null;
    active.delete(entry);
    const depth = (parent?.depth ?? 0) + 1;
    if (depth > maxDepth) reportDepth(context, entry);
    const node = { entry, depth, parent, body: bindMasks(context, state, style) };
    nodes.set(entry, node);
    return node;
  };
  return { nodes, visit };
};

const reportDepth = (context: AssemblyContext, entry: AssemblyEntry) =>
  context.issue(
    entry.path,
    entry.declaration.span,
    'asset.style-depth',
    'Style inheritance allows at most three levels.',
  );

const resolveBodies = (
  context: AssemblyContext,
  states: ReadonlyMap<string, AssemblyState>,
  styles: readonly { entry: AssemblyEntry }[],
) => {
  const { nodes, visit } = ancestry(context, states);
  for (const { entry } of styles) visit(entry);
  const sources = new WeakMap<SourceSpan, string>();
  const cache = new Map<AssemblyEntry, StyleBody>();
  // Parents precede their children, including forward references.
  for (const { entry, body, parent } of nodes.values()) {
    indexStyleSources(sources, entry.path, body.statements);
    const base = parent && cache.get(parent.entry)!;
    const statements = base
      ? mergeStyle(base, body, (count) =>
          context.chargeTree(entry.path, entry.declaration.span, count),
        )
      : body.statements;
    cache.set(entry, base?.statements === statements ? base : styleBody(statements));
  }
  return { cache, stylePath: sources.get.bind(sources) };
};

export const resolveStyles = (
  context: AssemblyContext,
  states: ReadonlyMap<string, AssemblyState>,
  styles: readonly { entry: AssemblyEntry }[],
): ChartResolver => {
  const { cache, stylePath } = resolveBodies(context, states, styles);
  const resolve: ChartResolver['resolve'] = (state, chart) => {
    const { id, span, layout, parent } = chart;
    const body = bindMasks(context, state, chart);
    const entry = parent && context.resolve(state, parent, 'style');
    const base = entry && cache.get(entry);
    if (!base) return freeze({ kind: 'chart', id, span, layout, statements: body.statements });
    // Even a shared array is traversed and lowered once per chart.
    const charge = (count: number) => context.chargeTree(state.path, span, count);
    const statements = mergeStyle(base, body, charge);
    if (statements === base.statements) charge(base.weight);
    if (layout === 'flat' && statements.some((s) => s.kind === 'face'))
      context.issue(
        state.path,
        span,
        'asset.invalid-scope',
        'Flat charts cannot inherit face scopes.',
      );
    return freeze({ kind: 'chart', id, span, layout, statements });
  };
  return { resolve, stylePath };
};
