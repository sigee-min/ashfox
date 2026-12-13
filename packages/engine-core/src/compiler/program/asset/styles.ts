import type {
  ChartBody,
  ProgramChartStatement,
  ProgramTextureChart,
  SourceChart,
} from '../../../project/program/syntax/contract';
import type { AssemblyContext, AssemblyEntry, AssemblyState } from './assembly';
import { freeze } from '../../../immutable';

type Statements = ChartBody['statements'];
interface ResolvedStyle {
  readonly depth: number;
  readonly statements: Statements;
}
export type ChartResolver = (state: AssemblyState, chart: SourceChart) => ProgramTextureChart;

const key = (s: ProgramChartStatement) => {
  switch (s.kind) {
    case 'property':
      return s.name;
    case 'pattern':
      return s.algorithm;
    case 'face':
      return s.direction;
    case 'mask':
      return 'mask';
    case 'stamp':
      return s;
  }
};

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

// Replace a pattern in its original paint slot. New operations follow inherited ones.
export const mergeStyle = (base: Statements, body: ChartBody): Statements => {
  const removals = body.removals.length ? new Set(body.removals) : null;
  const overrides = new Map(body.statements.map((s) => [key(s), s]));
  const result: ProgramChartStatement[] = [];
  const replaced = new Set<ReturnType<typeof key>>();
  for (const inherited of base) {
    if (inherited.kind === 'pattern' && removals?.has(inherited.algorithm)) continue;
    const id = key(inherited);
    const next = overrides.get(id);
    // Keep local masks in their declared order after inherited operations.
    if (next?.kind === 'mask') continue;
    if (!next) result.push(inherited);
    else if (!replaced.has(id)) {
      result.push(next);
      replaced.add(id);
    }
  }
  for (const own of body.statements) if (!replaced.has(key(own))) result.push(own);
  return freeze(result);
};

const styleResolver = (context: AssemblyContext, states: ReadonlyMap<string, AssemblyState>) => {
  const cache = new Map<AssemblyEntry, ResolvedStyle>();
  const active = new Set<AssemblyEntry>();
  const empty = { depth: 0, statements: [] };
  const resolve = (entry: AssemblyEntry): ResolvedStyle => {
    const style = entry.declaration;
    if (style.kind !== 'style') return empty;
    if (active.has(entry)) {
      context.issue(
        entry.path,
        style.span,
        'asset.style-cycle',
        'Style inheritance contains a cycle.',
      );
      return empty;
    }
    if (active.size >= 3) {
      context.issue(
        entry.path,
        style.span,
        'asset.style-depth',
        'Style inheritance allows at most three levels.',
      );
      return empty;
    }
    const cached = cache.get(entry);
    if (cached) return cached;
    active.add(entry);
    const state = states.get(entry.symbol.modulePath)!;
    const parent = style.parent && context.resolve(state, style.parent, 'style');
    const base = parent ? resolve(parent) : empty;
    active.delete(entry);
    if (base.depth >= 3)
      context.issue(
        entry.path,
        style.span,
        'asset.style-depth',
        'Style inheritance allows at most three levels.',
      );
    const result = {
      depth: base.depth + 1,
      statements: mergeStyle(base.statements, bindMasks(context, state, style)),
    };
    cache.set(entry, result);
    return result;
  };
  return resolve;
};
export const resolveStyles = (
  context: AssemblyContext,
  states: ReadonlyMap<string, AssemblyState>,
  styles: readonly { entry: AssemblyEntry }[],
): ChartResolver => {
  const resolve = styleResolver(context, states);
  for (const { entry } of styles) resolve(entry);
  return (state, chart) => {
    const { id, span, layout, parent } = chart;
    const body = bindMasks(context, state, chart);
    const plain = { kind: 'chart' as const, id, span, layout, statements: body.statements };
    if (!parent) return freeze(plain);
    const entry = context.resolve(state, parent, 'style');
    if (!entry) return freeze(plain);
    const statements = mergeStyle(resolve(entry).statements, body);
    if (chart.layout === 'flat' && statements.some((s) => s.kind === 'face'))
      context.issue(
        state.path,
        chart.span,
        'asset.invalid-scope',
        'Flat charts cannot inherit face scopes.',
      );
    return freeze({ ...plain, statements });
  };
};
