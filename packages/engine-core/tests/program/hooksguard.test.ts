import assert from 'node:assert/strict';
import type { HookSchemaDecl, HookSourceSpan } from '../../src/hooks/contract';
import { generateAllRuntimeSdks, generateRuntimeSdk } from '../../src/sdk';
import { checkWorkspaceModularity } from '../../src/hooks/modularityGuard';
import { summarizeSourceModularity } from '../../src/hooks/modularityScan';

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
        defaultValue: {
          kind: 'bool',
          value: true,
          span: span('modules/game_world.ashfox', 14),
        },
        span: span('modules/game_world.ashfox', 14),
      },
    ],
  },
];

// 1. Multi-engine SDK hook schema codegen (TS / C# / GDScript) + determinism.
{
  const all = generateAllRuntimeSdks(undefined, { hookSchemas: BR_SCHEMAS });
  const tsContent = all.three[0]!.content;
  const csContent = all.unity.find((f) => f.fileName === 'AshfoxRuntime.cs')!.content;
  const gdContent = all.godot.find((f) => f.fileName === 'ashfox_runtime.gd')!.content;

  // TypeScript assertions: literal union, range/default JSDoc, optional, SchemaMap, runtime getHooks.
  assert.match(tsContent, /export interface GameWorldLootSpawn/);
  assert.match(tsContent, /readonly tier: 'common' \| 'rare' \| 'epic';/);
  assert.match(tsContent, /@range float\[0, 1\] @default 0\.65/);
  assert.match(tsContent, /readonly prefab\?: AshfoxAssetRef;/);
  assert.match(tsContent, /readonly 'game_world\.LootSpawn': GameWorldLootSpawn;/);
  assert.match(tsContent, /export function getHooks<K extends AshfoxHookSchemaId>/);

  // Unity C# assertions: enum, [Range], nullable optional, keyword escape, defaults.
  assert.match(csContent, /namespace Ashfox\.Hooks/);
  assert.match(csContent, /public enum GameWorldLootSpawnTier/);
  assert.match(csContent, /Common = 0,\s+Rare = 1,\s+Epic = 2/);
  assert.match(csContent, /\[global::UnityEngine\.Range\(0\.0f, 1\.0f\)\]/);
  assert.match(csContent, /public float chance = 0\.65f;/);
  assert.match(csContent, /public string prefab = null;/);
  assert.match(csContent, /\[global::UnityEngine\.Range\(1, 10\)\]/);
  assert.match(csContent, /public global::UnityEngine\.Vector3\? offset = null;/);
  assert.match(csContent, /public bool @event = true;/);

  // Godot GDScript assertions: enum, @export_range, Variant optional.
  assert.match(gdContent, /class AshfoxHooks:/);
  assert.match(gdContent, /class GameWorldLootSpawn:/);
  assert.match(gdContent, /enum Tier \{ COMMON, RARE, EPIC \}/);
  assert.match(gdContent, /@export_range\(0, 1\)\n\s+var chance: float = 0\.65/);
  assert.match(gdContent, /var prefab: Variant = null/);
  assert.match(gdContent, /@export_range\(1, 10, 1\)\n\s+var priority: int = 5/);
  assert.match(gdContent, /@export var event: bool = true/);
  assert.doesNotMatch(gdContent, /@export_range\([^)]*\)\n\s*@export\b/);

  // Reversed schema and field order must yield byte-identical SDK files.
  const reversedSchemas: readonly HookSchemaDecl[] = [
    { ...BR_SCHEMAS[1]!, fields: [...BR_SCHEMAS[1]!.fields].reverse() },
    { ...BR_SCHEMAS[0]!, fields: [...BR_SCHEMAS[0]!.fields].reverse() },
  ];
  const allReversed = generateAllRuntimeSdks(undefined, {
    hookSchemas: reversedSchemas,
  });
  assert.equal(allReversed.three[0]!.content, tsContent);
  assert.equal(
    allReversed.unity.find((f) => f.fileName === 'AshfoxRuntime.cs')!.content,
    csContent,
  );
  assert.equal(
    allReversed.godot.find((f) => f.fileName === 'ashfox_runtime.gd')!.content,
    gdContent,
  );

  assert.match(
    generateRuntimeSdk('unity', undefined, {
      hookSchemas: BR_SCHEMAS,
      hookNamespace: 'Game.Hooks',
    }).find((f) => f.fileName === 'AshfoxRuntime.cs')!.content,
    /namespace Game\.Hooks/,
  );
}

