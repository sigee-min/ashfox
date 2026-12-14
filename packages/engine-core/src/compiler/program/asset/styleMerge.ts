import type { ChartBody, ProgramChartStatement } from '../../../project/program/syntax/contract';
import { freeze } from '../../../immutable';

type Statements = ChartBody['statements'];
type Algorithm = ChartBody['removals'][number];
export interface StyleBody {
  readonly statements: Statements;
  readonly patterns: ReadonlySet<Algorithm>;
  readonly weight: number;
}

const weightOf = (statement: ProgramChartStatement): number => {
  switch (statement.kind) {
    case 'face':
      return statement.statements.reduce((sum, child) => sum + weightOf(child), 1);
    case 'pattern':
    case 'stamp':
      return 1 + statement.properties.length;
    case 'mask':
      return statement.source.kind === 'inline' ? 1 + statement.source.shapes.length : 1;
    case 'property':
      return 1;
  }
};

export const styleBody = (statements: Statements): StyleBody => {
  let weight = 0;
  const patterns = new Set<Algorithm>();
  for (const statement of statements) {
    weight += weightOf(statement);
    if (statement.kind === 'pattern') patterns.add(statement.algorithm);
  }
  return { statements, patterns, weight };
};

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

const removesPattern = (base: StyleBody, removals: ReadonlySet<Algorithm> | null) => {
  if (removals) for (const algorithm of removals) if (base.patterns.has(algorithm)) return true;
  return false;
};

// Replace a pattern in its original paint slot. New operations follow inherited ones.
export const mergeStyle = (
  base: StyleBody,
  body: ChartBody,
  charge: (count: number) => void,
): Statements => {
  if (!base.statements.length) return body.statements;
  const removals = body.removals.length ? new Set(body.removals) : null;
  if (!body.statements.length && !removesPattern(base, removals)) return base.statements;
  // Reserve the upper bound before building override tables or copying references.
  charge(base.weight + body.statements.length);
  return applyOverrides(base.statements, body.statements, removals);
};

const applyOverrides = (
  base: Statements,
  local: Statements,
  removals: ReadonlySet<Algorithm> | null,
): Statements => {
  const overrides = new Map(local.map((s) => [key(s), s]));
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
  for (const own of local) if (!replaced.has(key(own))) result.push(own);
  return freeze(result);
};
