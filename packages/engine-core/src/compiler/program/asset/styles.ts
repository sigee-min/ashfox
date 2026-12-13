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

// Replace a pattern in its original paint slot. New operations follow inherited ones.
const merge = (base: Statements, body: ChartBody): Statements => {
  const overrides = new Map(body.statements.map((s) => [key(s), s]));
  const result: ProgramChartStatement[] = [];
  const replaced = new Set<ReturnType<typeof key>>();
  for (const inherited of base) {
    if (inherited.kind === 'pattern' && body.removals.includes(inherited.algorithm)) continue;
    const id = key(inherited);
    const next = overrides.get(id);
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
    const result = { depth: base.depth + 1, statements: merge(base.statements, style) };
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
    const plain = { kind: 'chart' as const, id, span, layout, statements: chart.statements };
    if (!parent) return freeze(plain);
    const entry = context.resolve(state, parent, 'style');
    if (!entry) return freeze(plain);
    const statements = merge(resolve(entry).statements, chart);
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