// 2. Reject inline schema definitions in ashfox 1 entry files across all domains.
{
  const res = checkWorkspaceModularity([
    {
      path: 'structures/tavern.ashfox',
      source: `ashfox 1
structure tavern {
  floor ground {
    room taproom {
      schema InlineLoot : anchor {
        field tier : enum(common, epic) = common;
      }
    }
  }
  size = (9b, 7b, 9b);
}`,
    },
    {
      path: 'sprites/sword.ashfox',
      source: `ashfox 1
sprite sword {
  schema InlineSpriteMeta : meta {
    field rarity : enum(common, rare) = rare;
  }
}`,
    },
    {
      path: 'sounds/hit.ashfox',
      source: `ashfox 1
sound hit {
  schema InlineSoundCue : cue {
    field tag : string;
  }
}`,
    },
    {
      path: 'vfx/slash.ashfox',
      source: `ashfox 1
vfx slash {
  schema InlineVfxCue : cue {
    field power : float(0..10) = 1.0;
  }
}`,
    },
  ]);
  assert.equal(res.ok, false);
  const inlineDiags = res.diagnostics.filter((d) => d.code === 'hooks.inline-schema-forbidden');
  assert.equal(inlineDiags.length, 4);
  assert.deepEqual(
    inlineDiags.map((d) => d.token),
    [
      'sounds/hit.ashfox#schema:InlineSoundCue',
      'sprites/sword.ashfox#schema:InlineSpriteMeta',
      'structures/tavern.ashfox#schema:InlineLoot',
      'vfx/slash.ashfox#schema:InlineVfxCue',
    ],
  );
}

// 3. Cross-file duplicate boilerplate detection across palette, prefab, voice, and hook blocks.
{
  const res = checkWorkspaceModularity([
    {
      path: 'structures/cottage.ashfox',
      source: `ashfox 1
structure cottage {
  palette {
    cobble = "minecraft:cobblestone";
    brick = "minecraft:stone_bricks";
    plank = "minecraft:oak_planks";
  }
  prefab BedCorner {
    set at = (0b, 0b, 0b) block = plank;
    set at = (1b, 0b, 0b) block = cobble;
  }
  floor ground {
    room taproom {
      anchor loot_a : game.LootSpawn {
        at = (2b, 1b, 2b);
        facing = south;
        tier = epic;
        mc_block = "minecraft:chest[facing=south]";
      }
    }
  }
}`,
    },
    {
      path: 'structures/inn.ashfox',
      source: `ashfox 1
structure inn {
  // Reordered palette keys should still produce identical structural hash.
  palette {
    plank = "minecraft:oak_planks";
    cobble = "minecraft:cobblestone";
    brick = "minecraft:stone_bricks";
  }
  prefab SleepCorner {
    set at = (0b, 0b, 0b) block = plank;
    set at = (1b, 0b, 0b) block = cobble;
  }
  floor ground {
    room common_room {
      anchor loot_b : game.LootSpawn {
        at = (2b, 1b, 2b);
        facing = south;
        tier = epic;
        mc_block = "minecraft:chest[facing=south]";
      }
    }
  }
}`,
    },
    {
      path: 'sounds/slash_a.ashfox',
      source: `ashfox 1
sound slash_a {
  profile = impact;
  duration = 0.45s;
  voice blade_whoosh : whoosh {
    velocity = 1.2;
    filter : bandpass { cutoff = 1800hz -> 8800hz ease_out -> 950hz; }
    gain { env = ad; attack = 6ms; peak = 0.96; curve = exp; }
  }
}`,
    },
    {
      path: 'sounds/slash_b.ashfox',
      source: `ashfox 1
sound slash_b {
  profile = impact;
  duration = 0.45s;
  voice axe_whoosh : whoosh {
    velocity = 1.2;
    filter : bandpass { cutoff = 1800hz -> 8800hz ease_out -> 950hz; }
    gain { env = ad; attack = 6ms; peak = 0.96; curve = exp; }
  }
}`,
    },
  ]);

  assert.equal(res.ok, false);
  assert.equal(res.duplicateGroups.length, 4);
  const kinds = res.duplicateGroups.map((g) => g.kind).sort();
  assert.deepEqual(kinds, ['anchor', 'palette', 'prefab', 'voice']);
  const dupDiags = res.diagnostics.filter((d) => d.code === 'modular.duplicate-boilerplate');
  assert.equal(dupDiags.length, 8);
  assert.ok(dupDiags.every((d) => d.message.includes('extract into a shared module')));
}

