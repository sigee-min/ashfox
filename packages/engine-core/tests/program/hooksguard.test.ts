import assert from 'node:assert/strict';
import type { HookSchemaDecl, HookSchemaField, HookSourceSpan } from '../../src/hooks/contract';
import { checkWorkspaceModularity } from '../../src/hooks/modularityGuard';
import { summarizeSourceModularity } from '../../src/hooks/modularityScan';
import { parseHooksSource } from '../../src/hooks/parse';
import { SourceInputError } from '../../src/project/source/failure';
import { emitGodotHookSchemas } from '../../src/sdk/godot/hookSchemas';
import type { HookSchemaEmitOptions } from '../../src/sdk/hookSchemaBase';
import { generateAllRuntimeSdks, generateRuntimeSdk, type SdkTarget } from '../../src/sdk/index';
import { emitThreeHookSchemas } from '../../src/sdk/three/hookSchemas';
import { emitUnityHookSchemas } from '../../src/sdk/unity/hookSchemas';

const span = (file: string, line = 1): HookSourceSpan => ({
  file,
  start: { offset: 0, line, column: 1 },
  end: { offset: 1, line, column: 2 },
});

const BR_SCHEMAS: readonly HookSchemaDecl[] = [
  {
    id: 'game_world.LootSpawn',
    namespace: 'game_world',
    name: 'LootSpawn',
    exported: true,
    inline: false,
    targets: ['anchor'],
    span: span('modules/game_world.ashfox', 3),
    fields: [
      {
        name: 'tier',
        type: { kind: 'union', values: ['common', 'rare', 'epic'] },
        optional: false,
        defaultValue: {
          kind: 'string',
          value: 'common',
          span: span('modules/game_world.ashfox', 4),
        },
        span: span('modules/game_world.ashfox', 4),
      },
      {
        name: 'chance',
        type: { kind: 'float', min: 0, max: 1 },
        optional: false,
        defaultValue: {
          kind: 'number',
          value: 0.65,
          unit: 'plain',
          span: span('modules/game_world.ashfox', 5),
        },
        span: span('modules/game_world.ashfox', 5),
      },
      {
        name: 'table',
        type: { kind: 'string' },
        optional: false,
        span: span('modules/game_world.ashfox', 6),
      },
      {
        name: 'prefab',
        type: { kind: 'asset' },
        optional: true,
        span: span('modules/game_world.ashfox', 7),
      },
    ],
  },
  {
    id: 'game_world.MeleeHitbox',
    namespace: 'game_world',
    name: 'MeleeHitbox',
    exported: true,
    inline: false,
    targets: ['cue'],
    span: span('modules/game_world.ashfox', 11),
    fields: [
      {
        name: 'priority',
        type: { kind: 'int', min: 1, max: 10 },
        optional: false,
        defaultValue: {
          kind: 'number',
          value: 5,
          unit: 'plain',
          span: span('modules/game_world.ashfox', 12),
        },
        span: span('modules/game_world.ashfox', 12),
      },
      {
        name: 'offset',
        type: { kind: 'vec3' },
        optional: true,
        span: span('modules/game_world.ashfox', 13),
      },
      {
        name: 'event',
        type: { kind: 'bool' },
        optional: false,
        defaultValue: { kind: 'bool', value: true, span: span('modules/game_world.ashfox', 14) },
        span: span('modules/game_world.ashfox', 14),
      },
    ],
  },
];

