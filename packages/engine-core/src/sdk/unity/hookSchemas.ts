import type {
  HookAstValue,
  HookFieldType,
  HookSchemaDecl,
  HookSchemaField,
  HookSourceSpan,
} from '../../hooks/contract';
import { SourceInputError } from '../../project/source/failure';
import {
  PRIM_TYPES,
  escapeDouble,
  prepareHookSchemas,
  safeCsField,
  sortedTargets,
  toEnumMemberPascal,
  toPascalCase,
  type HookSchemaEmitOptions,
  type PreparedHookSchema,
} from '../hookSchemaBase';

interface UnityFloatContext {
  readonly schemaId: string;
  readonly fieldName: string;
  readonly role: string;
  readonly span: HookSourceSpan;
}

const csFloat = (value: number, context: UnityFloatContext): string => {
  if (!Number.isFinite(Math.fround(value))) {
    throw new SourceInputError({
      code: 'hooks.out-of-range',
      file: context.span.file,
      pointer: `${context.schemaId}.${context.fieldName} (${context.role})`,
      expected: 'a value representable as a finite Unity C# 32-bit float',
      actual: String(value),
      span: context.span,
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
  const fmt =
    type.kind === 'int'
      ? (n: number): string => String(Math.trunc(n))
      : (n: number, role: string): string =>
          csFloat(n, {
            schemaId,
            fieldName: field.name,
            role,
            span: field.span,
          });
  if (type.min !== undefined && type.max !== undefined) {
    return `[global::UnityEngine.Range(${fmt(type.min, 'min bound')}, ${fmt(type.max, 'max bound')})]`;
  }
  if (type.min !== undefined) return `[global::UnityEngine.Min(${fmt(type.min, 'min bound')})]`;
  if (type.max !== undefined) {
    if (type.kind === 'float') {
      csFloat(type.max, {
        schemaId,
        fieldName: field.name,
        role: 'max bound',
        span: field.span,
      });
    }
    return `/// <remarks>Max value: ${type.max}</remarks>`;
  }
  return null;
};

const csAstDefault = (
  value: HookAstValue,
  field: HookSchemaField,
  enumType: string,
  schemaId: string,
): string => {
  if (value.kind === 'string' || value.kind === 'ref') {
    return field.type.kind === 'union'
      ? `${enumType}.${toEnumMemberPascal(value.value)}`
      : `"${escapeDouble(value.value)}"`;
  }
  const defaultFloat = (n: number): string =>
    csFloat(n, {
      schemaId,
      fieldName: field.name,
      role: 'default value',
      span: value.span,
    });
  if (value.kind === 'number') {
    return field.type.kind === 'int' ? String(Math.trunc(value.value)) : defaultFloat(value.value);
  }
  if (value.kind === 'bool') return value.value ? 'true' : 'false';
  if (value.kind === 'vec2') {
    return `new global::UnityEngine.Vector2(${defaultFloat(value.value[0])}, ${defaultFloat(value.value[1])})`;
  }
  return `new global::UnityEngine.Vector3(${defaultFloat(value.value[0])}, ${defaultFloat(value.value[1])}, ${defaultFloat(value.value[2])})`;
};

const csDefaultLiteral = (
  value: HookAstValue | undefined,
  field: HookSchemaField,
  enumType: string,
  schemaId: string,
): string => {
  if (value !== undefined) return csAstDefault(value, field, enumType, schemaId);
  if (field.optional) return 'null';
  return field.type.kind === 'string' || field.type.kind === 'asset' ? '""' : '';
};

const emitCsEnum = (enumType: string, values: readonly string[]): readonly string[] => {
  const lines = [`    public enum ${enumType}`, '    {'];
  values.forEach((value, idx) => {
    lines.push(
      `        ${toEnumMemberPascal(value)} = ${idx}${idx + 1 < values.length ? ',' : ''}`,
    );
  });
  lines.push('    }');
  return lines;
};

const emitCsField = (
  field: HookSchemaField,
  typeName: string,
  schemaId: string,
): readonly string[] => {
  const lines: string[] = [];
  const enumType = `${typeName}${toPascalCase(field.name)}`;
  const attr = csRangeAttr(field.type, schemaId, field);
  if (attr) lines.push(`        ${attr}`);
  const baseType = field.type.kind === 'union' ? enumType : PRIM_TYPES[field.type.kind]!.cs;
  const isRef = field.type.kind === 'string' || field.type.kind === 'asset';
  const csType = field.optional && !isRef ? `${baseType}?` : baseType;
  const def = csDefaultLiteral(field.defaultValue, field, enumType, schemaId);
  lines.push(
    `        public ${csType} ${safeCsField(field.name)}${def.length > 0 ? ` = ${def}` : ''};`,
  );
  return lines;
};

const emitCsSchema = ({ schema, typeName, fields }: PreparedHookSchema): readonly string[] => {
  const lines: string[] = [];
  for (const field of fields) {
    if (field.type.kind === 'union') {
      lines.push(...emitCsEnum(`${typeName}${toPascalCase(field.name)}`, field.type.values), '');
    }
  }
  const targets = sortedTargets(schema.targets).join(', ');
  lines.push(
    `    /// <summary>Schema ${schema.id} (targets: ${targets || 'any'})</summary>`,
    '    [global::System.Serializable]',
    `    public sealed class ${typeName}`,
    '    {',
    `        public const string SchemaId = "${escapeDouble(schema.id)}";`,
  );
  for (const field of fields) lines.push(...emitCsField(field, typeName, schema.id));
  lines.push('    }');
  return lines;
};

/** Emit typed Unity C# hook schema classes inside `namespace Ashfox.Hooks`. */
export const emitUnityHookSchemas = (
  schemas: readonly HookSchemaDecl[],
  options?: HookSchemaEmitOptions,
): readonly string[] => {
  const prepared = prepareHookSchemas('unity', schemas, options);
  if (prepared.length === 0) return [];
  const ns = options?.namespace ?? 'Ashfox.Hooks';
  const lines = ['', `namespace ${ns}`, '{'];
  prepared.forEach((entry, idx) => {
    lines.push(...emitCsSchema(entry));
    if (idx + 1 < prepared.length) lines.push('');
  });
  lines.push('}');
  return lines;
};
