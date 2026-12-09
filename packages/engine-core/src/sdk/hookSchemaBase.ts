import { compareText } from '@ashfox/internal-contracts';
import type {
  HookSchemaDecl,
  HookSchemaField,
  HookSourceSpan,
  HookTargetKind,
} from '../hooks/contract';
import { SourceInputError } from '../project/source/failure';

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

export const PRIM_TYPES: Readonly<
  Record<
    string,
    { readonly ts: string; readonly cs: string; readonly gd: string; readonly gdDef: string }
  >
> = {
  string: { ts: 'string', cs: 'string', gd: 'String', gdDef: '""' },
  asset: { ts: 'AshfoxAssetRef', cs: 'string', gd: 'String', gdDef: '""' },
  int: { ts: 'number', cs: 'int', gd: 'int', gdDef: '0' },
  float: { ts: 'number', cs: 'float', gd: 'float', gdDef: '0.0' },
  bool: { ts: 'boolean', cs: 'bool', gd: 'bool', gdDef: 'false' },
  vec2: { ts: 'AshfoxVec2', cs: 'Vector2', gd: 'Vector2', gdDef: 'Vector2.ZERO' },
  vec3: { ts: 'AshfoxVec3', cs: 'Vector3', gd: 'Vector3', gdDef: 'Vector3.ZERO' },
};

const CS_KEYWORDS = new Set(
  (
    'abstract as base bool break byte case catch char checked class const continue decimal ' +
    'default delegate do double else enum event explicit extern false finally fixed float for ' +
    'foreach goto if implicit in int interface internal is lock long namespace new null object ' +
    'operator out override params private protected public readonly ref return sbyte sealed ' +
    'short sizeof stackalloc static string struct switch this throw true try typeof uint ulong ' +
    'unchecked unsafe ushort using virtual void volatile while'
  ).split(' '),
);

const GD_KEYWORDS = new Set(
  (
    'and as assert await break breakpoint class class_name const continue elif else enum extends ' +
    'false for func if in is match not null or pass preload return self signal static super ' +
    'true var while yield'
  ).split(' '),
);

const THREE_RESERVED_TYPES = new Set([
  'AshfoxHookTarget',
  'AshfoxVec2',
  'AshfoxVec3',
  'AshfoxAssetRef',
  'AshfoxHookSchemaMap',
  'AshfoxHookSchemaId',
]);

const GD_RESERVED_MEMBERS = new Set(['SCHEMA_ID', 'TARGETS']);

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

export const toScreamingSnake = (raw: string): string => {
  const words = splitWords(raw);
  if (words.length === 0) return 'VALUE';
  const joined = words.map((w) => w.toUpperCase()).join('_');
  return /^[0-9]/.test(joined) ? `V_${joined}` : joined;
};

export const toEnumMemberPascal = (raw: string): string => {
  const ident = toPascalCase(raw);
  return /^[0-9]/.test(ident) ? `Value${ident}` : ident;
};

export const safeCsField = (name: string): string => (CS_KEYWORDS.has(name) ? `@${name}` : name);

export const safeGdField = (name: string): string => (GD_KEYWORDS.has(name) ? `${name}_` : name);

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

const validateUnionMembers = (schemaId: string, field: HookSchemaField): void => {
  if (field.type.kind !== 'union') return;
  const pascalSeen = new Map<string, string>();
  const screamingSeen = new Map<string, string>();
  const pointer = `${schemaId}.${field.name}`;
  const hint = 'Rename one of the enum literals so their normalized member identifiers differ.';
  for (const value of field.type.values) {
    const pascal = toEnumMemberPascal(value);
    const prevPascal = pascalSeen.get(pascal);
    if (prevPascal !== undefined) {
      collisionError(
        field.span,
        pointer,
        'unique generated enum member names',
        `"${value}" normalizing to "${pascal}" which collides with "${prevPascal}"`,
        hint,
      );
    }
    const screaming = toScreamingSnake(value);
    const prevScreaming = screamingSeen.get(screaming);
    if (prevScreaming !== undefined) {
      collisionError(
        field.span,
        pointer,
        'unique generated enum member names',
        `"${value}" normalizing to "${screaming}" which collides with "${prevScreaming}"`,
        hint,
      );
    }
    pascalSeen.set(pascal, value);
    screamingSeen.set(screaming, value);
  }
};

