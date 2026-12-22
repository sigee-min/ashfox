import { compareText } from '@ashfox/internal-contracts';
import type {
  HookSchemaDecl,
  HookSchemaField,
  HookSourceSpan,
  HookTargetKind,
} from '../hooks/contract';
import { SourceInputError } from '../project/source/failure';
import type { SdkTarget } from './contract';

export interface HookSchemaEmitOptions {
  readonly namespace?: string;
  readonly classPrefix?: string;
  readonly includeNamespaceInType?: boolean;
}

export interface PreparedHookSchema {
  readonly schema: HookSchemaDecl;
  readonly typeName: string;
  readonly fields: readonly HookSchemaField[];
}

export const PRIM_TYPES: Readonly<Record<string, { readonly ts: string }>> = {
  string: { ts: 'string' },
  asset: { ts: 'AshfoxAssetRef' },
  int: { ts: 'number' },
  float: { ts: 'number' },
  bool: { ts: 'boolean' },
  vec2: { ts: 'AshfoxVec2' },
  vec3: { ts: 'AshfoxVec3' },
};

const splitWords = (raw: string): readonly string[] =>
  raw
    .replace(/([a-z0-9])([A-Z])/g, '$1 $2')
    .split(/[^A-Za-z0-9]+/)
    .map((part) => part.trim())
    .filter((part) => part.length > 0);

export const toPascalCase = (raw: string): string => {
  const words = splitWords(raw);
  return words.length === 0
    ? 'Hook'
    : words.map((w) => w[0]!.toUpperCase() + w.slice(1).toLowerCase()).join('');
};

export const toEnumMemberPascal = (raw: string): string => {
  const ident = toPascalCase(raw);
  return /^[0-9]/.test(ident) ? `Value${ident}` : ident;
};

