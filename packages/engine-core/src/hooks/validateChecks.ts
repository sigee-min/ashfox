import { declFailure, type DiagnosticDetails, choices } from '@ashfox/internal-contracts';
import {
  compareText,
  readDeclaration,
  type DeclarationExpression,
  type DeclSchema,
} from '@ashfox/internal-contracts';
import type { Vec2, Vec3 } from '../model/identity';
import { ASHFOX_UNITS, docsHint, suggestUnit } from '../project/source/suggest';
import type {
  HookAstValue,
  HookCompiledValue,
  HookDiagnostic,
  HookNumberUnit,
  HookParentRef,
  HookPropAssignment,
  HookSchemaDecl,
  HookSchemaField,
  HookSourceSpan,
  HookSourceUnit,
  HookTargetKind,
  HookValidationOptions,
} from './contract';
import { STD_SCHEMAS } from './stdSchemas';
import { convertHookNumber } from './units';

const ASSET_REF_IDENT_RE = /^[A-Za-z_][A-Za-z0-9_]*(?:\.[A-Za-z_][A-Za-z0-9_]*)*$/;
const ASSET_REF_PATH_RE = /^(?:\.\.?\/|[A-Za-z0-9_-]+\/)*[A-Za-z0-9_.-]+\.ashfox$/;
const ASSET_REF_URI_RE = /^[a-z][a-z0-9_]*:[a-z0-9_./-]+$/;
const MC_BLOCK_STATE_RE = /^[a-z0-9_]+:[a-z0-9_/]+(?:\[[a-z0-9_=,]+\])?$/;
const MC_BLOCK_TEMPLATE_RE = /^[a-z0-9_]+:[a-z0-9_/]+(?:\[[a-z0-9_=,${}]+\])?$/;

export interface ValidationContext {
  readonly unit: HookSourceUnit;
  readonly options: HookValidationOptions;
  readonly schemas: Map<string, HookSchemaDecl>;
  readonly importAliases: Set<string>;
  readonly diagnostics: HookDiagnostic[];
}

export const pushDiag = (
  ctx: ValidationContext,
  code: string,
  message: string,
  span: HookSourceSpan,
  token: string,
  hint = docsHint('hooks'),
  details?: DiagnosticDetails,
): void => {
  const issue = declFailure(code, message, span, details);
  const {
    file,
    start: { line, column },
  } = span;
  ctx.diagnostics.push(Object.freeze({ ...issue, hint, file, line, column, token, span }));
};

export const isValidAssetReference = (raw: string): boolean => {
  if (!raw || /\s/.test(raw)) return false;
  if (raw.includes('..') && !ASSET_REF_PATH_RE.test(raw)) return false;
  return ASSET_REF_IDENT_RE.test(raw) || ASSET_REF_PATH_RE.test(raw) || ASSET_REF_URI_RE.test(raw);
};

export const isValidMcBlockState = (raw: string): boolean => MC_BLOCK_STATE_RE.test(raw);
export const isValidMcBlockTemplate = (raw: string): boolean => MC_BLOCK_TEMPLATE_RE.test(raw);

const checkAssetValue = (ctx: ValidationContext, val: HookAstValue, propName: string): boolean => {
  if (val.kind !== 'ref' && val.kind !== 'string') {
    pushDiag(
      ctx,
      'hooks.invalid-property-type',
      `Property "${propName}" must be an asset.`,
      val.span,
      propName,
    );
    return false;
  }
  if (!isValidAssetReference(val.value)) {
    pushDiag(
      ctx,
      'hooks.invalid-asset-ref',
      `Invalid asset ref "${val.value}".`,
      val.span,
      val.value,
    );
    return false;
  }
  if (val.kind === 'ref' && ctx.unit.imports.length > 0 && ctx.options.importedUnits) {
    const head = val.value.split('.')[0]!;
    if (!ctx.importAliases.has(head)) {
      pushDiag(
        ctx,
        'hooks.unknown-asset-import',
        `Asset ref "${val.value}" is not imported.`,
        val.span,
        val.value,
      );
      return false;
    }
  }
  return true;
};

