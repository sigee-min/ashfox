import { assetQuery, type TagQuery } from './tagQuery';
import {
  blockSchema,
  readDeclaration,
  readLiteral,
  type DeclSchema,
} from '@ashfox/internal-contracts';
import type {
  AshfoxExpr,
  AshfoxAssignStmt,
  AshfoxBlock,
  AshfoxStatement,
  AshfoxUnit,
} from './blockAst';
import { assertSimpleAssign, type createDomainFail } from './blockLowering';
import type { SourceSpan } from '../../source/contract';

type Fail = ReturnType<typeof createDomainFail>;
// Param, palette and socket declarations have author-defined keys.
export const openExpressions = blockSchema('expressions', []);
const scope = { schemas: {}, imports: new Set<string>() };

export interface FieldSpec<Raw, Ctx, T = unknown> {
  readonly read: (raw: Raw, ctx: Ctx, key: string) => T;
  readonly optional?: boolean;
  readonly default?: T | ((ctx: Ctx, acc: Readonly<Record<string, unknown>>) => T);
  readonly as?: string;
  readonly unit?: AshfoxUnit;
}

export interface DeclSpec<Raw, Ctx, Out = Record<string, unknown>> {
  readonly id: string;
  readonly schema: DeclSchema;
  readonly fields: Readonly<Record<string, FieldSpec<Raw, Ctx>>>;
  readonly extra?: Readonly<Record<string, unknown>>;
  readonly finalize?: (out: Record<string, unknown>, ctx: Ctx) => Out;
}

/** Builds a schema-bound declaration row owning its DeclSchema, field readers, defaults and emitter. */
export const declSpec = <Raw, Ctx, Out = Record<string, unknown>>(
  id: string,
  fields: Readonly<Record<string, FieldSpec<Raw, Ctx>>>,
  opts?: {
    readonly extraKeys?: readonly string[];
    readonly optionalKeys?: readonly string[];
    readonly allOptional?: boolean;
    readonly extra?: Readonly<Record<string, unknown>>;
    readonly finalize?: (out: Record<string, unknown>, ctx: Ctx) => Out;
  },
): DeclSpec<Raw, Ctx, Out> => {
  const req: string[] = opts?.allOptional ? [] : [...(opts?.extraKeys ?? [])];
  const opt: string[] = [
    ...(opts?.allOptional ? (opts.extraKeys ?? []) : []),
    ...(opts?.optionalKeys ?? []),
  ];
  for (const [k, f] of Object.entries(fields)) {
    if (opts?.allOptional || f.optional) opt.push(k);
    else req.push(k);
  }
  return {
    id,
    schema: blockSchema(id, req, opt),
    fields,
    ...(opts?.extra ? { extra: opts.extra } : {}),
    ...(opts?.finalize ? { finalize: opts.finalize } : {}),
  };
};

const readSpecField = <Raw, Ctx>(
  field: FieldSpec<Raw, Ctx>,
  raw: Raw | undefined,
  ctx: Ctx,
  out: Readonly<Record<string, unknown>>,
  key: string,
): unknown => {
  if (raw !== undefined) return field.read(raw, ctx, key);
  if (field.default !== undefined) {
    return typeof field.default === 'function'
      ? (field.default as (c: Ctx, a: Readonly<Record<string, unknown>>) => unknown)(ctx, out)
      : field.default;
  }
  return field.optional ? undefined : field.read(raw as Raw, ctx, key);
};

/** Executes a single bounded field walk over a declaration spec and emits the typed output. */
export const execSpec = <Raw, Ctx, Out>(
  spec: DeclSpec<Raw, Ctx, Out>,
  getRaw: (key: string) => Raw | undefined,
  ctx: Ctx,
): Out => {
  const out: Record<string, unknown> = spec.extra ? { ...spec.extra } : {};
  for (const [key, field] of Object.entries(spec.fields)) {
    const val = readSpecField(field, getRaw(key), ctx, out, key);
    if (val !== undefined && field.as !== '') out[field.as ?? key] = val;
  }
  return spec.finalize ? spec.finalize(out, ctx) : (out as Out);
};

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
    keyOf: (stmt) => stmt.path,
    isExpression: () => schema === openExpressions,
    input: (stmt) => stmt.value,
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