export const escapeSingle = (value: string): string =>
  value.replace(/\\/g, '\\\\').replace(/'/g, "\\'");

export const escapeDouble = (value: string): string =>
  value.replace(/\\/g, '\\\\').replace(/"/g, '\\"');

const sortedSchemas = (schemas: readonly HookSchemaDecl[]): readonly HookSchemaDecl[] =>
  [...schemas].sort((left, right) => compareText(left.id, right.id));

const sortedFields = (fields: readonly HookSchemaField[]): readonly HookSchemaField[] =>
  [...fields].sort((left, right) => compareText(left.name, right.name));

export const sortedTargets = (targets: readonly HookTargetKind[]): readonly HookTargetKind[] =>
  [...new Set(targets)].sort(compareText);

const schemaTypeName = (schema: HookSchemaDecl, options?: HookSchemaEmitOptions): string =>
  [
    options?.classPrefix ?? '',
    (options?.includeNamespaceInType ?? true) ? schema.namespace : '',
    schema.name,
  ]
    .filter((part) => part.length > 0)
    .map(toPascalCase)
    .join('');

const collisionError = (
  span: HookSourceSpan,
  pointer: string,
  expected: string,
  actual: string,
  hint: string,
): never => {
  throw new SourceInputError({
    code: 'hooks.identifier-collision',
    file: span.file,
    pointer,
    expected,
    actual,
    hint,
    span,
  });
};

const validateEnumMembers = (
  schemaId: string,
  field: HookSchemaField,
  formatMember: (raw: string) => string,
): void => {
  if (field.type.kind !== 'union') return;
  const seen = new Map<string, string>();
  const pointer = `${schemaId}.${field.name}`;
  const hint = 'Rename one of the enum literals so their normalized member identifiers differ.';
  for (const value of field.type.values) {
    const member = formatMember(value);
    const prev = seen.get(member);
    if (prev !== undefined) {
      collisionError(
        field.span,
        pointer,
        'unique generated enum member names',
        `"${value}" normalizing to "${member}" which collides with "${prev}"`,
        hint,
      );
    }
    seen.set(member, value);
  }
};

const validateCommonFieldNames = (
  schema: HookSchemaDecl,
  fields: readonly HookSchemaField[],
): void => {
  const rawSeen = new Set<string>();
  for (const field of fields) {
    if (rawSeen.has(field.name)) {
      collisionError(
        field.span,
        `${schema.id}.${field.name}`,
        `a unique field name within schema "${schema.id}"`,
        `duplicate field "${field.name}"`,
        'Rename one of the duplicate fields.',
      );
    }
    rawSeen.add(field.name);
  }
};

const RUST_KEYWORDS = new Set(
  (
    'as async await break const continue crate dyn else enum extern false fn for if impl in ' +
    'let loop match mod move mut pub ref return self Self static struct super trait true type ' +
    'unsafe use where while abstract become box do final macro override priv try typeof unsized ' +
    'virtual yield'
  ).split(' '),
);

const toSnakeCase = (raw: string): string => {
  const words = splitWords(raw);
  if (words.length === 0) return 'value';
  const joined = words.map((w) => w.toLowerCase()).join('_');
  return /^[0-9]/.test(joined) ? `v_${joined}` : joined;
};

export const safeRustField = (name: string): string => {
  const snake = toSnakeCase(name);
  return RUST_KEYWORDS.has(snake) ? `r#${snake}` : snake;
};

const validateBevySchema = (
  schema: HookSchemaDecl,
  typeName: string,
  fields: readonly HookSchemaField[],
  namespaceTypes: Map<string, string>,
): void => {
  const fieldIds = new Map<string, string>();
  for (const field of fields) {
    const id = safeRustField(field.name);
    const prev = fieldIds.get(id);
    if (prev !== undefined) {
      collisionError(
        field.span,
        `${schema.id}.${field.name}`,
        `a unique generated Rust field identifier within schema "${schema.id}"`,
        `"${id}" which collides with field "${prev}"`,
        'Rename one of the fields so their snake_case Rust identifiers differ.',
      );
    }
    fieldIds.set(id, field.name);
  }
  for (const field of fields) {
    if (field.type.kind !== 'union') continue;
    const enumName = `${typeName}${toPascalCase(field.name)}`;
    const prevEnum = namespaceTypes.get(enumName);
    if (prevEnum !== undefined) {
      collisionError(
        field.span,
        `${schema.id}.${field.name}`,
        'a unique generated Rust hook enum type name',
        `"${enumName}" which collides with ${prevEnum}`,
        'Rename the schema or union field so their generated PascalCase Rust type names differ.',
      );
    }
    namespaceTypes.set(enumName, `union field "${schema.id}.${field.name}"`);
    validateEnumMembers(schema.id, field, toEnumMemberPascal);
  }
};

/**
 * Canonical SSOT validator and planner for hook schema SDK generation. Validates only the
 * identifiers actually emitted by `target` and rejects collisions with a source-owned diagnostic
 * before any code is emitted.
 */
export const prepareHookSchemas = (
  target: SdkTarget,
  schemas: readonly HookSchemaDecl[],
  options?: HookSchemaEmitOptions,
  reservedTypes?: ReadonlySet<string>,
): readonly PreparedHookSchema[] => {
  const ordered = sortedSchemas(schemas);
  const namespaceTypes = new Map<string, string>();
  const resolved: {
    readonly schema: HookSchemaDecl;
    readonly typeName: string;
  }[] = [];
  for (const schema of ordered) {
    const typeName = schemaTypeName(schema, options);
    if (reservedTypes?.has(typeName)) {
      collisionError(
        schema.span,
        schema.id,
        'a generated hook schema type name not reserved by the SDK runtime',
        `"${typeName}" which collides with built-in SDK type "${typeName}"`,
        'Rename the schema so its PascalCase type name does not match a built-in SDK type.',
      );
    }
    const prevOwner = namespaceTypes.get(typeName);
    if (prevOwner !== undefined) {
      collisionError(
        schema.span,
        schema.id,
        'a unique generated hook schema type name',
        `"${typeName}" which collides with ${prevOwner}`,
        'Rename one of the schemas so their PascalCase type names differ.',
      );
    }
    namespaceTypes.set(typeName, `schema "${schema.id}"`);
    resolved.push({ schema, typeName });
  }
  return resolved.map(({ schema, typeName }) => {
    const fields = sortedFields(schema.fields);
    validateCommonFieldNames(schema, fields);
    if (target === 'bevy') validateBevySchema(schema, typeName, fields, namespaceTypes);
    return { schema, typeName, fields };
  });
};
