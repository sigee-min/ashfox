import { declarationSchemas, type FieldValue } from './schemas';
import { readDeclaration, type DeclSchema } from '@ashfox/internal-contracts';
import type { SourceSpan } from '../../source/contract';
import { docsHint } from '../../source/suggest';
import type { ProgramExpr } from './shared';
import { expressionField } from './modelSchema';

type Field = DeclSchema['fields'][string] & {
  readonly code?: string;
  readonly missing?: string;
  readonly duplicate?: string;
  readonly expression?: boolean;
};
type Input = Parameters<typeof readDeclaration>[1]['entries'][number]['value'];
type Diagnostic = ReturnType<typeof readDeclaration>['diagnostics'][number];
type Values<S extends DeclSchema> = {
  readonly [K in keyof S['fields']]?: FieldValue<S['fields'][K]['type']>;
};
interface Reader {
  readonly source: string;
  readonly abort: () => never;
  readonly failSpan: (code: string, message: string, span: SourceSpan, hint?: string) => void;
}
interface Property {
  readonly name: string;
  readonly value: ProgramExpr;
  readonly span: SourceSpan;
}

export const schemas = declarationSchemas.model;
const scope = { schemas: declarationSchemas.geometry, imports: new Set<string>() };
const lookup = (schema: DeclSchema, key: string): Field | undefined =>
  Object.hasOwn(schema.fields, key) ? schema.fields[key] : undefined;

// Local symbols have no import alias. Resolve their identity in HIR, retaining the spelling
// (including mixed case) here. Design refs use the registry's import scope instead.
const localFields = new WeakMap<DeclSchema, DeclSchema>();
const syntaxSchema = (schema: DeclSchema): DeclSchema => {
  const cached = localFields.get(schema);
  if (cached) return cached;
  const fields = Object.fromEntries(
    Object.entries(schema.fields).map(([key, field]) => [
      key,
      field.type.kind === 'ref' || field.type.kind === 'tag'
        ? { ...field, type: { kind: 'string' as const } }
        : field.type.kind === 'list' && field.type.of.kind === 'ref'
          ? { ...field, type: { ...field.type, of: { kind: 'string' as const } } }
          : field,
    ]),
  );
  const result = { ...schema, fields };
  localFields.set(schema, result);
  return result;
};

const input = (reader: Reader, expr: ProgramExpr, field?: Field): Input => {
  const { span } = expr;
  if (field?.expression)
    return { kind: 'string', value: reader.source.slice(span.start.offset, span.end.offset), span };
  if (field?.type.kind === 'list') {
    const items = expr.kind === 'vector' ? expr.values : [expr];
    const element = { ...field, type: field.type.of };
    return { kind: 'list', span, elements: items.map((v) => input(reader, v, element)) };
  }
  if (expr.kind === 'name')
    return {
      kind: field?.type.kind === 'ref' || field?.type.kind === 'tag' ? 'string' : 'path',
      value: expr.value,
      span,
    };
  if (expr.kind === 'string' && field?.type.kind !== 'ref') return expr;
  if (expr.kind === 'string') return { kind: 'path', value: expr.value, span };
  if (expr.kind === 'vector')
    return { kind: 'tuple', elements: expr.values.map((v) => input(reader, v)), span };
  if (expr.kind === 'unary')
    return { kind: 'unary', operator: expr.operator, operand: input(reader, expr.operand), span };
  return expr;
};

const report = (
  reader: Reader,
  schema: DeclSchema,
  props: readonly Property[],
  d: Diagnostic,
  invalid: string,
  duplicate: string,
) => {
  const { expected, actual, span, suggestions } = d;
  const missing = actual?.startsWith('missing ') && expected?.fields?.[0];
  const key =
    missing ||
    (expected?.fields || expected?.type === 'unique field' ? actual : undefined) ||
    props.find(
      (p) => p.value.span.start.offset <= span.start.offset && p.span.end.offset >= span.end.offset,
    )?.name ||
    actual ||
    '';
  const field = lookup(schema, key);
  const code =
    expected?.type === 'unique field'
      ? (field?.duplicate ?? duplicate)
      : ((missing ? field?.missing : field?.code) ?? invalid);
  const options = expected?.allowed ?? expected?.fields;
  const hint = suggestions?.length ? ' Did you mean "' + suggestions[0] + '"?' : '';
  const details = options?.length ? ' Expected ' + options.join(' | ') + '.' : '';
  const message =
    code === 'duplicate-limit-axis'
      ? `Joint limit axis "${key}" may be declared only once per limits block.`
      : `${schema.id} "${key}": ${d.message}${details}${hint}`;
  reader.failSpan('asset.' + code, message, span, docsHint(schema.doc));
};

export const readFields = <S extends DeclSchema>(
  reader: Reader,
  schema: S,
  props: readonly Property[],
  span: SourceSpan,
  invalid = 'invalid-property',
  duplicate = 'duplicate-property',
): Values<S> => {
  const entries = props.map(({ name: key, value, span }) => ({
    key,
    value: input(reader, value, lookup(schema, key)),
    span,
  }));
  const result = readDeclaration(syntaxSchema(schema), { entries, span }, scope);
  for (const d of result.diagnostics) report(reader, schema, props, d, invalid, duplicate);
  return (result.value ?? {}) as Values<S>;
};

// Bindings and palette roles are declared by the source, not language keywords.
export const namedFields = (schema: DeclSchema, props: readonly { readonly name: string }[]) => ({
  ...schema,
  fields: { ...Object.fromEntries(props.map((p) => [p.name, expressionField])), ...schema.fields },
});

export const choice = <S extends DeclSchema, K extends keyof S['fields'] & string>(
  reader: Reader,
  schema: S,
  name: K,
  token: { readonly value: string; readonly span: SourceSpan },
): NonNullable<Values<S>[K]> => {
  const { value, span } = token;
  const fields = readFields(
    reader,
    schema,
    [{ name, value: { kind: 'name', value, span }, span }],
    span,
  );
  return fields[name] ?? reader.abort();
};
