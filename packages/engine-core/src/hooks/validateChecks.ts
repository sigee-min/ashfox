import { validAuthoredLayer } from '../../../library/sdk/spec/regionalIndex';
import {
  choices,
  compareText,
  readDeclaration,
  type DeclarationExpression,
  type DeclSchema,
  type DiagnosticDetails,
} from '@ashfox/internal-contracts';
import type { Vec2, Vec3 } from '../model/identity';
import { ASHFOX_UNITS, docsHint, suggestUnit } from '../project/source/suggest';
import {
  createHookDiagnostic,
  type HookAstValue,
  type HookCompiledValue,
  type HookDiagnostic,
  type HookFieldType,
  type HookNumberUnit,
  type HookParentRef,
  type HookPropAssignment,
  type HookSchemaDecl,
  type HookSchemaField,
  type HookSourceSpan,
  type HookSourceUnit,
  type HookTargetKind,
  type HookValidationOptions,
} from './contract';
import { interiorKinds } from '../project/structure/interiorKinds';
import { CARDINAL_FACINGS } from '../project/structure/facings';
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
  ctx.diagnostics.push(
    createHookDiagnostic(code, message, span, token, {
      hint,
      ...(details !== undefined ? { details } : {}),
    }),
  );
};

const isValidAssetReference = (raw: string): boolean => {
  if (!raw || /\s/.test(raw)) return false;
  if (raw.includes('..') && !ASSET_REF_PATH_RE.test(raw)) return false;
  return ASSET_REF_IDENT_RE.test(raw) || ASSET_REF_PATH_RE.test(raw) || ASSET_REF_URI_RE.test(raw);
};

export const isValidMcBlockState = (raw: string): boolean => MC_BLOCK_STATE_RE.test(raw);
const isValidMcBlockTemplate = (raw: string): boolean => MC_BLOCK_TEMPLATE_RE.test(raw);

const checkAssetValue = (
  ctx: ValidationContext,
  val: Extract<HookAstValue, { kind: 'ref' | 'string' }>,
): void => {
  if (!isValidAssetReference(val.value)) {
    pushDiag(
      ctx,
      'hooks.invalid-asset-ref',
      `Invalid asset ref "${val.value}".`,
      val.span,
      val.value,
    );
    return;
  }
  if (val.kind === 'ref' && ctx.options.importedUnits) {
    const head = val.value.split('.')[0]!;
    if (!ctx.importAliases.has(head)) {
      pushDiag(
        ctx,
        'hooks.unknown-asset-import',
        `Asset ref "${val.value}" is not imported.`,
        val.span,
        val.value,
      );
    }
  }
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
      prop.span,
      name,
      undefined,
      d,
    );
  }
  if (!prop) return;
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
      checkAssetValue(ctx, prop.value);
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

function capabilityField(ctx: ValidationContext, schema: HookSchemaDecl) {
  return (key: string, kind: HookFieldType['kind'], unit?: HookNumberUnit, optional = false) => {
    const field = schema.fields.find((f) => f.name === key);
    if (
      !field ||
      field.type.kind !== kind ||
      field.unit !== unit ||
      (!optional && field.optional && !field.defaultValue)
    )
      pushDiag(
        ctx,
        'hooks.invalid-capability',
        'Expected ' + (optional ? '' : 'required ') + (unit ?? kind) + ' field ' + key,
        field?.span ?? schema.span,
        key,
      );
  };
}

