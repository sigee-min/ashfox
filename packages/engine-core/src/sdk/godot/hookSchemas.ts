import type {
  HookAstValue,
  HookFieldType,
  HookSchemaDecl,
  HookSchemaField,
} from '../../hooks/contract';
import {
  PRIM_TYPES,
  escapeDouble,
  schemaTypeName,
  sortedFields,
  sortedSchemas,
  sortedTargets,
  toPascalCase,
  toScreamingSnake,
  uniqueUnionValues,
  type HookSchemaEmitOptions,
} from '../hookSchemaBase';

const GD_KEYWORDS = new Set(
  (
    'and as assert await break breakpoint class class_name const continue elif else enum extends ' +
    'false for func if in is match not null or pass preload return self signal static super ' +
    'true var while yield'
  ).split(' '),
);

const safeGdField = (name: string): string => (GD_KEYWORDS.has(name) ? `${name}_` : name);

const gdImplicitDefault = (field: HookSchemaField, enumType: string): string => {
  if (field.optional) return 'null';
  if (field.type.kind !== 'union') return PRIM_TYPES[field.type.kind]!.gdDef;
  const first = uniqueUnionValues(field.type.values)[0];
  return first !== undefined ? `${enumType}.${toScreamingSnake(first)}` : '0';
};

const gdAstDefault = (value: HookAstValue, field: HookSchemaField, enumType: string): string => {
  if (value.kind === 'string' || value.kind === 'ref') {
    return field.type.kind === 'union'
      ? `${enumType}.${toScreamingSnake(value.value)}`
      : `"${escapeDouble(value.value)}"`;
  }
  if (value.kind === 'number') {
    return field.type.kind === 'int' ? String(Math.trunc(value.value)) : String(value.value);
  }
  if (value.kind === 'bool') return value.value ? 'true' : 'false';
  if (value.kind === 'vec2') return `Vector2(${value.value[0]}, ${value.value[1]})`;
  return `Vector3(${value.value[0]}, ${value.value[1]}, ${value.value[2]})`;
};

const gdDefaultLiteral = (
  value: HookAstValue | undefined,
  field: HookSchemaField,
  enumType: string,
): string =>
  value === undefined ? gdImplicitDefault(field, enumType) : gdAstDefault(value, field, enumType);

const gdRangeLine = (type: HookFieldType): string | null => {
  if (type.kind !== 'int' && type.kind !== 'float') return null;
  if (type.min !== undefined && type.max !== undefined) {
    return `        @export_range(${type.min}, ${type.max}${type.kind === 'int' ? ', 1' : ''})`;
  }
  if (type.min !== undefined) return `        # min: ${type.min}`;
  return type.max !== undefined ? `        # max: ${type.max}` : null;
};

const emitGdSchema = (
  schema: HookSchemaDecl,
  options?: HookSchemaEmitOptions,
): readonly string[] => {
  const typeName = schemaTypeName(schema, options);
  const targets = sortedTargets(schema.targets)
    .map((t) => `"${t}"`)
    .join(', ');
  const fields = sortedFields(schema.fields);
  const lines = [
    `    ## Schema: ${schema.id}`,
    `    class ${typeName}:`,
    `        const SCHEMA_ID: String = "${escapeDouble(schema.id)}"`,
    `        const TARGETS: Array[String] = [${targets}]`,
  ];
  for (const field of fields) {
    if (field.type.kind !== 'union') continue;
    const members = uniqueUnionValues(field.type.values).map(toScreamingSnake);
    lines.push(`        enum ${toPascalCase(field.name)} { ${members.join(', ')} }`);
  }
  for (const field of fields) {
    const enumName = toPascalCase(field.name);
    const range = gdRangeLine(field.type);
    if (range) lines.push(range);
    const prefix = field.optional && field.defaultValue === undefined ? '' : '@export ';
    const gdType =
      field.optional && field.defaultValue === undefined
        ? 'Variant'
        : field.type.kind === 'union'
          ? enumName
          : PRIM_TYPES[field.type.kind]!.gd;
    const def = gdDefaultLiteral(field.defaultValue, field, enumName);
    lines.push(`        ${prefix}var ${safeGdField(field.name)}: ${gdType} = ${def}`);
  }
  return lines;
};

/** Emit typed Godot GDScript inner hook schema classes (`class AshfoxHooks:`). */
export const emitGodotHookSchemas = (
  schemas: readonly HookSchemaDecl[],
  options?: HookSchemaEmitOptions,
): readonly string[] => {
  const ordered = sortedSchemas(schemas);
  if (ordered.length === 0) return [];
  const rootClass = options?.namespace ? toPascalCase(options.namespace) : 'AshfoxHooks';
  const lines = ['', `class ${rootClass}:`];
  ordered.forEach((schema, idx) => {
    lines.push(...emitGdSchema(schema, options));
    if (idx + 1 < ordered.length) lines.push('');
  });
  return lines;
};