const validateSchemaFieldNames = (
  schema: HookSchemaDecl,
  fields: readonly HookSchemaField[],
): Map<string, string> => {
  const rawSeen = new Set<string>();
  const gdSeen = new Map<string, string>();
  for (const field of fields) {
    const pointer = `${schema.id}.${field.name}`;
    if (rawSeen.has(field.name)) {
      collisionError(
        field.span,
        pointer,
        `a unique field name within schema "${schema.id}"`,
        `duplicate field "${field.name}"`,
        'Rename one of the duplicate fields.',
      );
    }
    if (safeCsField(field.name) === 'SchemaId') {
      collisionError(
        field.span,
        pointer,
        'a field name not reserved by generated schema classes',
        '"SchemaId" which collides with generated constant "SchemaId"',
        'Rename the field so it does not collide with generated schema metadata.',
      );
    }
    const gdName = safeGdField(field.name);
    if (GD_RESERVED_MEMBERS.has(gdName)) {
      collisionError(
        field.span,
        pointer,
        'a field name not reserved by generated schema classes',
        `"${gdName}" which collides with generated constant "${gdName}"`,
        'Rename the field so it does not collide with generated schema metadata.',
      );
    }
    const prevGd = gdSeen.get(gdName);
    if (prevGd !== undefined) {
      collisionError(
        field.span,
        pointer,
        `a unique generated field identifier within schema "${schema.id}"`,
        `"${gdName}" which collides with field "${prevGd}"`,
        'Rename one of the fields so their escaped target identifiers differ.',
      );
    }
    rawSeen.add(field.name);
    gdSeen.set(gdName, field.name);
  }
  return gdSeen;
};

const validateSchemaUnionTypes = (
  schema: HookSchemaDecl,
  typeName: string,
  fields: readonly HookSchemaField[],
  gdFields: ReadonlyMap<string, string>,
  namespaceTypes: Map<string, string>,
): void => {
  const schemaEnums = new Map<string, string>();
  for (const field of fields) {
    if (field.type.kind !== 'union') continue;
    const pointer = `${schema.id}.${field.name}`;
    const enumShort = toPascalCase(field.name);
    const prevLocal = schemaEnums.get(enumShort);
    if (prevLocal !== undefined) {
      collisionError(
        field.span,
        pointer,
        `a unique generated union enum type name within schema "${schema.id}"`,
        `"${enumShort}" which collides with union field "${prevLocal}"`,
        'Rename one of the union fields so their PascalCase enum names differ.',
      );
    }
    const collidingField = gdFields.get(enumShort);
    if (collidingField !== undefined) {
      collisionError(
        field.span,
        pointer,
        `a generated union enum type name distinct from schema fields in "${schema.id}"`,
        `"${enumShort}" which collides with field "${collidingField}"`,
        'Rename the union field or colliding field so their generated identifiers differ.',
      );
    }
    schemaEnums.set(enumShort, field.name);
    const enumFull = `${typeName}${enumShort}`;
    const prevNamespace = namespaceTypes.get(enumFull);
    if (prevNamespace !== undefined) {
      collisionError(
        field.span,
        pointer,
        'a unique generated hook enum type name',
        `"${enumFull}" which collides with ${prevNamespace}`,
        'Rename the schema or union field so their generated PascalCase type names differ.',
      );
    }
    namespaceTypes.set(enumFull, `union field "${schema.id}.${field.name}"`);
    validateUnionMembers(schema.id, field);
  }
};

/**
 * Canonical SSOT validator and planner for hook schema SDK generation across Three.js, Unity,
 * and Godot. Rejects colliding schema types, union enum types, enum members, and field names
 * with a source-owned diagnostic before any target emits code.
 */
export const prepareHookSchemas = (
  schemas: readonly HookSchemaDecl[],
  options?: HookSchemaEmitOptions,
): readonly PreparedHookSchema[] => {
  const ordered = sortedSchemas(schemas);
  const namespaceTypes = new Map<string, string>();
  const resolved: { readonly schema: HookSchemaDecl; readonly typeName: string }[] = [];
  for (const schema of ordered) {
    const typeName = schemaTypeName(schema, options);
    if (THREE_RESERVED_TYPES.has(typeName)) {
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
    const gdFields = validateSchemaFieldNames(schema, fields);
    validateSchemaUnionTypes(schema, typeName, fields, gdFields, namespaceTypes);
    return { schema, typeName, fields };
  });
};
