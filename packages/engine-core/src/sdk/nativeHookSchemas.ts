import type {
  HookAstValue,
  HookFieldType,
  HookSchemaDecl,
  HookSchemaField,
  HookSourceSpan,
} from '../hooks/contract';
import { SourceInputError } from '../project/source/failure';
import {
  PRIM_TYPES,
  escapeDouble,
  prepareHookSchemas,
  safeCsField,
  safeGdField,
  sortedTargets,
  toEnumMemberPascal,
  toPascalCase,
  toScreamingSnake,
  type HookSchemaEmitOptions,
  type PreparedHookSchema,
} from './hookSchemaBase';

const formatNativeAstDefault = (
  value: HookAstValue,
  field: HookSchemaField,
  enumType: string,
  formatEnum: (raw: string) => string,
  formatFloat: (n: number) => string,
  vecPrefix: string,
): string => {
  if (value.kind === 'string' || value.kind === 'ref') {
    return field.type.kind === 'union'
      ? `${enumType}.${formatEnum(value.value)}`
      : `"${escapeDouble(value.value)}"`;
  }
  if (value.kind === 'number') {
    return field.type.kind === 'int' ? String(Math.trunc(value.value)) : formatFloat(value.value);
  }
  if (value.kind === 'bool') return String(value.value);
  if (value.kind === 'vec2') {
    return `${vecPrefix}Vector2(${formatFloat(value.value[0])}, ${formatFloat(value.value[1])})`;
  }
  return `${vecPrefix}Vector3(${formatFloat(value.value[0])}, ${formatFloat(value.value[1])}, ${formatFloat(value.value[2])})`;
};

const emitNativeSchemas = (
  target: 'godot' | 'unity',
  schemas: readonly HookSchemaDecl[],
  options: HookSchemaEmitOptions | undefined,
  header: readonly string[],
  emitSchema: (entry: PreparedHookSchema) => readonly string[],
  footer: readonly string[] = [],
): readonly string[] => {
  const prepared = prepareHookSchemas(target, schemas, options);
  if (prepared.length === 0) return [];
  const lines = ['', ...header];
  prepared.forEach((entry, idx) => {
    lines.push(...emitSchema(entry));
    if (idx + 1 < prepared.length) lines.push('');
  });
  lines.push(...footer);
  return lines;
};

// --- Godot GDScript hook schemas ---

const gdRangeLine = (
  type: HookFieldType,
  nullable: boolean,
): { readonly line: string; readonly exported: boolean } | null => {
  if (type.kind !== 'int' && type.kind !== 'float') return null;
  if (type.min !== undefined && type.max !== undefined) {
    return nullable
      ? { line: `        # range: ${type.min}..${type.max}`, exported: false }
      : {
          line: `        @export_range(${type.min}, ${type.max}${type.kind === 'int' ? ', 1' : ''})`,
          exported: true,
        };
  }
  if (type.min !== undefined) return { line: `        # min: ${type.min}`, exported: false };
  return type.max !== undefined ? { line: `        # max: ${type.max}`, exported: false } : null;
};

const gdImplicitDefault = (field: HookSchemaField, enumType: string): string => {
  if (field.optional) return 'null';
  if (field.type.kind !== 'union') return PRIM_TYPES[field.type.kind]!.gdDef;
  const first = field.type.values[0];
  return first !== undefined ? `${enumType}.${toScreamingSnake(first)}` : '0';
};

const emitGdField = (field: HookSchemaField): readonly string[] => {
  const enumName = toPascalCase(field.name);
  const nullable = field.optional && field.defaultValue === undefined;
  const range = gdRangeLine(field.type, nullable);
  const prefix = nullable || range?.exported ? '' : '@export ';
  const gdType = nullable
    ? 'Variant'
    : field.type.kind === 'union'
      ? enumName
      : PRIM_TYPES[field.type.kind]!.gd;
  const def =
    field.defaultValue === undefined
      ? gdImplicitDefault(field, enumName)
      : formatNativeAstDefault(field.defaultValue, field, enumName, toScreamingSnake, String, '');
  return [
    ...(range ? [range.line] : []),
    `        ${prefix}var ${safeGdField(field.name)}: ${gdType} = ${def}`,
  ];
};

const emitGdSchema = ({ schema, typeName, fields }: PreparedHookSchema): readonly string[] => {
  const targets = sortedTargets(schema.targets)
    .map((t) => `"${t}"`)
    .join(', ');
  return [
    `    ## Schema: ${schema.id}`,
    `    class ${typeName}:`,
    `        const SCHEMA_ID: String = "${escapeDouble(schema.id)}"`,
    `        const TARGETS: Array[String] = [${targets}]`,
    ...fields.flatMap((f) =>
      f.type.kind === 'union'
        ? [
            `        enum ${toPascalCase(f.name)} { ${f.type.values.map(toScreamingSnake).join(', ')} }`,
          ]
        : [],
    ),
    ...fields.flatMap(emitGdField),
  ];
};