function validateCapability(ctx: ValidationContext, schema: HookSchemaDecl) {
  const cap = schema.capability;
  if (!cap) return;
  const check = capabilityField(ctx, schema);
  const target = cap.kind === 'hit_region' ? 'volume' : 'anchor';
  if (schema.targets.length !== 1 || schema.targets[0] !== target)
    pushDiag(
      ctx,
      'hooks.schema-target-mismatch',
      'Expected capability target ' + target,
      schema.span,
      schema.id,
    );
  if (cap.kind === 'hit_region') return check(cap.multiplier, 'float');
  if (cap.kind === 'ownership') {
    check(cap.initial, 'bool');
    check(cap.color, 'string');
    check(cap.intensity, 'float');
    check(cap.radius, 'float');
    check(cap.emits, 'string', undefined, true);
    check(cap.exclude, 'string', undefined, true);
    check(cap.emission, 'union', undefined, true);
    const type = schema.fields.find((f) => f.name === cap.emission)?.type;
    const allowed: readonly string[] = interiorKinds.emission;
    const names = [
      cap.color,
      cap.initial,
      cap.intensity,
      cap.radius,
      cap.emits,
      cap.exclude,
      cap.emission,
    ];
    if (
      new Set(names).size !== names.length ||
      (type?.kind === 'union' && type.values.some((v) => !allowed.includes(v)))
    )
      pushDiag(
        ctx,
        'hooks.invalid-capability',
        'Expected distinct ownership fields and declared emission kinds.',
        schema.span,
        schema.id,
      );
    return;
  }
  if (cap.kind === 'entry') {
    const type = schema.fields.find((f) => f.name === cap.wall)?.type;
    if (
      type?.kind !== 'union' ||
      type.values.length !== CARDINAL_FACINGS.length ||
      !CARDINAL_FACINGS.every((d) => type.values.includes(d))
    )
      pushDiag(
        ctx,
        'hooks.invalid-capability',
        'Entry wall requires the four cardinal directions.',
        schema.span,
        cap.wall,
      );
    return;
  }
  if (cap.kind === 'seat') {
    check(cap.pose, 'union');
    const type = schema.fields.find((f) => f.name === cap.pose)?.type;
    if (type?.kind === 'union' && !type.profiles)
      pushDiag(
        ctx,
        'hooks.invalid-capability',
        'Seat pose must reference a profile field.',
        schema.span,
        cap.pose,
      );
    return;
  }
  check(cap.target, 'string');
  if (cap.kind === 'hinge') check(cap.swing, 'float', 'degree');
  else check(cap.travel, 'float', 'block');
}

const validateSchemaDecl = (ctx: ValidationContext, schema: HookSchemaDecl): void => {
  if (schema.targets.includes('volume')) {
    const layer = schema.fields.find((f) => f.name === 'collision_layer');
    if (
      layer &&
      (layer.type.kind !== 'union' ||
        layer.type.values.some((authored) => !validAuthoredLayer(authored)))
    )
      pushDiag(
        ctx,
        'hooks.invalid-schema-union',
        'collision_layer must enumerate authored layer names distinct from built-ins.',
        layer.span,
        layer.name,
      );
  }
  if (schema.mcBlock !== undefined && !isValidMcBlockTemplate(schema.mcBlock)) {
    pushDiag(
      ctx,
      'hooks.invalid-mc-block',
      `Invalid schema Minecraft template "${schema.mcBlock}".`,
      schema.span,
      schema.mcBlock,
    );
  }
  validateCapability(ctx, schema);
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
        validateSchemaDecl(
          { ...ctx, unit: imported, importAliases: new Set(imported.imports.map((i) => i.alias)) },
          schema,
        );
      }
      for (const id of new Set([schema.id, `${imp.alias}.${schema.name}`])) {
        const prev = ctx.schemas.get(id);
        if (prev && prev !== schema)
          pushDiag(ctx, 'hooks.duplicate-schema', 'Ambiguous schema ' + id, imp.span, id);
        ctx.schemas.set(id, schema);
      }
    }
  }
};

export const registerSchemas = (ctx: ValidationContext): void => {
  for (const s of STD_SCHEMAS) ctx.schemas.set(s.id, s);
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
  readonly schema?: HookSchemaDecl;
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
    schema,
    ...(schema.mcBlock !== undefined ? { schemaMcBlock: schema.mcBlock } : {}),
    props: Object.freeze(sorted),
  };
};