// 4. Legitimate ashfox 1 modular workspace + unused import/schema hygiene diagnostics.
{
  const cleanAndHygiene = checkWorkspaceModularity([
    {
      path: 'modules/game_world.ashfox',
      source: `ashfox 1
module game_world {
  export schema LootSpawn : anchor {
    field tier : enum(common, rare, epic) = common;
    field respawn : second = 120s;
    mc_block = "minecraft:chest[facing=\${facing}]";
  }
  export schema UnusedRule : meta {
    field radius : unit = 14u;
  }
}`,
    },
    {
      path: 'models/fox.ashfox',
      source: `ashfox 1
model fox {
  import "../modules/game_world.ashfox" as game;
  import "../modules/props.ashfox" as chest_prop;
  import "../modules/dead.ashfox" as unused_mod;

  settings { density = 16; forward = north; profile = creature; }
  anchor chest_a : game.LootSpawn {
    at = (1u, 0u, 1u);
    tier = epic;
    prefab = chest_prop;
  }
}`,
    },
    {
      path: 'sprites/gem.ashfox',
      source: `ashfox 1
sprite gem {
  palette { core = #4cc9f0; }
}`,
    },
    {
      path: 'sprites/orb.ashfox',
      source: `ashfox 1
sprite orb {
  palette { core = #4cc9f0; }
}`,
    },
  ]);

  assert.equal(cleanAndHygiene.ok, true, JSON.stringify(cleanAndHygiene.diagnostics));
  assert.deepEqual(
    cleanAndHygiene.diagnostics.map((d) => ({
      code: d.code,
      severity: d.severity,
      token: d.token,
    })),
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
}

// 5. File order independence (determinism) & LHS property-key shadowing does not mark import used.
{
  const fileA = {
    path: 'entries/a.ashfox',
    source: `ashfox 1
structure a {
  import "../modules/game.ashfox" as table;
  import "../modules/game.ashfox" as game;
  floor ground {
    room hall {
      anchor x : game.LootSpot {
        at = (0b, 0b, 0b);
        table = "shadowed_lhs_key";
      }
    }
  }
}`,
  };
  const fileB = {
    path: 'modules/game.ashfox',
    source: `ashfox 1
module game {
  export schema LootSpot : anchor {
    field table : string;
  }
}`,
  };
  const forward = checkWorkspaceModularity([fileA, fileB]);
  const reverse = checkWorkspaceModularity([fileB, fileA]);
  assert.deepEqual(forward, reverse);
  assert.ok(
    forward.diagnostics.some(
      (d) => d.code === 'modular.unused-import' && d.token === 'entries/a.ashfox#import:table',
    ),
  );
}

// 6. summarizeSourceModularity uses the canonical lexer and matches duplicate/inline detection.
{
  const modA = `ashfox 1
sprite a {
  profile = item;
  canvas = (64px, 64px);
  palette {
    ink = #112233;
    paper = #eeddcc;
  }
}`;
  const modB = `ashfox 1
sprite b {
  profile = item;
  canvas = (64px, 64px);
  palette {
    paper = #eeddcc;
    ink = #112233;
  }
}`;
  const sumA = summarizeSourceModularity(modA);
  const sumB = summarizeSourceModularity(modB);
  assert.equal(sumA.inlineSchema, false);
  assert.equal(sumA.blocks.length, 1);
  assert.deepEqual(sumA.blocks, sumB.blocks);

  const inlineSchemaSrc = `ashfox 1
structure s {
  schema InlineBad : anchor { field label : string; }
}`;
  assert.equal(summarizeSourceModularity(inlineSchemaSrc).inlineSchema, true);
}