// 1. Multi-engine SDK hook schema codegen (TS / C# / GDScript) + determinism.
{
  const all = generateAllRuntimeSdks(undefined, { hookSchemas: BR_SCHEMAS });
  const ts = all.three[0]!.content;
  const cs = all.unity.find((f) => f.fileName === 'AshfoxRuntime.cs')!.content;
  const gd = all.godot.find((f) => f.fileName === 'ashfox_runtime.gd')!.content;
  for (const rx of [
    /export interface GameWorldLootSpawn/,
    /readonly tier: 'common' \| 'rare' \| 'epic';/,
    /@range float\[0, 1\] @default 0\.65/,
    /readonly prefab\?: AshfoxAssetRef;/,
    /readonly 'game_world\.LootSpawn': GameWorldLootSpawn;/,
    /export function getHooks<K extends AshfoxHookSchemaId>/,
  ])
    assert.match(ts, rx);
  for (const rx of [
    /namespace Ashfox\.Hooks/,
    /public enum GameWorldLootSpawnTier/,
    /Common = 0,\s+Rare = 1,\s+Epic = 2/,
    /\[global::UnityEngine\.Range\(0\.0f, 1\.0f\)\]/,
    /public float chance = 0\.65f;/,
    /public string prefab = null;/,
    /\[global::UnityEngine\.Range\(1, 10\)\]/,
    /public global::UnityEngine\.Vector3\? offset = null;/,
    /public bool @event = true;/,
  ])
    assert.match(cs, rx);
  for (const rx of [
    /class AshfoxHooks:/,
    /class GameWorldLootSpawn:/,
    /enum Tier \{ COMMON, RARE, EPIC \}/,
    /@export_range\(0, 1\)\n\s+var chance: float = 0\.65/,
    /var prefab: Variant = null/,
    /@export_range\(1, 10, 1\)\n\s+var priority: int = 5/,
    /@export var event: bool = true/,
  ])
    assert.match(gd, rx);
  assert.doesNotMatch(gd, /@export_range\([^)]*\)\n\s*@export\b/);

  const rev = generateAllRuntimeSdks(undefined, {
    hookSchemas: [
      { ...BR_SCHEMAS[1]!, fields: [...BR_SCHEMAS[1]!.fields].reverse() },
      { ...BR_SCHEMAS[0]!, fields: [...BR_SCHEMAS[0]!.fields].reverse() },
    ],
  });
  assert.equal(rev.three[0]!.content, ts);
  assert.equal(rev.unity.find((f) => f.fileName === 'AshfoxRuntime.cs')!.content, cs);
  assert.equal(rev.godot.find((f) => f.fileName === 'ashfox_runtime.gd')!.content, gd);
  assert.match(
    generateRuntimeSdk('unity', undefined, {
      hookSchemas: BR_SCHEMAS,
      hookNamespace: 'Game.Hooks',
    }).find((f) => f.fileName === 'AshfoxRuntime.cs')!.content,
    /namespace Game\.Hooks/,
  );
}

