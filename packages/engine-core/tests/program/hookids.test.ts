import assert from 'node:assert/strict';
import type { HookSchemaDecl, HookSchemaField } from '../../src/hooks/contract';
import { parseHooksSource } from '../../src/hooks/parse';
import { SourceInputError } from '../../src/project/source/failure';
import { emitGodotHookSchemas } from '../../src/sdk/godot/hookSchemas';
import type { HookSchemaEmitOptions } from '../../src/sdk/hookSchemaBase';
import { generateAllRuntimeSdks, generateRuntimeSdk, type SdkTarget } from '../../src/sdk/index';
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

const EMITTERS = {
  three: emitThreeHookSchemas,
  unity: emitUnityHookSchemas,
  godot: emitGodotHookSchemas,
} as const;

const assertCollisionError = (
  label: string,
  fn: () => unknown,
  expectedPattern: RegExp,
): string => {
  let message = '';
  assert.throws(
    fn,
    (error: unknown) => {
      assert.ok(error instanceof SourceInputError, `${label} throws SourceInputError`);
      const diag = error.diagnostics[0]!;
      assert.equal(diag.code, 'hooks.identifier-collision', `${label} diagnostic code`);
      assert.ok(diag.file.length > 0, `${label} carries source file`);
      assert.ok(diag.hint && diag.hint.length > 0, `${label} carries hint`);
      assert.match(diag.message, expectedPattern, `${label} message`);
      message = diag.message;
      return true;
    },
    `${label} must reject colliding identifiers`,
  );
  return message;
};

const assertTargetRejects = (
  target: SdkTarget,
  label: string,
  schemas: readonly HookSchemaDecl[],
  expectedPattern: RegExp,
  options?: HookSchemaEmitOptions,
): string =>
  assertCollisionError(
    `${label} (${target})`,
    () => EMITTERS[target](schemas, options),
    expectedPattern,
  );

