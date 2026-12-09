import assert from 'node:assert/strict';
import type { HookSchemaDecl, HookSchemaField } from '../../src/hooks/contract';
import { parseHooksSource } from '../../src/hooks/parse';
import { SourceInputError } from '../../src/project/source/failure';
import { emitGodotHookSchemas } from '../../src/sdk/godot/hookSchemas';
import type { HookSchemaEmitOptions } from '../../src/sdk/hookSchemaBase';
import { generateAllRuntimeSdks } from '../../src/sdk/index';
import { emitThreeHookSchemas } from '../../src/sdk/three/hookSchemas';
import { emitUnityHookSchemas } from '../../src/sdk/unity/hookSchemas';

const SPAN = {
  file: 'hooks/items.ashfox',
  start: { offset: 0, line: 2, column: 1 },
  end: { offset: 12, line: 2, column: 13 },
} as const;

const parseModuleSchemas = (
  body: string,
  file = 'hooks/items.ashfox',
): readonly HookSchemaDecl[] => {
  const parsed = parseHooksSource(`ashfox 1\nmodule items {\n${body}\n}\n`, file);
  assert.deepEqual(parsed.diagnostics, []);
  return parsed.unit.schemas;
};

const makeSchema = (
  namespace: string,
  name: string,
  fields: readonly HookSchemaField[],
  file = 'hooks/synthetic.ashfox',
): HookSchemaDecl => ({
  id: namespace.length > 0 ? `${namespace}.${name}` : name,
  namespace,
  name,
  targets: ['anchor'],
  fields,
  exported: true,
  inline: false,
  span: { ...SPAN, file },
});

const makeUnionField = (
  name: string,
  values: readonly string[],
  file = 'hooks/synthetic.ashfox',
): HookSchemaField => ({
  name,
  type: { kind: 'union', values },
  optional: false,
  span: { ...SPAN, file },
});

const makeStringField = (name: string, file = 'hooks/synthetic.ashfox'): HookSchemaField => ({
  name,
  type: { kind: 'string' },
  optional: false,
  span: { ...SPAN, file },
});

const EMITTERS = [
  ['three', emitThreeHookSchemas],
  ['unity', emitUnityHookSchemas],
  ['godot', emitGodotHookSchemas],
] as const;

const assertAllEmittersReject = (
  label: string,
  schemas: readonly HookSchemaDecl[],
  expectedPattern: RegExp,
  options?: HookSchemaEmitOptions,
): string => {
  let firstMessage = '';
  for (const [engine, emit] of EMITTERS) {
    assert.throws(
      () => emit(schemas, options),
      (error: unknown) => {
        assert.ok(
          error instanceof SourceInputError,
          `${label} (${engine}) throws SourceInputError`,
        );
        const diag = error.diagnostics[0]!;
        assert.equal(
          diag.code,
          'hooks.identifier-collision',
          `${label} (${engine}) diagnostic code`,
        );
        assert.ok(diag.file.length > 0, `${label} (${engine}) carries source file`);
        assert.ok(diag.hint && diag.hint.length > 0, `${label} (${engine}) carries hint`);
        assert.match(diag.message, expectedPattern, `${label} (${engine}) message`);
        if (firstMessage === '') firstMessage = diag.message;
        else
          assert.equal(diag.message, firstMessage, `${label} (${engine}) matches across engines`);
        return true;
      },
      `${label} (${engine}) must reject colliding identifiers`,
    );
  }
  return firstMessage;
};

// 1. Underscore vs camelCase schema IDs collide deterministically across all three engines.
{
  const schemas = parseModuleSchemas(`
    export schema item_type : anchor { field first : string; }
    export schema itemType : anchor { field second : string; }
  `);
  const forwardMsg = assertAllEmittersReject(
    'schema underscore vs camelCase',
    schemas,
    /ItemsItemType.*collides with schema "items\.itemType"/,
  );
  const reversedMsg = assertAllEmittersReject(
    'schema underscore vs camelCase (reversed)',
    [...schemas].reverse(),
    /ItemsItemType/,
  );
  assert.equal(reversedMsg, forwardMsg);

  assert.throws(
    () => generateAllRuntimeSdks(undefined, { hookSchemas: schemas }),
    (error: unknown) =>
      error instanceof SourceInputError &&
      error.diagnostics[0]!.code === 'hooks.identifier-collision',
  );
}

// 2. Case-only, namespace-boundary, includeNamespaceInType=false, and reserved SDK type collisions.
{
  const caseOnly = parseModuleSchemas(`
    export schema Door : anchor { field a : string; }
    export schema door : anchor { field b : string; }
  `);
  assertAllEmittersReject('schema case-only', caseOnly, /ItemsDoor/);

  const boundary = [
    makeSchema('foo_bar', 'baz', [makeStringField('a')]),
    makeSchema('foo', 'bar_baz', [makeStringField('b')]),
  ];
  assertAllEmittersReject('schema namespace boundary', boundary, /FooBarBaz/);

  const strippedNs = [
    makeSchema('alpha', 'door', [makeStringField('a')]),
    makeSchema('beta', 'door', [makeStringField('b')]),
  ];
  assertAllEmittersReject('schema stripped namespace', strippedNs, /"Door"/, {
    includeNamespaceInType: false,
  });

  const reservedType = [makeSchema('', 'ashfox_hook_schema_map', [makeStringField('a')])];
  assertAllEmittersReject('reserved SDK type', reservedType, /AshfoxHookSchemaMap/);
}