/** Emit typed Godot GDScript inner hook schema classes (`class AshfoxHooks:`). */
export const emitGodotHookSchemas = (
  schemas: readonly HookSchemaDecl[],
  options?: HookSchemaEmitOptions,
): readonly string[] =>
  emitNativeSchemas(
    'godot',
    schemas,
    options,
    [`class ${options?.namespace ? toPascalCase(options.namespace) : 'AshfoxHooks'}:`],
    emitGdSchema,
  );

// --- Unity C# hook schemas ---

const csFloat = (
  value: number,
  schemaId: string,
  fieldName: string,
  role: string,
  span: HookSourceSpan,
): string => {
  if (!Number.isFinite(Math.fround(value))) {
    throw new SourceInputError({
      code: 'hooks.out-of-range',
      file: span.file,
      pointer: `${schemaId}.${fieldName} (${role})`,
      expected: 'a value representable as a finite Unity C# 32-bit float',
      actual: String(value),
      span,
    });
  }
  const text = String(value);
  return text.includes('.') || /[eE]/.test(text) ? `${text}f` : `${text}.0f`;
};

const csRangeAttr = (
  type: HookFieldType,
  schemaId: string,
  field: HookSchemaField,
): string | null => {
  if (type.kind !== 'int' && type.kind !== 'float') return null;
  const fmt = (n: number, role: string): string =>
    type.kind === 'int'
      ? String(Math.trunc(n))
      : csFloat(n, schemaId, field.name, role, field.span);
  if (type.min !== undefined && type.max !== undefined) {
    return `[global::UnityEngine.Range(${fmt(type.min, 'min bound')}, ${fmt(type.max, 'max bound')})]`;
  }
  if (type.min !== undefined) return `[global::UnityEngine.Min(${fmt(type.min, 'min bound')})]`;
  if (type.max !== undefined) {
    if (type.kind === 'float') csFloat(type.max, schemaId, field.name, 'max bound', field.span);
    return `/// <remarks>Max value: ${type.max}</remarks>`;
  }
  return null;
};

const emitCsField = (
  field: HookSchemaField,
  typeName: string,
  schemaId: string,
): readonly string[] => {
  const enumType = `${typeName}${toPascalCase(field.name)}`;
  const attr = csRangeAttr(field.type, schemaId, field);
  const baseType = field.type.kind === 'union' ? enumType : PRIM_TYPES[field.type.kind]!.cs;
  const isRef = field.type.kind === 'string' || field.type.kind === 'asset';
  const csType = field.optional && !isRef ? `${baseType}?` : baseType;
  const def =
    field.defaultValue !== undefined
      ? formatNativeAstDefault(
          field.defaultValue,
          field,
          enumType,
          toEnumMemberPascal,
          (n) => csFloat(n, schemaId, field.name, 'default value', field.defaultValue!.span),
          'new global::UnityEngine.',
        )
      : field.optional
        ? 'null'
        : isRef
          ? '""'
          : '';
  return [
    ...(attr ? [`        ${attr}`] : []),
    `        public ${csType} ${safeCsField(field.name)}${def.length > 0 ? ` = ${def}` : ''};`,
  ];
};

const emitCsSchema = ({ schema, typeName, fields }: PreparedHookSchema): readonly string[] => {
  const lines: string[] = [];
  for (const field of fields) {
    const { type } = field;
    if (type.kind !== 'union') continue;
    lines.push(
      `    public enum ${typeName}${toPascalCase(field.name)}`,
      '    {',
      ...type.values.map(
        (value, idx) =>
          `        ${toEnumMemberPascal(value)} = ${idx}${idx + 1 < type.values.length ? ',' : ''}`,
      ),
      '    }',
      '',
    );
  }
  const targets = sortedTargets(schema.targets).join(', ');
  return [
    ...lines,
    `    /// <summary>Schema ${schema.id} (targets: ${targets || 'any'})</summary>`,
    '    [global::System.Serializable]',
    `    public sealed class ${typeName}`,
    '    {',
    `        public const string SchemaId = "${escapeDouble(schema.id)}";`,
    ...fields.flatMap((field) => emitCsField(field, typeName, schema.id)),
    '    }',
  ];
};

/** Emit typed Unity C# hook schema classes inside `namespace Ashfox.Hooks`. */
export const emitUnityHookSchemas = (
  schemas: readonly HookSchemaDecl[],
  options?: HookSchemaEmitOptions,
): readonly string[] =>
  emitNativeSchemas(
    'unity',
    schemas,
    options,
    [`namespace ${options?.namespace ?? 'Ashfox.Hooks'}`, '{'],
    emitCsSchema,
    ['}'],
  );