const pushInvalidUnit = (
  ctx: ValidationContext,
  field: HookSchemaField,
  got: HookNumberUnit,
  span: HookSourceSpan,
): undefined => {
  const suggested = suggestUnit(got, [field.unit!, ...ASHFOX_UNITS]);
  const msg = `Property "${field.name}" expects unit ${field.unit}, got ${got}.`;
  pushDiag(ctx, 'hooks.invalid-property-unit', msg, span, field.name, undefined, {
    actual: got,
    expected: { type: 'unit', unit: field.unit },
    ...(suggested && { suggestions: [suggested] }),
  });
  return undefined;
};

const resolveVectorValue = (
  ctx: ValidationContext,
  field: HookSchemaField,
  val: Extract<HookAstValue, { kind: 'vec2' | 'vec3' }>,
): Vec2 | Vec3 | undefined => {
  if (!field.unit) return val.value;
  const converted: number[] = [];
  for (const component of val.value) {
    const next = convertHookNumber(component, val.unit, field.unit);
    if (next === undefined) return pushInvalidUnit(ctx, field, val.unit, val.span);
    converted.push(next);
  }
  return val.kind === 'vec2'
    ? Object.freeze([converted[0]!, converted[1]!] as const)
    : Object.freeze([converted[0]!, converted[1]!, converted[2]!] as const);
};

const hookInput = (
  ctx: ValidationContext,
  field: HookSchemaField | undefined,
  val: HookAstValue,
): DeclarationExpression => {
  const { span } = val;
  if (val.kind === 'number') {
    const value = field?.unit
      ? convertHookNumber(val.raw ?? val.value, val.unit, field.unit)
      : val.value;
    if (value === undefined && field) pushInvalidUnit(ctx, field, val.unit, span);
    return { kind: 'scalar', value: value ?? val.value, span };
  }
  if (val.kind === 'vec2' || val.kind === 'vec3') {
    const parts = field ? resolveVectorValue(ctx, field, val) : val.value;
    return {
      kind: 'tuple',
      elements: (parts ?? val.value).map((value) => ({ kind: 'scalar', value, span })),
      span,
    };
  }

  if (val.kind === 'bool') return { kind: 'boolean', value: val.value, span };
  return { kind: val.kind === 'ref' ? 'path' : 'string', value: val.value, span };
};

type Issue = ReturnType<typeof readDeclaration>['diagnostics'][number];
const reportField = (
  ctx: ValidationContext,
  d: Issue,
  prop: HookPropAssignment | undefined,
  span: HookSourceSpan,
) => {
  const name = d.actual ?? '';
  if (d.expected?.type === 'unique field')
    return pushDiag(
      ctx,
      'hooks.duplicate-property',
      `Duplicate property "${name}".`,
      prop?.span ?? span,
      name,
      undefined,
      d,
    );
  if (d.expected?.fields) {
    if (!prop) {
      const key = d.expected.fields[0]!;
      return pushDiag(
        ctx,
        'hooks.missing-required-property',
        `Missing required property "${key}".`,
        span,
        key,
        undefined,
        d,
      );
    }
    return pushDiag(
      ctx,
      'hooks.unknown-property',
      `Unknown property "${name}".`,
      prop?.span ?? span,
      name,
      undefined,
      d,
    );
  }
  if (prop) reportValue(ctx, d, prop);
};
const reportValue = (ctx: ValidationContext, d: Issue, prop: HookPropAssignment) => {
  const name = d.actual ?? '';
  const { value } = prop;
  if (d.expected?.type === 'union' && value.kind === 'ref') {
    const values = d.expected.allowed ?? [];
    return pushDiag(
      ctx,
      'hooks.invalid-union-value',
      `Property "${prop.name}" value "${value.value}" is not in enum(${values.join(', ')}).`,
      value.span,
      value.value,
      undefined,
      d,
    );
  }
  const bounds = d.expected?.range;
  const outside =
    bounds &&
    value.kind === 'number' &&
    Number.isFinite(Number(name)) &&
    (Number(name) < bounds[0] || Number(name) > bounds[1]);
  pushDiag(
    ctx,
    outside ? 'hooks.out-of-range' : 'hooks.invalid-property-type',
    `Property "${prop.name}": ${d.message}`,
    value.span,
    prop.name,
    undefined,
    d,
  );
};