// 2. Inline schema rejection across all domains, duplicate boilerplate, hygiene, order independence & summary.
{
  const inlineRes = checkWorkspaceModularity([
    {
      path: 'structures/tavern.ashfox',
      source:
        'ashfox 1\nstructure tavern { floor ground { room taproom { schema InlineLoot : anchor { field tier : enum(common, epic) = common; } } } size = (9b, 7b, 9b); }',
    },
    {
      path: 'sprites/sword.ashfox',
      source:
        'ashfox 1\nsprite sword { schema InlineSpriteMeta : meta { field rarity : enum(common, rare) = rare; } }',
    },
    {
      path: 'sounds/hit.ashfox',
      source: 'ashfox 1\nsound hit { schema InlineSoundCue : cue { field tag : string; } }',
    },
    {
      path: 'vfx/slash.ashfox',
      source:
        'ashfox 1\nvfx slash { schema InlineVfxCue : cue { field power : float(0..10) = 1.0; } }',
    },
  ]);
  assert.equal(inlineRes.ok, false);
  assert.deepEqual(
    inlineRes.diagnostics
      .filter((d) => d.code === 'hooks.inline-schema-forbidden')
      .map((d) => d.token),
    [
      'sounds/hit.ashfox#schema:InlineSoundCue',
      'sprites/sword.ashfox#schema:InlineSpriteMeta',
      'structures/tavern.ashfox#schema:InlineLoot',
      'vfx/slash.ashfox#schema:InlineVfxCue',
    ],
  );

  const dupRes = checkWorkspaceModularity([
    {
      path: 'structures/cottage.ashfox',
      source:
        'ashfox 1\nstructure cottage { palette { cobble = cobblestone; brick = stone_bricks; plank = oak_planks; } prefab BedCorner { set at = (0b, 0b, 0b) block = plank; set at = (1b, 0b, 0b) block = cobble; } floor ground { room taproom { anchor loot_a : game.LootSpawn { at = (2b, 1b, 2b); facing = south; tier = epic; target { minecraft = "minecraft:chest[facing=south]"; } } } } }',
    },
    {
      path: 'structures/inn.ashfox',
      source:
        'ashfox 1\nstructure inn { palette { plank = oak_planks; cobble = cobblestone; brick = stone_bricks; } prefab SleepCorner { set at = (0b, 0b, 0b) block = plank; set at = (1b, 0b, 0b) block = cobble; } floor ground { room common_room { anchor loot_b : game.LootSpawn { at = (2b, 1b, 2b); facing = south; tier = epic; target { minecraft = "minecraft:chest[facing=south]"; } } } } }',
    },
    {
      path: 'sounds/slash_a.ashfox',
      source:
        'ashfox 1\nsound slash_a { profile = impact; duration = 0.45s; voice blade_whoosh : whoosh { velocity = 1.2; filter : bandpass { cutoff = 1800hz -> 8800hz ease_out -> 950hz; } gain { env = ad; attack = 6ms; peak = 0.96; curve = exp; } } }',
    },
    {
      path: 'sounds/slash_b.ashfox',
      source:
        'ashfox 1\nsound slash_b { profile = impact; duration = 0.45s; voice axe_whoosh : whoosh { velocity = 1.2; filter : bandpass { cutoff = 1800hz -> 8800hz ease_out -> 950hz; } gain { env = ad; attack = 6ms; peak = 0.96; curve = exp; } } }',
    },
  ]);
  assert.ok(!dupRes.ok && dupRes.duplicateGroups.length === 4);
  assert.deepEqual(dupRes.duplicateGroups.map((g) => g.kind).sort(), [
    'anchor',
    'palette',
    'prefab',
    'voice',
  ]);
  const dupDiags = dupRes.diagnostics.filter((d) => d.code === 'modular.duplicate-boilerplate');
  assert.ok(
    dupDiags.length === 8 &&
      dupDiags.every((d) => d.message.includes('extract into a shared module')),
  );

  const hyg = checkWorkspaceModularity([
    {
      path: 'modules/game_world.ashfox',
      source:
        'ashfox 1\nmodule game_world { export schema LootSpawn : anchor { field tier : enum(common, rare, epic) = common; field respawn : second = 120s; target { minecraft = "minecraft:chest[facing=${facing}]"; } } export schema UnusedRule : meta { field radius : unit = 14u; } }',
    },
    {
      path: 'models/fox.ashfox',
      source:
        'ashfox 1\nmodel fox { import "../modules/game_world.ashfox" as game; import "../modules/props.ashfox" as chest_prop; import "../modules/dead.ashfox" as unused_mod; settings { density = 16; forward = north; profile = creature; } anchor chest_a : game.LootSpawn { at = (1u, 0u, 1u); tier = epic; prefab = chest_prop; } }',
    },
    { path: 'sprites/gem.ashfox', source: 'ashfox 1\nsprite gem { palette { core = #4cc9f0; } }' },
    { path: 'sprites/orb.ashfox', source: 'ashfox 1\nsprite orb { palette { core = #4cc9f0; } }' },
  ]);
  assert.equal(hyg.ok, true, JSON.stringify(hyg.diagnostics));
  assert.deepEqual(
    hyg.diagnostics.map((d) => ({ code: d.code, severity: d.severity, token: d.token })),
    [
      {
        code: 'modular.unused-import',
        severity: 'warning',
        token: 'models/fox.ashfox#import:unused_mod',
      },
      {
        code: 'modular.unused-schema',
        severity: 'warning',
        token: 'modules/game_world.ashfox#schema:game_world.UnusedRule',
      },
    ],
  );

  const fA = {
    path: 'entries/a.ashfox',
    source:
      'ashfox 1\nstructure a { import "../modules/game.ashfox" as table; import "../modules/game.ashfox" as game; floor ground { room hall { anchor x : game.LootSpot { at = (0b, 0b, 0b); table = "shadowed_lhs_key"; } } } }',
  };
  const fB = {
    path: 'modules/game.ashfox',
    source: 'ashfox 1\nmodule game { export schema LootSpot : anchor { field table : string; } }',
  };
  const fwd = checkWorkspaceModularity([fA, fB]);
  assert.deepEqual(fwd, checkWorkspaceModularity([fB, fA]));
  assert.ok(
    fwd.diagnostics.some(
      (d) => d.code === 'modular.unused-import' && d.token === 'entries/a.ashfox#import:table',
    ),
  );

  const sumA = summarizeSourceModularity(
    'ashfox 1\nsprite a { profile = item; canvas = (64px, 64px); palette { ink = #112233; paper = #eeddcc; } }',
  );
  const sumB = summarizeSourceModularity(
    'ashfox 1\nsprite b { profile = item; canvas = (64px, 64px); palette { paper = #eeddcc; ink = #112233; } }',
  );
  assert.ok(!sumA.inlineSchema && sumA.blocks.length === 1);
  assert.deepEqual(sumA.blocks, sumB.blocks);
  assert.equal(
    summarizeSourceModularity(
      'ashfox 1\nstructure s { schema InlineBad : anchor { field label : string; } }',
    ).inlineSchema,
    true,
  );
}