// 3. Union enum type collisions (same schema, cross-schema class, cross-schema enum, field clash).
{
  const sameSchemaEnums = parseModuleSchemas(`
    export schema loot : anchor {
      field item_kind : enum(alpha, beta);
      field itemKind : enum(gamma, delta);
    }
  `);
  assertAllEmittersReject('same-schema union enum type', sameSchemaEnums, /"ItemKind"/);

  const enumVsSchema = parseModuleSchemas(`
    export schema door : anchor { field state : enum(open, closed); }
    export schema door_state : anchor { field locked : bool; }
  `);
  assertAllEmittersReject(
    'union enum vs schema type',
    enumVsSchema,
    /ItemsDoorState.*collides with schema "items\.door_state"/,
  );

  const enumVsEnum = parseModuleSchemas(`
    export schema door : anchor { field open_state : enum(a, b); }
    export schema door_open : anchor { field state : enum(c, d); }
  `);
  assertAllEmittersReject(
    'union enum vs other schema union enum',
    enumVsEnum,
    /ItemsDoorOpenState.*collides with union field "items\.door\.open_state"/,
  );

  const enumVsField = parseModuleSchemas(`
    export schema gadget : anchor {
      field Kind : string;
      field kind : enum(alpha, beta);
    }
  `);
  assertAllEmittersReject('union enum vs field identifier', enumVsField, /"Kind"/);
}

// 4. Union enum member collisions (underscore/camelCase, case, numeric prefix, duplicate, fallback).
{
  const camelSnake = parseModuleSchemas(`
    export schema item : anchor { field mode : enum(foo_bar, fooBar); }
  `);
  assertAllEmittersReject('enum member underscore vs camelCase', camelSnake, /"FooBar"/);

  const caseOnly = parseModuleSchemas(`
    export schema item : anchor { field mode : enum(open, OPEN); }
  `);
  assertAllEmittersReject('enum member case-only', caseOnly, /"Open"/);

  const csNumericPrefix = [makeSchema('ns', 'item', [makeUnionField('tier', ['1', 'value_1'])])];
  assertAllEmittersReject('enum member C# numeric prefix', csNumericPrefix, /"Value1"/);

  const gdNumericPrefix = [makeSchema('ns', 'item', [makeUnionField('tier', ['1', 'v_1'])])];
  assertAllEmittersReject('enum member GDScript numeric prefix', gdNumericPrefix, /"V_1"/);

  const duplicateRaw = [makeSchema('ns', 'item', [makeUnionField('tier', ['alpha', 'alpha'])])];
  assertAllEmittersReject('enum member duplicate raw', duplicateRaw, /"Alpha"/);

  const symbolFallback = [makeSchema('ns', 'item', [makeUnionField('tier', ['___', '---'])])];
  assertAllEmittersReject('enum member fallback', symbolFallback, /"Hook"/);
}

// 5. Escaped keyword field collisions and reserved generated class constant collisions.
{
  const gdKeywordClash = parseModuleSchemas(`
    export schema rule : anchor {
      field match : string;
      field match_ : string;
    }
  `);
  assertAllEmittersReject('GDScript keyword escape collision', gdKeywordClash, /"match_"/);

  const csConstClash = parseModuleSchemas(`
    export schema meta : anchor { field SchemaId : string; }
  `);
  assertAllEmittersReject('C# SchemaId constant collision', csConstClash, /"SchemaId"/);

  const gdConstClash = parseModuleSchemas(`
    export schema meta : anchor { field SCHEMA_ID : string; }
  `);
  assertAllEmittersReject('GDScript SCHEMA_ID constant collision', gdConstClash, /"SCHEMA_ID"/);
}

// 6. Prototype-key safety: distinct Object.prototype property names succeed; colliding ones fail.
{
  const protoSafe = [
    makeSchema('ns', 'constructor', [
      makeUnionField('toString', ['constructor', 'valueOf', '__proto__']),
    ]),
    makeSchema('ns', 'toString', [makeStringField('hasOwnProperty')]),
  ];
  const sdks = generateAllRuntimeSdks(undefined, { hookSchemas: protoSafe });
  assert.match(sdks.three[0]!.content, /export interface NsConstructor/);
  assert.match(sdks.three[0]!.content, /export interface NsToString/);

  const protoCollidingSchema = [
    makeSchema('ns', 'to_string', [makeStringField('a')]),
    makeSchema('ns', 'toString', [makeStringField('b')]),
  ];
  assertAllEmittersReject('prototype-key schema collision', protoCollidingSchema, /NsToString/);

  const protoCollidingEnum = [
    makeSchema('ns', 'item', [makeUnionField('kind', ['to_string', 'toString'])]),
  ];
  assertAllEmittersReject('prototype-key enum collision', protoCollidingEnum, /"ToString"/);
}