const hookValues = (
  ctx: ValidationContext,
  id: string,
  fields: readonly HookSchemaField[],
  props: readonly HookPropAssignment[],
  span: HookSourceSpan,
) => {
  const byName = new Map(fields.map((f) => [f.name, f]));
  const schema: DeclSchema = {
    id,
    since: 1,
    doc: 'hooks',
    fields: Object.fromEntries(
      fields.map((f) => [
        f.name,
        {
          type: f.type,
          optional: f.optional,
          doc: f.name,
          ...(f.defaultValue ? { default: f.defaultValue.value } : {}),
        },
      ]),
    ),
  };
  // Generated hooks can share offsets. Each assignment needs its own diagnostic identity.
  const bySpan = new Map<Issue['span'], HookPropAssignment>();
  const before = ctx.diagnostics.length;
  const entries = props.map((prop) => {
    if (
      byName.get(prop.name)?.type.kind === 'asset' &&
      (prop.value.kind === 'ref' || prop.value.kind === 'string')
    )
      checkAssetValue(ctx, prop.value, prop.name);
    const span = { ...prop.span };
    const value = {
      ...hookInput(ctx, byName.get(prop.name), prop.value),
      span: { ...prop.value.span },
    };
    bySpan.set(span, prop);
    bySpan.set(value.span, prop);
    return { key: prop.name, span, value };
  });
  const result = readDeclaration(
    schema,
    { entries, span },
    { schemas: {}, imports: ctx.importAliases },
  );
  for (const d of result.diagnostics) reportField(ctx, d, bySpan.get(d.span), span);
  return (ctx.diagnostics.length === before ? result.value : {}) as Readonly<
    Record<string, HookCompiledValue>
  >;
};

const validateSchemaDecl = (ctx: ValidationContext, schema: HookSchemaDecl): void => {
  if (schema.mcBlock !== undefined && !isValidMcBlockTemplate(schema.mcBlock)) {
    pushDiag(
      ctx,
      'hooks.invalid-mc-block',
      `Invalid schema Minecraft template "${schema.mcBlock}".`,
      schema.span,
      schema.mcBlock,
    );
  }
  const seenFields = new Set<string>();
  for (const field of schema.fields) {
    if (seenFields.has(field.name)) {
      pushDiag(
        ctx,
        'hooks.duplicate-field',
        `Duplicate field "${field.name}".`,
        field.span,
        field.name,
      );
    }
    seenFields.add(field.name);
    if (
      (field.type.kind === 'int' || field.type.kind === 'float') &&
      field.type.min !== undefined &&
      field.type.max !== undefined &&
      field.type.min > field.type.max
    ) {
      pushDiag(
        ctx,
        'hooks.invalid-schema-range',
        `Invalid range on "${field.name}".`,
        field.span,
        field.name,
      );
    }
    if (
      field.type.kind === 'union' &&
      new Set(field.type.values).size !== field.type.values.length
    ) {
      pushDiag(
        ctx,
        'hooks.invalid-schema-union',
        `Duplicate union literal in "${field.name}".`,
        field.span,
        field.name,
      );
    }
    if (field.defaultValue !== undefined)
      hookValues(
        ctx,
        schema.id,
        [field],
        [{ name: field.name, value: field.defaultValue, span: field.span }],
        field.span,
      );
  }
};

const checkImportCycles = (ctx: ValidationContext): void => {
  const units = ctx.options.importedUnits;
  if (!units) return;
  const visiting = new Set<string>();
  const visited = new Set<string>();
  const visit = (path: string, unit: HookSourceUnit): void => {
    if (visited.has(path)) return;
    visiting.add(path);
    for (const imp of unit.imports) {
      if (visiting.has(imp.path)) {
        pushDiag(
          ctx,
          'hooks.import-cycle',
          `Import cycle involving "${imp.path}".`,
          imp.span,
          imp.path,
        );
        continue;
      }
      const next = units[imp.path];
      if (next && !visited.has(imp.path)) visit(imp.path, next);
    }
    visiting.delete(path);
    visited.add(path);
  };
  visit(ctx.unit.file, ctx.unit);
};

