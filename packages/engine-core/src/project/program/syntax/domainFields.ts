import { assetQuery, type TagQuery } from './tagQuery';
import {
  blockSchema,
  readDeclaration,
  readLiteral,
  type DeclSchema,
} from '@ashfox/internal-contracts';
import type { AshfoxExpr, AshfoxAssignStmt, AshfoxBlock, AshfoxStatement } from './blockAst';
import { assertSimpleAssign, type createDomainFail } from './blockLowering';
import type { SourceSpan } from '../../source/contract';

type Fail = ReturnType<typeof createDomainFail>;
// Param, palette and socket declarations have author-defined keys.
export const openExpressions = blockSchema('expressions', []);
const scope = { schemas: {}, imports: new Set<string>() };

export const enumField = <T extends string>(
  value: string,
  choices: readonly T[] | ReadonlySet<T>,
  file: string,
  span: SourceSpan,
  label: string,
  fail: Fail,
): T => {
  const values = [...choices];
  const result = readLiteral({ kind: 'enum', values }, { kind: 'path', value, span });
  if (!result.value) return fail(file, span, label, value, values);
  return result.value.value as T;
};

// Keep source expressions intact for unit, reference and placement resolution.
export const bindFields = (
  schema: DeclSchema,
  block: AshfoxBlock,
  file: string,
  fail: Fail,
  child?: (stmt: Exclude<AshfoxStatement, AshfoxAssignStmt>) => void,
  bind?: (stmt: AshfoxAssignStmt) => void,
) => {
  const entries: AshfoxAssignStmt[] = [];
  for (const stmt of block.statements) {
    if (stmt.kind === 'assign') {
      assertSimpleAssign(stmt, file, fail);
      entries.push(stmt);
    } else if (child) child(stmt);
    else return fail(file, stmt.span, 'property assignment', stmt.kind);
  }
  const { diagnostics } = readDeclaration(schema, { entries, span: block.span }, scope, {
    keyOf: (stmt) => {
      if (schema === openExpressions) bind?.(stmt);
      return stmt.path;
    },
    isExpression: () => schema === openExpressions,
    input: (stmt, key) => {
      // A spelling repair probes a different key. Only bind authored assignments.
      if (key === stmt.path) bind?.(stmt);
      return stmt.value;
    },
  });
  const issue = diagnostics[0];
  if (issue) {
    const actual = issue.actual ?? '';
    const label =
      issue.expected?.type === 'unique field'
        ? 'unique property "' + actual + '"'
        : 'allowed attribute';
    return fail(file, issue.span, label, actual, issue.expected?.fields);
  }
  return entries;
};
export const readQuery = (query: AshfoxExpr, file: string, fail: Fail): TagQuery => {
  if (query.kind !== 'map') return fail(file, query.span, 'tag query', query.kind);
  const result = readDeclaration(assetQuery, query, {
    schemas: {},
    imports: new Set(),
  });
  const error = result.diagnostics[0];
  if (error) return fail(file, error.span, 'tag query', error.actual ?? '', error.expected?.fields);
  return result.value as TagQuery;
};
