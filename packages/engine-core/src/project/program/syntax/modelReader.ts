import { type DiagnosticDetails } from '@ashfox/internal-contracts';
import { declarationSchemas, type FieldValue } from './schemas';
import { readDeclaration, type DeclSchema } from '@ashfox/internal-contracts';
import type { SourceSpan } from '../../source/contract';
import { docsHint } from '../../source/suggest';
import type { ProgramExpr } from './shared';

type ModelSchema = DeclSchema & { readonly openName: (name: string) => boolean };

type Field = DeclSchema['fields'][string] & {
  readonly code?: string;
  readonly missing?: string;
  readonly duplicate?: string;
  readonly expression?: boolean;
};
type Input = Parameters<typeof readDeclaration>[1]['entries'][number]['value'];
type Diagnostic = ReturnType<typeof readDeclaration>['diagnostics'][number];
type Values<S extends ModelSchema> = {
  readonly [
    K in keyof S['fields'] as S['fields'][K] extends { expression: true } ? never : K
  ]?: FieldValue<S['fields'][K]['type']>;
};
interface Reader {
  readonly abort: () => never;
  readonly failSpan: (
    code: string,
    message: string,
    span: SourceSpan,
    hint?: string,
    details?: DiagnosticDetails,
  ) => void;
}
type Property = ({ readonly name: string } | { readonly id: string }) & {
  readonly value: ProgramExpr;
  readonly span: SourceSpan;
};

const keyOf = (property: Property) => ('name' in property ? property.name : property.id);

export const schemas = declarationSchemas.model;
const scope = { schemas: declarationSchemas.geometry, imports: new Set<string>() };
const lookup = (schema: DeclSchema, key: string): Field | undefined =>
  Object.hasOwn(schema.fields, key) ? schema.fields[key] : undefined;

// Local symbols have no import alias. Resolve their identity in HIR, retaining the spelling
// (including mixed case) here. Design refs use the registry's import scope instead.
const prepareSchema = (schema: ModelSchema) => {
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
  return {
    schema: { ...schema, fields },
    keyOf,
    isExpression: (key: string) => {
      const field = lookup(schema, key);
      return field ? field.expression === true : schema.openName(key);
    },
    input: (property: Property, key: string) => input(property.value, lookup(schema, key)),
  };
};
const localFields = new WeakMap<ModelSchema, ReturnType<typeof prepareSchema>>();
const syntaxSchema = (schema: ModelSchema) => {
  const cached = localFields.get(schema);
  if (cached) return cached;
  const result = prepareSchema(schema);
  localFields.set(schema, result);
  return result;
};

const input = (expr: ProgramExpr, field?: Field): Input => {
  const { span } = expr;
  if (field?.type.kind === 'list') {
    const items = expr.kind === 'vector' ? expr.values : [expr];
    const element = { ...field, type: field.type.of };
    return { kind: 'list', span, elements: items.map((v) => input(v, element)) };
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
    return { kind: 'tuple', elements: expr.values.map((v) => input(v)), span };
  if (expr.kind === 'unary')
    return { kind: 'unary', operator: expr.operator, operand: input(expr.operand), span };
  return expr;
};

const propertyName = (property: Property | undefined) => property && keyOf(property);

const report = (
  reader: Reader,
  schema: DeclSchema,
  props: readonly Property[],
  d: Diagnostic,
  invalid: string,
  duplicate: string,
) => {
  const { expected, actual, span } = d;
  const missing = actual?.startsWith('missing ') && expected?.fields?.[0];
  const key =
    missing ||
    (expected?.fields || expected?.type === 'unique field' ? actual : undefined) ||
    propertyName(
      props.find(
        (p) =>
          p.value.span.start.offset <= span.start.offset && p.span.end.offset >= span.end.offset,
      ),
    ) ||
    actual ||
    '';
  const field = lookup(schema, key);
  const code =
    expected?.type === 'unique field'
      ? (field?.duplicate ?? duplicate)
      : ((missing ? field?.missing : field?.code) ?? invalid);
  const options = expected?.allowed ?? expected?.fields;
  const details = options?.length ? ' Expected ' + options.join(' | ') + '.' : '';
  const message =
    code === 'duplicate-limit-axis'
      ? `Joint limit axis "${key}" may be declared only once per limits block.`
      : `${schema.id} "${key}": Expected ${expected?.type}, got ${actual}.${details}`;
  reader.failSpan('asset.' + code, message, span, docsHint(schema.doc), {
    ...d,
    docs: 'ashfox docs ' + schema.doc,
  });
};

export const readFields = <S extends ModelSchema>(
  reader: Reader,
  schema: S,
  props: readonly Property[],
  span: SourceSpan,
  invalid = 'invalid-property',
  duplicate = 'duplicate-property',
): Values<S> => {
  const prepared = syntaxSchema(schema);
  const result = readDeclaration(prepared.schema, { entries: props, span }, scope, prepared);
  for (const d of result.diagnostics) report(reader, schema, props, d, invalid, duplicate);
  return (result.value ?? {}) as Values<S>;
};

export const choice = <S extends ModelSchema, K extends keyof Values<S> & string>(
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
