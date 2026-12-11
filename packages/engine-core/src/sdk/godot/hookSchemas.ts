import type {
  HookAstValue,
  HookFieldType,
  HookSchemaDecl,
  HookSchemaField,
} from '../../hooks/contract';
import {
  PRIM_TYPES,
  escapeDouble,
  prepareHookSchemas,
  safeGdField,
  sortedTargets,
  toPascalCase,
  toScreamingSnake,
  type HookSchemaEmitOptions,
  type PreparedHookSchema,
} from '../hookSchemaBase';

const gdImplicitDefault = (field: HookSchemaField, enumType: string): string => {
  if (field.optional) return 'null';
  if (field.type.kind !== 'union') return PRIM_TYPES[field.type.kind]!.gdDef;
  const first = field.type.values[0];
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

const gdRangeLine = (
  type: HookFieldType,
  nullable: boolean,
): { readonly line: string; readonly exported: boolean } | null => {
  if (type.kind !== 'int' && type.kind !== 'float') return null;
  if (type.min !== undefined && type.max !== undefined) {
    if (nullable) return { line: `        # range: ${type.min}..${type.max}`, exported: false };
    return {
      line: `        @export_range(${type.min}, ${type.max}${type.kind === 'int' ? ', 1' : ''})`,
      exported: true,
    };
  }
  if (type.min !== undefined) return { line: `        # min: ${type.min}`, exported: false };
  return type.max !== undefined ? { line: `        # max: ${type.max}`, exported: false } : null;
};

const emitGdSchema = ({ schema, typeName, fields }: PreparedHookSchema): readonly string[] => {
  const targets = sortedTargets(schema.targets)
    .map((t) => `"${t}"`)
    .join(', ');
  const lines = [
    `    ## Schema: ${schema.id}`,
    `    class ${typeName}:`,
    `        const SCHEMA_ID: String = "${escapeDouble(schema.id)}"`,
    `        const TARGETS: Array[String] = [${targets}]`,
  ];
  for (const field of fields) {
    if (field.type.kind !== 'union') continue;
    const members = field.type.values.map(toScreamingSnake);
    lines.push(`        enum ${toPascalCase(field.name)} { ${members.join(', ')} }`);
  }
  for (const field of fields) {
    const enumName = toPascalCase(field.name);
    const nullable = field.optional && field.defaultValue === undefined;
    const range = gdRangeLine(field.type, nullable);
    if (range) lines.push(range.line);
    const prefix = nullable || range?.exported ? '' : '@export ';
    const gdType = nullable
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
  const prepared = prepareHookSchemas('godot', schemas, options);
  if (prepared.length === 0) return [];
  const rootClass = options?.namespace ? toPascalCase(options.namespace) : 'AshfoxHooks';
  const lines = ['', `class ${rootClass}:`];
  prepared.forEach((entry, idx) => {
    lines.push(...emitGdSchema(entry));
    if (idx + 1 < prepared.length) lines.push('');
  });
  return lines;
};