const registerImportedSchemas = (ctx: ValidationContext): void => {
  const validated = new Set<HookSchemaDecl>();
  for (const imp of ctx.unit.imports) {
    if (ctx.importAliases.has(imp.alias)) {
      pushDiag(
        ctx,
        'hooks.duplicate-import',
        `Duplicate import alias "${imp.alias}".`,
        imp.span,
        imp.alias,
      );
    }
    ctx.importAliases.add(imp.alias);
    const imported = ctx.options.importedUnits?.[imp.path];
    if (!imported) continue;
    for (const schema of imported.schemas) {
      if (!schema.exported) continue;
      if (!validated.has(schema)) {
        validated.add(schema);
        validateSchemaDecl(ctx, schema);
      }
      ctx.schemas.set(schema.id, schema);
      ctx.schemas.set(`${imp.alias}.${schema.name}`, schema);
    }
  }
};

export const registerSchemas = (ctx: ValidationContext): void => {
  if (ctx.options.includeStdSchemas !== false) {
    for (const s of STD_SCHEMAS) ctx.schemas.set(s.id, s);
  }
  for (const s of ctx.options.schemas ?? []) ctx.schemas.set(s.id, s);
  registerImportedSchemas(ctx);
  checkImportCycles(ctx);
  for (const schema of ctx.unit.schemas) {
    if (ctx.schemas.has(schema.id)) {
      pushDiag(
        ctx,
        'hooks.duplicate-schema',
        `Duplicate schema "${schema.id}".`,
        schema.span,
        schema.id,
      );
    }
    validateSchemaDecl(ctx, schema);
    ctx.schemas.set(schema.id, schema);
  }
};

export const checkParentValid = (
  ctx: ValidationContext,
  parent: HookParentRef | undefined,
  hookId: string,
  span: HookSourceSpan,
): void => {
  if (!parent || parent.kind === 'root') return;
  if (parent.id === hookId) {
    pushDiag(ctx, 'hooks.parent-cycle', `Hook "${hookId}" cannot parent itself.`, span, parent.id);
  }
  const valid = ctx.options.validParentIds;
  if (!valid) return;
  const listMap: Partial<Record<HookParentRef['kind'], readonly string[] | undefined>> = {
    bone: valid.bones,
    room: valid.rooms,
    floor: valid.floors,
    surface: valid.surfaces,
  };
  const allowed = listMap[parent.kind];
  if (allowed && !allowed.includes(parent.id)) {
    pushDiag(
      ctx,
      'hooks.unknown-parent',
      `Unknown ${parent.kind} parent "${parent.id}".`,
      span,
      parent.id,
    );
  }
};

export const compilePropsAgainstSchema = (
  ctx: ValidationContext,
  schemaId: string,
  targetKind: HookTargetKind,
  assignments: readonly HookPropAssignment[],
  span: HookSourceSpan,
): {
  readonly canonicalSchema: string;
  readonly schemaMcBlock?: string;
  readonly props: Readonly<Record<string, HookCompiledValue>>;
} => {
  const schema = ctx.schemas.get(schemaId);
  if (!schema) {
    const msg = `Unknown hook schema "${schemaId}".`;
    pushDiag(
      ctx,
      'hooks.unknown-schema',
      msg,
      span,
      schemaId,
      undefined,
      choices(schemaId, ctx.schemas.keys(), 'schema'),
    );
    return { canonicalSchema: schemaId, props: Object.freeze({}) };
  }
  if (!schema.targets.includes(targetKind)) {
    pushDiag(
      ctx,
      'hooks.schema-target-mismatch',
      `Schema "${schema.id}" cannot be used on ${targetKind}.`,
      span,
      schemaId,
    );
  }
  const raw = hookValues(ctx, schema.id, schema.fields, assignments, span);
  const sorted = Object.fromEntries(Object.entries(raw).sort(([a], [b]) => compareText(a, b)));
  return {
    canonicalSchema: schema.id,
    ...(schema.mcBlock !== undefined ? { schemaMcBlock: schema.mcBlock } : {}),
    props: Object.freeze(sorted),
  };
};