// 3. SDK identifier collision detection across Three, Unity, Godot & prototype-key safety.
{
  const sSpan = span('hooks/items.ashfox', 2);
  const parseMod = (body: string) => {
    const p = parseHooksSource(`ashfox 1\nmodule items {\n${body}\n}\n`, 'hooks/items.ashfox');
    assert.deepEqual(p.diagnostics, []);
    return p.unit.schemas;
  };
  const mkSchema = (
    namespace: string,
    name: string,
    fields: readonly HookSchemaField[],
  ): HookSchemaDecl => ({
    id: namespace ? `${namespace}.${name}` : name,
    namespace,
    name,
    targets: ['anchor'],
    fields,
    exported: true,
    inline: false,
    span: { ...sSpan, file: 'hooks/synthetic.ashfox' },
  });
  const mkStr = (name: string): HookSchemaField => ({
    name,
    type: { kind: 'string' },
    optional: false,
    span: { ...sSpan, file: 'hooks/synthetic.ashfox' },
  });
  const mkUnion = (name: string, values: readonly string[]): HookSchemaField => ({
    name,
    type: { kind: 'union', values },
    optional: false,
    span: { ...sSpan, file: 'hooks/synthetic.ashfox' },
  });
  const EMITTERS = {
    three: emitThreeHookSchemas,
    unity: emitUnityHookSchemas,
    godot: emitGodotHookSchemas,
  } as const;

  const checkCollision = (label: string, fn: () => unknown, rx: RegExp): string => {
    let msg = '';
    assert.throws(
      fn,
      (err: unknown) => {
        assert.ok(err instanceof SourceInputError, label);
        const d = err.diagnostics[0]!;
        assert.ok(
          d.code === 'hooks.identifier-collision' &&
            d.file.length > 0 &&
            !!d.hint &&
            rx.test(d.message),
          `${label}: ${d.message}`,
        );
        msg = d.message;
        return true;
      },
      label,
    );
    return msg;
  };
  const rejectTarget = (
    t: SdkTarget,
    label: string,
    schemas: readonly HookSchemaDecl[],
    rx: RegExp,
    opts?: HookSchemaEmitOptions,
  ) => checkCollision(`${label} (${t})`, () => EMITTERS[t](schemas, opts), rx);
  const rejectAll = (
    label: string,
    schemas: readonly HookSchemaDecl[],
    rx: RegExp,
    opts?: HookSchemaEmitOptions,
  ) => {
    const msgs = (['three', 'unity', 'godot'] as const).map((t) =>
      rejectTarget(t, label, schemas, rx, opts),
    );
    assert.ok(msgs[0] === msgs[1] && msgs[1] === msgs[2], label);
    return msgs[0]!;
  };

  const camelSchemas = parseMod(
    'export schema item_type : anchor { field first : string; }\nexport schema itemType : anchor { field second : string; }',
  );
  const fMsg = rejectAll(
    'underscore vs camelCase',
    camelSchemas,
    /ItemsItemType.*collides with schema "items\.itemType"/,
  );
  assert.equal(rejectAll('reversed', [...camelSchemas].reverse(), /ItemsItemType/), fMsg);
  checkCollision(
    'generateAll',
    () => generateAllRuntimeSdks(undefined, { hookSchemas: camelSchemas }),
    /ItemsItemType/,
  );

  rejectAll(
    'case-only',
    parseMod(
      'export schema Door : anchor { field a : string; }\nexport schema door : anchor { field b : string; }',
    ),
    /ItemsDoor/,
  );
  rejectAll(
    'namespace boundary',
    [mkSchema('foo_bar', 'baz', [mkStr('a')]), mkSchema('foo', 'bar_baz', [mkStr('b')])],
    /FooBarBaz/,
  );
  rejectAll(
    'stripped ns',
    [mkSchema('alpha', 'door', [mkStr('a')]), mkSchema('beta', 'door', [mkStr('b')])],
    /"Door"/,
    { includeNamespaceInType: false },
  );
  rejectTarget(
    'three',
    'reserved Three hook',
    [mkSchema('', 'ashfox_hook_schema_map', [mkStr('a')])],
    /AshfoxHookSchemaMap/,
  );

  const threeCol = [mkSchema('ashfox', 'collider', [mkStr('tag')])];
  checkCollision(
    'Three runtime collider',
    () => generateRuntimeSdk('three', undefined, { hookSchemas: threeCol }),
    /AshfoxCollider.*built-in SDK type/,
  );
  assert.ok(
    generateRuntimeSdk('unity', undefined, { hookSchemas: threeCol }).some((f) =>
      f.content.includes('public sealed class AshfoxCollider'),
    ),
  );

  const sameEnums = parseMod(
    'export schema loot : anchor { field item_kind : enum(alpha, beta); field itemKind : enum(gamma, delta); }',
  );
  rejectTarget('unity', 'same-schema enum', sameEnums, /ItemsLootItemKind/);
  rejectTarget('godot', 'same-schema enum', sameEnums, /"ItemKind"/);
  assert.match(emitThreeHookSchemas(sameEnums), /export interface ItemsLoot/);

  const enumVsSchema = parseMod(
    'export schema door : anchor { field state : enum(open, closed); }\nexport schema door_state : anchor { field locked : bool; }',
  );
  rejectTarget(
    'unity',
    'enum vs schema',
    enumVsSchema,
    /ItemsDoorState.*collides with schema "items\.door_state"/,
  );
  checkCollision(
    'unity sdk enum vs schema',
    () => generateRuntimeSdk('unity', undefined, { hookSchemas: enumVsSchema }),
    /ItemsDoorState.*collides with schema "items\.door_state"/,
  );
  const threeOnly = generateRuntimeSdk('three', undefined, { hookSchemas: enumVsSchema })[0]!
    .content;
  assert.match(threeOnly, /export interface ItemsDoor \{\n\s+readonly state: 'open' \| 'closed';/);
  assert.match(threeOnly, /export interface ItemsDoorState \{\n\s+readonly locked: boolean;/);
  assert.ok(emitGodotHookSchemas(enumVsSchema).join('\n').includes('class ItemsDoorState:'));

  const enumVsEnum = parseMod(
    'export schema door : anchor { field open_state : enum(a, b); }\nexport schema door_open : anchor { field state : enum(c, d); }',
  );
  rejectTarget(
    'unity',
    'enum vs enum',
    enumVsEnum,
    /ItemsDoorOpenState.*collides with union field "items\.door\.open_state"/,
  );
  assert.match(emitThreeHookSchemas(enumVsEnum), /export interface ItemsDoorOpen/);
  rejectTarget(
    'godot',
    'enum vs field',
    parseMod(
      'export schema gadget : anchor { field Kind : string; field kind : enum(alpha, beta); }',
    ),
    /"Kind"/,
  );

  for (const [label, schemas, unityRx, godotRx] of [
    [
      'camelSnake',
      parseMod('export schema item : anchor { field mode : enum(foo_bar, fooBar); }'),
      /"FooBar"/,
      /"FOO_BAR"/,
    ],
    [
      'caseOnly',
      parseMod('export schema item : anchor { field mode : enum(open, OPEN); }'),
      /"Open"/,
      /"OPEN"/,
    ],
    [
      'duplicateRaw',
      [mkSchema('ns', 'item', [mkUnion('tier', ['alpha', 'alpha'])])],
      /"Alpha"/,
      /"ALPHA"/,
    ],
    [
      'symbolFallback',
      [mkSchema('ns', 'item', [mkUnion('tier', ['___', '---'])])],
      /"Hook"/,
      /"VALUE"/,
    ],
    [
      'protoEnum',
      [mkSchema('ns', 'item', [mkUnion('kind', ['to_string', 'toString'])])],
      /"ToString"/,
      /"TO_STRING"/,
    ],
  ] as const) {
    rejectTarget('unity', label, schemas, unityRx);
    rejectTarget('godot', label, schemas, godotRx);
  }
  rejectTarget(
    'unity',
    'C# numeric prefix',
    [mkSchema('ns', 'item', [mkUnion('tier', ['1', 'value_1'])])],
    /"Value1"/,
  );
  rejectTarget(
    'godot',
    'GD numeric prefix',
    [mkSchema('ns', 'item', [mkUnion('tier', ['1', 'v_1'])])],
    /"V_1"/,
  );
  rejectTarget(
    'godot',
    'GD keyword clash',
    parseMod('export schema rule : anchor { field match : string; field match_ : string; }'),
    /"match_"/,
  );
  rejectTarget(
    'unity',
    'C# SchemaId',
    parseMod('export schema meta : anchor { field SchemaId : string; }'),
    /"SchemaId"/,
  );
  rejectTarget(
    'godot',
    'GD SCHEMA_ID',
    parseMod('export schema meta : anchor { field SCHEMA_ID : string; }'),
    /"SCHEMA_ID"/,
  );
  const csField = parseMod('export schema door : anchor { field ItemsDoor : string; }');
  rejectTarget('unity', 'CS0542 field', csField, /ItemsDoor.*CS0542/);
  assert.match(emitThreeHookSchemas(csField), /readonly ItemsDoor: string;/);
  const csClass = [mkSchema('schema', 'id', [mkStr('label')])];
  rejectTarget('unity', 'CS0542 class', csClass, /SchemaId.*CS0542/);
  assert.match(emitThreeHookSchemas(csClass), /export interface SchemaId/);

  const parsedVec2 = parseHooksSource(
    'ashfox 1\nmodule vector { export schema _2 : anchor { field axes : vec2 = (1, 2); } }\n',
    'hooks/vector.ashfox',
  );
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

  const protoSafe = [
    mkSchema('ns', 'constructor', [mkUnion('toString', ['constructor', 'valueOf', '__proto__'])]),
    mkSchema('ns', 'toString', [mkStr('hasOwnProperty')]),
  ];
  const sdks = generateAllRuntimeSdks(undefined, { hookSchemas: protoSafe });
  assert.match(sdks.three[0]!.content, /export interface NsConstructor/);
  assert.match(sdks.three[0]!.content, /export interface NsToString/);
  rejectAll(
    'proto schema',
    [mkSchema('ns', 'to_string', [mkStr('a')]), mkSchema('ns', 'toString', [mkStr('b')])],
    /NsToString/,
  );
}