const assertAllEmittersReject = (
  label: string,
  schemas: readonly HookSchemaDecl[],
  expectedPattern: RegExp,
  options?: HookSchemaEmitOptions,
): string => {
  let firstMessage = '';
  for (const engine of ['three', 'unity', 'godot'] as const) {
    const msg = assertTargetRejects(engine, label, schemas, expectedPattern, options);
    if (firstMessage === '') firstMessage = msg;
    else assert.equal(msg, firstMessage, `${label} (${engine}) matches across engines`);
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

  const reservedHookType = [makeSchema('', 'ashfox_hook_schema_map', [makeStringField('a')])];
  assertTargetRejects('three', 'reserved Three hook type', reservedHookType, /AshfoxHookSchemaMap/);

  // Full Three.js runtime type collision (`export type AshfoxCollider` in packages/library/sdk/three/core/types.ts).
  const threeRuntimeCollision = [makeSchema('ashfox', 'collider', [makeStringField('tag')])];
  assertCollisionError(
    'reserved Three runtime type via generateRuntimeSdk',
    () =>
      generateRuntimeSdk('three', undefined, {
        hookSchemas: threeRuntimeCollision,
      }),
    /AshfoxCollider.*built-in SDK type/,
  );
  // Unity and Godot do not emit Three.js runtime types, so single-target generation succeeds.
  assert.ok(
    generateRuntimeSdk('unity', undefined, {
      hookSchemas: threeRuntimeCollision,
    }).some((f) => f.content.includes('public sealed class AshfoxCollider')),
  );
}

// 3. Target-scoped union enum type collisions (Unity sibling enums vs Three.js inline unions vs Godot nested enums).
{
  const sameSchemaEnums = parseModuleSchemas(`
    export schema loot : anchor {
      field item_kind : enum(alpha, beta);
      field itemKind : enum(gamma, delta);
    }
  `);
  assertTargetRejects('unity', 'same-schema union enum type', sameSchemaEnums, /ItemsLootItemKind/);
  assertTargetRejects('godot', 'same-schema union enum type', sameSchemaEnums, /"ItemKind"/);
  assert.match(emitThreeHookSchemas(sameSchemaEnums), /export interface ItemsLoot/);

  // Single-target preservation: Unity rejects ItemsDoorState enum/class clash; Three.js-only succeeds.
  const enumVsSchema = parseModuleSchemas(`
    export schema door : anchor { field state : enum(open, closed); }
    export schema door_state : anchor { field locked : bool; }
  `);
  assertTargetRejects(
    'unity',
    'union enum vs schema type',
    enumVsSchema,
    /ItemsDoorState.*collides with schema "items\.door_state"/,
  );
  assertCollisionError(
    'generateRuntimeSdk unity rejects enum vs schema',
    () => generateRuntimeSdk('unity', undefined, { hookSchemas: enumVsSchema }),
    /ItemsDoorState.*collides with schema "items\.door_state"/,
  );
  const threeOnly = generateRuntimeSdk('three', undefined, {
    hookSchemas: enumVsSchema,
  })[0]!.content;
  assert.match(threeOnly, /export interface ItemsDoor \{\n\s+readonly state: 'open' \| 'closed';/);
  assert.match(threeOnly, /export interface ItemsDoorState \{\n\s+readonly locked: boolean;/);
  assert.ok(emitGodotHookSchemas(enumVsSchema).join('\n').includes('class ItemsDoorState:'));

  const enumVsEnum = parseModuleSchemas(`
    export schema door : anchor { field open_state : enum(a, b); }
    export schema door_open : anchor { field state : enum(c, d); }
  `);
  assertTargetRejects(
    'unity',
    'union enum vs other schema union enum',
    enumVsEnum,
    /ItemsDoorOpenState.*collides with union field "items\.door\.open_state"/,
  );
  assert.match(emitThreeHookSchemas(enumVsEnum), /export interface ItemsDoorOpen/);

  const enumVsField = parseModuleSchemas(`
    export schema gadget : anchor {
      field Kind : string;
      field kind : enum(alpha, beta);
    }
  `);
  assertTargetRejects('godot', 'union enum vs field identifier', enumVsField, /"Kind"/);
}

// 4. Union enum member collisions (Unity PascalCase vs Godot SCREAMING_SNAKE; Three.js uses string literals).
{
  const camelSnake = parseModuleSchemas(`
    export schema item : anchor { field mode : enum(foo_bar, fooBar); }
  `);
  assertTargetRejects('unity', 'enum member underscore vs camelCase', camelSnake, /"FooBar"/);
  assertTargetRejects('godot', 'enum member underscore vs camelCase', camelSnake, /"FOO_BAR"/);

  const caseOnly = parseModuleSchemas(`
    export schema item : anchor { field mode : enum(open, OPEN); }
  `);
  assertTargetRejects('unity', 'enum member case-only', caseOnly, /"Open"/);
  assertTargetRejects('godot', 'enum member case-only', caseOnly, /"OPEN"/);

  const csNumericPrefix = [makeSchema('ns', 'item', [makeUnionField('tier', ['1', 'value_1'])])];
  assertTargetRejects('unity', 'enum member C# numeric prefix', csNumericPrefix, /"Value1"/);

  const gdNumericPrefix = [makeSchema('ns', 'item', [makeUnionField('tier', ['1', 'v_1'])])];
  assertTargetRejects('godot', 'enum member GDScript numeric prefix', gdNumericPrefix, /"V_1"/);

  const duplicateRaw = [makeSchema('ns', 'item', [makeUnionField('tier', ['alpha', 'alpha'])])];
  assertTargetRejects('unity', 'enum member duplicate raw', duplicateRaw, /"Alpha"/);
  assertTargetRejects('godot', 'enum member duplicate raw', duplicateRaw, /"ALPHA"/);

  const symbolFallback = [makeSchema('ns', 'item', [makeUnionField('tier', ['___', '---'])])];
  assertTargetRejects('unity', 'enum member fallback', symbolFallback, /"Hook"/);
  assertTargetRejects('godot', 'enum member fallback', symbolFallback, /"VALUE"/);
}

// 5. Target-specific field, constant, CS0542 enclosing-class, and Unity engine type shadowing regressions.
{
  const gdKeywordClash = parseModuleSchemas(`
    export schema rule : anchor {
      field match : string;
      field match_ : string;
    }
  `);
  assertTargetRejects('godot', 'GDScript keyword escape collision', gdKeywordClash, /"match_"/);

  const csConstClash = parseModuleSchemas(`
    export schema meta : anchor { field SchemaId : string; }
  `);
  assertTargetRejects('unity', 'C# SchemaId constant collision', csConstClash, /"SchemaId"/);

  const gdConstClash = parseModuleSchemas(`
    export schema meta : anchor { field SCHEMA_ID : string; }
  `);
  assertTargetRejects(
    'godot',
    'GDScript SCHEMA_ID constant collision',
    gdConstClash,
    /"SCHEMA_ID"/,
  );

  // CS0542: authored field matching enclosing Unity class name.
  const csFieldMatchesClass = parseModuleSchemas(`
    export schema door : anchor { field ItemsDoor : string; }
  `);
  assertTargetRejects(
    'unity',
    'C# authored field matches enclosing class (CS0542)',
    csFieldMatchesClass,
    /ItemsDoor.*CS0542/,
  );
  assert.match(emitThreeHookSchemas(csFieldMatchesClass), /readonly ItemsDoor: string;/);

  // CS0542: generated constant SchemaId matching enclosing Unity class name.
  const csClassMatchesSchemaId = [makeSchema('schema', 'id', [makeStringField('label')])];
  assertTargetRejects(
    'unity',
    'C# class matches generated SchemaId constant (CS0542)',
    csClassMatchesSchemaId,
    /SchemaId.*CS0542/,
  );
  assert.match(emitThreeHookSchemas(csClassMatchesSchemaId), /export interface SchemaId/);

  // Unity engine type shadowing: class Vector2 must not shadow UnityEngine.Vector2 type or default expr.
  const parsedVec2 = parseHooksSource(
    'ashfox 1\nmodule vector {\n  export schema _2 : anchor {\n    field axes : vec2 = (1, 2);\n  }\n}\n',
    'hooks/vector.ashfox',
  );
  assert.deepEqual(parsedVec2.diagnostics, []);
  const unityVec2 = generateRuntimeSdk('unity', undefined, {
    hookSchemas: parsedVec2.unit.schemas,
  }).find((f) => f.fileName === 'AshfoxRuntime.cs')!.content;
  assert.match(unityVec2, /\[global::System\.Serializable\]\n\s+public sealed class Vector2/);
  assert.match(
    unityVec2,
    /public global::UnityEngine\.Vector2 axes = new global::UnityEngine\.Vector2\(1\.0f, 2\.0f\);/,
  );
  assert.doesNotMatch(unityVec2, /public Vector2 axes/);
  assert.doesNotMatch(unityVec2, /new Vector2\(1\.0f, 2\.0f\)/);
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
  assertTargetRejects('unity', 'prototype-key enum collision', protoCollidingEnum, /"ToString"/);
  assertTargetRejects('godot', 'prototype-key enum collision', protoCollidingEnum, /"TO_STRING"/);
}
