import type {
  HookAstValue,
  HookFieldType,
  HookSchemaDecl,
  HookSchemaField,
} from '../../hooks/contract';
import {
  PRIM_TYPES,
  escapeSingle,
  schemaTypeName,
  sortedFields,
  sortedSchemas,
  sortedTargets,
  uniqueUnionValues,
  type HookSchemaEmitOptions,
} from '../hookSchemaBase';

const formatTsDefault = (value: HookAstValue): string => {
  if (value.kind === 'string' || value.kind === 'ref') return `'${escapeSingle(value.value)}'`;
  if (value.kind === 'vec2') return `[${value.value[0]}, ${value.value[1]}]`;
  if (value.kind === 'vec3') return `[${value.value[0]}, ${value.value[1]}, ${value.value[2]}]`;
  return String(value.value);
};

const tsFieldType = (type: HookFieldType): string => {
  if (type.kind !== 'union') return PRIM_TYPES[type.kind]!.ts;
  const literals = uniqueUnionValues(type.values).map((v) => `'${escapeSingle(v)}'`);
  return literals.length > 0 ? literals.join(' | ') : 'never';
};

const tsFieldMeta = (field: HookSchemaField): string | null => {
  const notes: string[] = [];
  if (
    (field.type.kind === 'int' || field.type.kind === 'float') &&
    (field.type.min !== undefined || field.type.max !== undefined)
  ) {
    notes.push(
      `@range ${field.type.kind}[${field.type.min ?? '-Infinity'}, ${field.type.max ?? 'Infinity'}]`,
    );
  }
  if (field.defaultValue !== undefined) {
    notes.push(`@default ${formatTsDefault(field.defaultValue)}`);
  }
  return notes.length > 0 ? `  /** ${notes.join(' ')} */` : null;
};

const emitTsSchema = (
  schema: HookSchemaDecl,
  options?: HookSchemaEmitOptions,
): readonly string[] => {
  const typeName = schemaTypeName(schema, options);
  const targets = sortedTargets(schema.targets).join(' | ');
  const lines = [
    `/** Schema \`${schema.id}\` (${targets || 'any'}) */`,
    `export interface ${typeName} {`,
  ];
  for (const field of sortedFields(schema.fields)) {
    const meta = tsFieldMeta(field);
    if (meta) lines.push(meta);
    lines.push(`  readonly ${field.name}${field.optional ? '?' : ''}: ${tsFieldType(field.type)};`);
  }
  lines.push('}');
  return lines;
};

/** Emit typed TypeScript interfaces, `AshfoxHookSchemaMap`, and runtime `getHooks` for Three.js SDK. */
export const emitThreeHookSchemas = (
  schemas: readonly HookSchemaDecl[],
  options?: HookSchemaEmitOptions,
): string => {
  const ordered = sortedSchemas(schemas);
  const lines: string[] = [
    "export type AshfoxHookTarget = 'anchor' | 'volume' | 'cue' | 'meta';",
    'export type AshfoxVec2 = readonly [number, number];',
    'export type AshfoxVec3 = readonly [number, number, number];',
    'export type AshfoxAssetRef = string;',
  ];
  for (const schema of ordered) lines.push('', ...emitTsSchema(schema, options));
  lines.push('', 'export interface AshfoxHookSchemaMap {');
  for (const schema of ordered) {
    lines.push(`  readonly '${escapeSingle(schema.id)}': ${schemaTypeName(schema, options)};`);
  }
  lines.push(
    '}',
    'export type AshfoxHookSchemaId = keyof AshfoxHookSchemaMap;',
    'export function getHooks<K extends AshfoxHookSchemaId>(',
    '  entries: readonly { readonly schema: string; readonly props: unknown }[],',
    '  schemaId: K,',
    '): readonly AshfoxHookSchemaMap[K][] {',
    '  return entries',
    '    .filter((entry) => entry.schema === schemaId)',
    '    .map((entry) => entry.props as AshfoxHookSchemaMap[K]);',
    '}',
  );
  return lines.join('\n');
};
