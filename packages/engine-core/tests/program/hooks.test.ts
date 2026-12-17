import { rootDiagnostics } from '@ashfox/internal-contracts';
import assert from 'node:assert/strict';
import {
  STD_SCHEMAS,
  detectTransformCycles,
  getStdSchema,
  isValidAssetReference,
  parseHooksSource,
  propagateHooksTransforms,
  validateHooksUnit,
  type HookSourceUnit,
} from '../../src/hooks/index';
import {
  checkWorkspaceModularity,
  type ModularityFileInput,
} from '../../src/hooks/modularityGuard';
import { convertHookNumber } from '../../src/hooks/units';
import { exportStructureGltfResolved, type DirectoryFile } from '../../src/index';
import { SourceInputError } from '../../src/project/source/failure';
import { generateRuntimeSdk } from '../../src/sdk';
import { emitGodotHookSchemas } from '../../src/sdk/godot/hookSchemas';
import { emitThreeHookSchemas } from '../../src/sdk/three/hookSchemas';
import { emitUnityHookSchemas } from '../../src/sdk/unity/hookSchemas';
import { compileDirectoryWorkspace } from '../support/camera';
import { registerTest } from '../support/pending';
import { testStructureSource } from '../support/structuresource';

const gameWorldSource = `ashfox 1
module game_world {
  export schema LootSpawn : anchor { field tier : enum(common, rare, epic) = common; field chance : float(0..1) = 0.65; field count : int(1..8) = 1; field enabled : bool = true; field offset : vec2 = (0, 0); field spread : vec3 = (1, 0, 1); field respawn : second = 120s; field table : string; field prefab? : asset; target { minecraft = "minecraft:chest[facing=\${facing}]"; } }
  export schema StormShelter : volume { field shield_ratio : float(0..1) = 1.0; field label : string; }
  export schema MeleeHitbox : cue { field arc_deg : deg(10..360) = 110deg; field radius : unit = 14u; field damage : number = 20; field sfx : string; }
  export schema AiHearing : meta { field radius : float(0..120); field alert_level : enum(low, medium, high) = medium; }
}`;
const parsedRules = parseHooksSource(gameWorldSource, 'modules/game_world.ashfox');
assert.ok(
  parsedRules.ok &&
    parsedRules.unit.header === 'ashfox 1' &&
    parsedRules.unit.unitKind === 'module',
);
assert.equal(parsedRules.unit.schemas.length, 4);
assert.deepEqual(
  [
    parsedRules.unit.schemas[0]?.id,
    parsedRules.unit.schemas[0]?.exported,
    parsedRules.unit.schemas[0]?.inline,
  ],
  ['game_world.LootSpawn', true, false],
);
assert.equal(validateHooksUnit(parsedRules.unit).ok, true);

const tavernSource = `ashfox 1
structure tavern {
  import "../modules/game_world.ashfox" as game;
  import "../models/props/loot_chest.ashfox" as chest_prop;
  density = 2; seed = 404; size = (19b, 22b, 17b);
  floor ground {
    at = 0b; height = 5b;
    room bedroom { from = (1b, 1b); size = (8b, 8b); kind = bedroom; anchor attic_loot : game.LootSpawn { at = (11b, 5b, 2b); facing = south; tier = epic; chance = 0.45; table = "br:attic_weapons"; prefab = chest_prop; } }
    room taproom { from = (1b, 1b); size = (15b, 9b); kind = tavern; volume main_shelter : game.StormShelter { from = (0b, 0b, 0b); size = (10b, 4b, 8b); enclosure = enclosed; shield_ratio = 0.85; label = "Tavern Ground"; } }
  }
  zone courtyard_zone : std.courtyard { from = (10b, 0b, 0b); to = (18b, 4b, 8b); enclosure = semi_open; shape = rect; pool = "yard"; }
  target attic_loot { minecraft = "minecraft:trapped_chest[facing=south]"; }
}`;
const parsedTavern = parseHooksSource(tavernSource, 'structures/tavern.ashfox', {
  allowHostStatements: true,
});
assert.equal(parsedTavern.ok, true, JSON.stringify(parsedTavern.diagnostics));
const importedUnits: Record<string, HookSourceUnit> = {
  '../modules/game_world.ashfox': parsedRules.unit,
};
const tavernVal = validateHooksUnit(parsedTavern.unit, {
  importedUnits,
  validParentIds: { rooms: ['bedroom', 'taproom'] },
});
assert.equal(tavernVal.ok, true, JSON.stringify(tavernVal.diagnostics));
const attic = tavernVal.document.anchors[0]!;
assert.deepEqual(
  [
    attic.schema,
    attic.room,
    attic.normal,
    attic.mcBlock,
    attic.props.count,
    attic.props.enabled,
    attic.props.respawn,
    attic.props.offset,
  ],
  [
    'game_world.LootSpawn',
    'bedroom',
    [0, 0, 1],
    'minecraft:trapped_chest[facing=south]',
    1,
    true,
    120,
    [0, 0],
  ],
);
assert.deepEqual(tavernVal.document.volumes[0]?.max, [10, 4, 8]);
assert.deepEqual(
  [tavernVal.document.zones[0]?.enclosure.kind, tavernVal.document.zones[0]?.enclosure.enclosed],
  ['semi_open', false],
);
assert.equal(
  JSON.stringify(tavernVal.document),
  JSON.stringify(
    validateHooksUnit(parsedTavern.unit, {
      importedUnits,
      validParentIds: { rooms: ['bedroom', 'taproom'] },
    }).document,
  ),
);

const tplVal = validateHooksUnit(
  parseHooksSource(
    'ashfox 1\nstructure camp { import "../modules/game_world.ashfox" as game; anchor camp_loot : game.LootSpawn { at = (2b, 0b, 3b); facing = east; tier = rare; table = "br:camp"; } }',
    'camp.ashfox',
  ).unit,
  { importedUnits },
);
assert.ok(tplVal.ok && tplVal.document.anchors[0]?.mcBlock === 'minecraft:chest[facing=east]');

// Facing / normal equivalence & invalid facing/normal diagnostics.
const facingCases = [
  { name: 'down', normal: [0, -1, 0], yaw: 0 },
  { name: 'east', normal: [1, 0, 0], yaw: 90 },
  { name: 'north', normal: [0, 0, -1], yaw: 180 },
  { name: 'south', normal: [0, 0, 1], yaw: 0 },
  { name: 'up', normal: [0, 1, 0], yaw: 0 },
  { name: 'west', normal: [-1, 0, 0], yaw: -90 },
];
const compileFacing = (attribute: 'facing' | 'normal') => {
  const parsed = parseHooksSource(
    `ashfox 1\nstructure facing_test {\n${facingCases.map(({ name }) => `anchor ${name}_anchor : std.entry { at = (0, 0, 0); ${attribute} = ${name}; }`).join('\n')}\n}`,
    'facing.ashfox',
  );
  assert.equal(parsed.ok, true);
  const res = validateHooksUnit(parsed.unit);
  assert.equal(res.ok, true);
  return res.document;
};
const facingDocument = compileFacing('facing');
const normalDocument = compileFacing('normal');
assert.deepEqual(
  facingDocument.anchors.map(({ id, normal, rotation }) => ({ id, normal, rotation })),
  facingCases.map(({ name, normal, yaw }) => ({
    id: `${name}_anchor`,
    normal,
    rotation: [0, yaw, 0],
  })),
);
assert.equal(JSON.stringify(normalDocument), JSON.stringify(facingDocument));
assert.equal(JSON.stringify(compileFacing('normal')), JSON.stringify(normalDocument));

for (const [attribute, name, message, hint] of [
  ['facing', 'nort', 'Invalid facing. Did you mean "north"?', "Hint: run 'ashfox docs hooks'"],
  ['normal', 'nort', 'Expected 2D or 3D vector.', undefined],
  ['normal', 'constructor', 'Expected 2D or 3D vector.', undefined],
] as const) {
  const line = `  anchor test : std.entry { at = (0, 0, 0); ${attribute} = ${name}; }`;
  const header = 'ashfox 1\nstructure facing_test {\n';
  const invalid = parseHooksSource(`${header}${line}\n}`, 'facing.ashfox');
  const d = invalid.diagnostics[0];
  assert.ok(
    !invalid.ok &&
      d?.code === 'hooks.syntax' &&
      d.message === message &&
      d.hint === hint &&
      d.token === name &&
      d.line === 3,
  );
  assert.equal(d.span.start.offset, header.length + line.indexOf(name));
  assert.equal(d.span.end.offset, header.length + line.indexOf(name) + name.length);
}

// Cue range, meta, 2D sprite hooks, inline schema, legacy header, and std schemas.
const mixedVal = validateHooksUnit(
  parseHooksSource(
    `ashfox 1\nexport schema custom.Tag : anchor | meta { field rank : int(1..5) = 2; }\nanchor muzzle : custom.Tag { bone = hand_right; at = (4, 8); }\ncue swing_window : game.MeleeHitbox { clip = attack; at = 180ms..0.34s; arc_deg = 120deg; damage = 28; sfx = "sword_slash"; }\nmeta hearing : game.AiHearing { target = sword_slash; radius = 22.0; alert_level = high; }`,
    'actors/goblin.ashfox',
  ).unit,
  { schemas: parsedRules.unit.schemas.map((s) => ({ ...s, id: `game.${s.name}` })) },
);
assert.ok(mixedVal.ok);
assert.deepEqual(
  [
    mixedVal.document.anchors[0]?.space,
    mixedVal.document.anchors[0]?.bone,
    mixedVal.document.cues[0]?.from,
    mixedVal.document.cues[0]?.to,
    mixedVal.document.meta[0]?.props.alert_level,
  ],
  ['2d', 'hand_right', 0.18, 0.34, 'high'],
);

const parsedHost = parseHooksSource(
  'ashfox 1\nstructure hut { palette { stone = stone; } schema LocalOnly : anchor { field tag : string; } anchor door : std.entry { at = (1b, 0b, 0b); facing = north; width = 2; } }',
  'hut.ashfox',
  { allowHostStatements: true },
);
assert.ok(
  parsedHost.ok &&
    parsedHost.unit.schemas[0]?.inline === true &&
    parsedHost.unit.schemas[0]?.exported === false,
);
const legacyHeader = parseHooksSource(`ashfox${'-model'} 1\nmodule legacy {}`, 'legacy.ashfox');
assert.ok(!legacyHeader.ok && legacyHeader.diagnostics[0]?.code === 'hooks.syntax');

assert.equal(STD_SCHEMAS.length, 12);
for (const id of [
  'std.entry',
  'std.road',
  'std.wall_join',
  'std.courtyard',
  'std.sit',
  'std.door_hinge',
  'std.door_slide',
  'std.toggle_light',
  'std.station',
  'std.hitbox',
  'std.sfx',
  'std.ArmorPieceMeta',
]) {
  assert.ok(getStdSchema(id), `Missing std schema ${id}`);
}
const stdStructUsage = validateHooksUnit(
  parseHooksSource(
    'ashfox 1\nstructure std_struct { anchor front_door : std.entry { at = (0b, 0b, 0b); facing = north; } anchor east_road : std.road { at = (5b, 0b, 0b); facing = east; } anchor seam : std.wall_join { at = (0b, 0b, 5b); } anchor seat_1 : std.sit { at = (2b, 0b, 2b); pose = bench; } anchor hinge_1 : std.door_hinge { at = (0b, 0b, 0b); side = right; swing_deg = 110deg; } }',
    'std_struct.ashfox',
  ).unit,
);
assert.ok(
  stdStructUsage.ok &&
    stdStructUsage.document.anchors.find((a) => a.id === 'seat_1')?.props.height_offset === 0.5,
);
assert.equal(
  validateHooksUnit(
    parseHooksSource(
      'ashfox 1\nmodel std_model { volume body_box : std.hitbox { from = (-1u, 0u, -1u); to = (1u, 2u, 1u); role = hurtbox; } cue footstep : std.sfx { clip = walk; at = 0.2s; sound = "stone_step"; } }',
      'std_model.ashfox',
    ).unit,
  ).ok,
  true,
);

// Closed validation failures, import cycles, syntax recovery, transform propagation & multi-file diagnostics.
const badVal = validateHooksUnit(
  parseHooksSource(
    `ashfox 1\nstructure bad_struct {\n  import "../modules/game_world.ashfox" as game;\n  import "../modules/game_world.ashfox" as game;\n  anchor bad_1 : game.LootSpawn { room = missing_room; at = (0b, 0b, 0b); tier = mythic; chance = 1.5; count = 1.5; respawn = 12deg; unknown_key = 123; prefab = "has spaces"; }\n  anchor bad_1 : game.StormShelter { at = (0b, 0b, 0b); label = "wrong target"; }\n  anchor bad_enum : game.LootSpawn { tier = "epic"; table = "t"; }\n  volume bad_vol : game.StormShelter { from = (5b, 0b, 0b); to = (1b, 2b, 2b); }\n  cue bad_cue : game.MeleeHitbox { at = 0.1s; from = 0.2s; to = 0.1s; frame = 1.5; sfx = "hit"; }\n  target missing_target { minecraft = "BAD_STATE"; }\n}`,
    'bad.ashfox',
  ).unit,
  { importedUnits, validParentIds: { rooms: ['taproom'] } },
);
assert.equal(badVal.ok, false);
const codes = new Set(badVal.diagnostics.map((d) => d.code));
for (const expected of [
  'hooks.duplicate-import',
  'hooks.unknown-parent',
  'hooks.invalid-union-value',
  'hooks.out-of-range',
  'hooks.invalid-property-type',
  'hooks.invalid-property-unit',
  'hooks.unknown-property',
  'hooks.invalid-asset-ref',
  'hooks.missing-required-property',
  'hooks.duplicate-id',
  'hooks.schema-target-mismatch',
  'hooks.invalid-volume-bounds',
  'hooks.invalid-cue-timing',
  'hooks.unknown-mc-block-target',
  'hooks.invalid-mc-block',
]) {
  assert.ok(codes.has(expected), expected);
}
assert.ok(badVal.diagnostics.every((d) => d.file === 'bad.ashfox' && d.line > 0 && d.column > 0));

const cycA = parseHooksSource('ashfox 1\nimport "b.ashfox" as b;', 'a.ashfox').unit;
const cycB = parseHooksSource('ashfox 1\nimport "a.ashfox" as a;', 'b.ashfox').unit;
assert.ok(
  validateHooksUnit(cycA, {
    importedUnits: { 'b.ashfox': cycB, 'a.ashfox': cycA },
  }).diagnostics.some((d) => d.code === 'hooks.import-cycle'),
);
assert.equal(isValidAssetReference('models/chest.ashfox'), true);
assert.equal(isValidAssetReference('bad ref with spaces'), false);
const synErr = parseHooksSource('ashfox 1\nanchor broken : { }', 'broken.ashfox');
assert.ok(
  !synErr.ok &&
    synErr.diagnostics[0]?.file === 'broken.ashfox' &&
    synErr.diagnostics[0]?.line === 2,
);

const xformDoc = validateHooksUnit(
  parseHooksSource(
    'ashfox 1\nanchor hand_tip : std.entry { bone = hand; at = (1, 0, 0); facing = north; }\nanchor room_loot : std.sit { room = hall; at = (2, 1, 3); facing = north; }\nvolume hit : std.hitbox { bone = hand; from = (0, 0, 0); to = (2, 2, 4); }\nzone hall_zone { enclosure = enclosed; from = (0, 0, 0); to = (4, 3, 6); }',
    'xform.ashfox',
  ).unit,
).document;
const boneOut = propagateHooksTransforms(xformDoc, {
  bones: {
    arm: { id: 'arm', translation: [0, 10, 0], rotation: [0, 90, 0] },
    hand: { id: 'hand', parentId: 'arm', translation: [2, 0, 0] },
  },
  floors: { ground: { id: 'ground', y: 4, height: 4 } },
  rooms: { hall: { id: 'hall', parentId: 'ground', min: [10, 0, 20], max: [18, 4, 28] } },
});
assert.deepEqual(boneOut.anchors.find((a) => a.id === 'hand_tip')!.position, [0, 10, -3]);
assert.deepEqual(boneOut.anchors.find((a) => a.id === 'hand_tip')!.normal, [-1, 0, 0]);
assert.deepEqual(boneOut.anchors.find((a) => a.id === 'room_loot')!.position, [12, 5, 23]);
const translatedOut = propagateHooksTransforms(xformDoc, {
  postTransforms: [{ kind: 'translate', offset: [100, 0, 200] }],
});
assert.deepEqual(
  [translatedOut.zones[0]!.min, translatedOut.zones[0]!.max],
  [
    [100, 0, 200],
    [104, 3, 206],
  ],
);
const rotVol = propagateHooksTransforms(xformDoc, {
  postTransforms: [
    { kind: 'rotate', degrees: [0, 45, 0] },
    { kind: 'mirror', axis: 'x', center: 0 },
  ],
}).volumes[0]!;
assert.ok(rotVol.max[0] - rotVol.min[0] > 4);
assert.deepEqual(rotVol.obb.halfExtents, [1, 1, 2]);
assert.deepEqual(
  detectTransformCycles({
    bones: {
      a: { id: 'a', parentId: 'b', translation: [0, 0, 0] },
      b: { id: 'b', parentId: 'a', translation: [0, 0, 0] },
    },
  }),
  ['bone:a', 'bone:b'],
);

const invalidDefaults = (name: string, count: number) =>
  parseHooksSource(
    `ashfox 1 module ${name} { export schema Test : anchor { ${Array.from({ length: count }, (_, i) => `field n${i} : int(1..8) = 9;`).join(' ')} } }`,
    `${name}.ashfox`,
  ).unit;
const importing = parseHooksSource(
  'ashfox 1 structure demo { import "a.ashfox" as a; import "b.ashfox" as b; }',
);
for (const count of [1, 21]) {
  const { diagnostics } = validateHooksUnit(importing.unit, {
    importedUnits: { 'a.ashfox': invalidDefaults('a', count), 'b.ashfox': invalidDefaults('b', 1) },
  });
  assert.deepEqual(
    diagnostics.map((d) => d.file),
    [...Array(Math.min(count, 20)).fill('a.ashfox'), 'b.ashfox'],
  );
  assert.ok(diagnostics.every((d) => d.code === 'hooks.out-of-range'));
  const first = diagnostics[0]!,
    last = diagnostics.at(-1)!;
  assert.equal(first.span.start.offset, last.span.start.offset);
  const hole = { ...first, code: 'program.expected-expression' };
  assert.deepEqual(rootDiagnostics([first, hole, last]), [hole, last]);
}

// Schema usage modularity & O(n) scaling.
{
  const modFile = (id: string, schemas: readonly string[], body = ''): ModularityFileInput => ({
    path: `modules/${id}.ashfox`,
    source: `ashfox 1\nmodule ${id} {\n${schemas.map((n) => `  export schema ${n} : anchor { field label : string; }`).join('\n')}\n${body}\n}`,
  });
  const entFile = (
    id: string,
    imports: readonly (readonly [string, string])[],
    refs: readonly string[],
  ): ModularityFileInput => ({
    path: `models/${id}.ashfox`,
    source: `ashfox 1\nmodel ${id} {\n${imports.map(([m, a]) => `  import "../modules/${m}.ashfox" as ${a};`).join('\n')}\n${refs.map((r, i) => `  anchor ${id}_${i} : ${r} { at = (${i}u, 0u, 0u); }`).join('\n')}\n}`,
  });
  const unusedSchemas = (files: readonly ModularityFileInput[]) =>
    checkWorkspaceModularity(files)
      .diagnostics.filter((d) => d.code === 'modular.unused-schema')
      .map((d) => d.token);
  const files = [
    modFile('loot', ['Chest', 'Crate', 'Dead', 'Local'], '  anchor spot : Local { }'),
    modFile('trap', ['Chest', 'Crate', 'Spike']),
    modFile('gate', ['Door', 'Lock']),
    modFile('decoy', ['Other']),
    entFile('fox', [['loot', 'x']], ['x.Chest']),
    entFile('owl', [['trap', 'x']], ['x.Crate']),
    entFile(
      'elk',
      [
        ['loot', 'a'],
        ['trap', 'b'],
        ['trap', 'c'],
      ],
      ['a.Crate', 'b.Spike', 'c.Missing'],
    ),
    entFile('bat', [['decoy', 'gate']], ['gate.Door']),
  ];
  assert.deepEqual(unusedSchemas(files), [
    'modules/decoy.ashfox#schema:decoy.Other',
    'modules/gate.ashfox#schema:gate.Lock',
    'modules/loot.ashfox#schema:loot.Dead',
    'modules/trap.ashfox#schema:trap.Chest',
  ]);
  assert.deepEqual(checkWorkspaceModularity([...files].reverse()), checkWorkspaceModularity(files));
  const mods = [modFile('loot', ['Chest']), modFile('trap', ['Spike'])];
  assert.equal(unusedSchemas(mods).length, 2);
  assert.deepEqual(
    checkWorkspaceModularity(mods, { ignoreUnreferencedModuleExportsWhenNoEntries: true })
      .diagnostics,
    [],
  );

  const probesFor = (count: number): number => {
    const ids = Array.from({ length: count }, (_, i) => `m${String(i).padStart(4, '0')}`);
    const wsFiles = [
      ...ids.map((id) => modFile(id, ['Used', 'DeadA', 'DeadB'])),
      ...Array.from({ length: count / 50 }, (_, hub) => {
        const imp = ids.slice(hub * 50, (hub + 1) * 50);
        return entFile(
          `hub${hub}`,
          imp.map((id) => [id, `${id}_ref`] as const),
          imp.map((id) => `${id}_ref.Used`),
        );
      }),
    ];
    const origHas = Set.prototype.has;
    let probes = 0,
      unused: readonly string[] = [];
    Set.prototype.has = function (this: Set<unknown>, value: unknown): boolean {
      probes += 1;
      return origHas.call(this, value);
    };
    try {
      unused = unusedSchemas(wsFiles);
    } finally {
      Set.prototype.has = origHas;
    }
    assert.deepEqual(
      unused,
      ids.flatMap((id) => ['DeadA', 'DeadB'].map((n) => `modules/${id}.ashfox#schema:${id}.${n}`)),
    );
    return probes;
  };
  const [small, large] = [probesFor(200), probesFor(400)];
  assert.ok(large <= small * 2.1, `${small} vs ${large}`);
}

// Hook unit normalization, range bounds, precision & SDK float checks.
{
  const parseField = (type: string, fallback?: string, assigned?: string) =>
    parseHooksSource(
      `ashfox 1\nmodel probe { schema Probe : anchor { field value : ${type}${fallback ? ` = ${fallback}` : ''}; } anchor first : Probe { at = (0u, 0u, 0u); ${assigned ? `value = ${assigned};` : ''} } anchor second : Probe { at = (1u, 0u, 0u); ${assigned ? `value = ${assigned};` : ''} } }`,
      'probe.ashfox',
    );
  const compileField = (type: string, fallback?: string, assigned?: string) => {
    const parsed = parseField(type, fallback, assigned);
    assert.equal(parsed.ok, true, JSON.stringify(parsed.diagnostics));
    const { document, diagnostics } = validateHooksUnit(parsed.unit);
    return {
      codes: [...new Set(diagnostics.map((d) => d.code))],
      tokens: [...new Set(diagnostics.map((d) => d.token))],
      values: document.anchors.map((a) => a.props.value),
      schemas: parsed.unit.schemas,
    };
  };
  for (const [type, literals, expected] of [
    ['second', ['250ms', '0.25s', '0.25'], 0.25],
    ['ms', ['0.25s', '250ms', '250'], 250],
    ['hz', ['1.5khz', '1500hz', '1500'], 1500],
    ['khz', ['1500hz', '1.5khz', '1.5'], 1.5],
    ['ms', ['1.001s', '1001ms'], 1001],
    ['second', ['0.0003ms', '0.0000003s'], 3e-7],
    ['second', ['-250ms', '-0.25s'], -0.25],
    ['second', ['0ms', '-0ms', '0s'], 0],
  ] as const) {
    const sdk = new Set<string>();
    for (const lit of literals) {
      assert.deepEqual(compileField(type, undefined, lit).values, [expected, expected]);
      const def = compileField(type, lit);
      assert.deepEqual(def.codes, []);
      assert.deepEqual(def.values, [expected, expected]);
      sdk.add(
        [emitThreeHookSchemas, emitUnityHookSchemas, emitGodotHookSchemas]
          .map((e) => [e(def.schemas)].flat().join('\n'))
          .join('\n'),
      );
    }
    assert.ok(sdk.size === 1 && [...sdk][0]!.includes(`@default ${expected} `));
  }
  for (const [type, inside, outside] of [
    ['second(0..1)', ['0ms', '250ms', '1000ms', '1s'], ['1001ms', '1.001s', '-1ms']],
    ['second(0ms..1000ms)', ['0.25s', '1000ms', '1'], ['1001ms', '1.001s', '-0.001s']],
    ['ms(100..1001)', ['0.1s', '1.001s', '1001ms'], ['0.099s', '99ms', '1.002s']],
    ['hz(20..1500)', ['0.02khz', '1.5khz'], ['0.019khz', '1.501khz', '1501hz']],
    ['khz(20hz..1500hz)', ['20hz', '1.5khz'], ['19hz', '1501hz', '1.501khz']],
  ] as const) {
    for (const lit of inside) {
      assert.deepEqual(compileField(type, undefined, lit).codes, []);
      assert.deepEqual(compileField(type, lit).codes, []);
    }
    for (const lit of outside) {
      for (const r of [compileField(type, undefined, lit), compileField(type, lit)]) {
        assert.deepEqual(r.codes, ['hooks.out-of-range']);
        assert.deepEqual(r.tokens, ['value']);
      }
      assert.deepEqual(compileField(type, undefined, lit).values, [undefined, undefined]);
    }
  }
  for (const [type, lit] of [
    ['second', '250hz'],
    ['khz', '250ms'],
    ['unit', '1b'],
  ] as const) {
    for (const r of [compileField(type, undefined, lit), compileField(type, lit)])
      assert.deepEqual(r.codes, ['hooks.invalid-property-unit']);
  }
  const badBound = parseField('second(0s..5hz)', '1s');
  assert.ok(
    !badBound.ok &&
      badBound.diagnostics[0]!.code === 'hooks.invalid-unit' &&
      badBound.diagnostics[0]!.token === '5hz',
  );
  for (const lit of ['1.0000000000000001s', '1000.0000000000001ms'] as const) {
    assert.deepEqual(
      compileField('ms(1000.0000000000001ms..1001ms)', undefined, lit).values,
      [1000.0000000000001, 1000.0000000000001],
    );
    assert.deepEqual(
      compileField('ms(1000.0000000000001ms..1001ms)', lit).values,
      [1000.0000000000001, 1000.0000000000001],
    );
    assert.deepEqual(compileField('ms(1.0000000000000001s..1.001s)', undefined, lit).codes, []);
  }
  for (const lit of ['1s', '1000ms'] as const) {
    assert.deepEqual(compileField('ms(1.0000000000000001s..1.001s)', undefined, lit).codes, [
      'hooks.out-of-range',
    ]);
    assert.deepEqual(compileField('ms(1000.0000000000001ms..1001ms)', lit).codes, [
      'hooks.out-of-range',
    ]);
  }
  const ovf = `1${'0'.repeat(306)}s`;
  for (const r of [
    parseField(`ms(0ms..${ovf})`),
    parseField(`ms(-${ovf}..0ms)`),
    parseField('ms', ovf),
  ]) {
    assert.ok(!r.ok && r.diagnostics[0]!.code === 'hooks.out-of-range');
  }
  assert.deepEqual(compileField('ms', undefined, ovf).codes, ['hooks.invalid-property-type']);
  const expSec = `1${'0'.repeat(18)}s`;
  const unityCs = emitUnityHookSchemas(compileField(`ms(0ms..${expSec})`, expSec).schemas).join(
    '\n',
  );
  assert.ok(
    unityCs.includes('[global::UnityEngine.Range(0.0f, 1e+21f)]') &&
      unityCs.includes('= 1e+21f;') &&
      !unityCs.includes('1e+21.0f'),
  );
  const uOvf = `1${'0'.repeat(36)}s`;
  const uDef = compileField('ms', uOvf),
    uUp = compileField(`ms(0ms..${uOvf})`, '0ms'),
    uLo = compileField(`ms(-${uOvf}..0ms)`, '0ms');
  const bSch = uDef.schemas[0]!,
    bFld = bSch.fields[0]!;
  const withFT = (type: typeof bFld.type) => [
    { ...bSch, fields: [{ ...bFld, type, defaultValue: undefined }] },
  ];
  for (const schemas of [
    uDef.schemas,
    uUp.schemas,
    uLo.schemas,
    withFT({ kind: 'float', min: 1e39 }),
    withFT({ kind: 'float', max: 1e39 }),
  ]) {
    assert.throws(
      () => emitUnityHookSchemas(schemas),
      (e: unknown) =>
        e instanceof SourceInputError &&
        e.diagnostics[0]!.code === 'hooks.out-of-range' &&
        e.diagnostics[0]!.file === 'probe.ashfox' &&
        /1e\+39/.test(e.diagnostics[0]!.message),
    );
  }
  assert.deepEqual([uDef.codes, uUp.codes, uLo.codes], [[], [], []]);
  assert.equal(convertHookNumber('1.0000000000000001', 'second', 'ms'), 1000.0000000000001);
  assert.equal(convertHookNumber(1e-7, 'ms', 'second'), 1e-10);
  assert.equal(convertHookNumber(1e21, 'second', 'ms'), 1e24);
  assert.equal(convertHookNumber(1, 'block', 'unit'), undefined);
}

// Hook frame units, centred structure frame, GLB/socket parity, and rig anchors/sockets.
{
  const modelAt = (vec: string) =>
    parseHooksSource(`ashfox 1\nmodel m { anchor a : std.entry { at = ${vec}; } }`, 'm.ashfox');
  const blocks = modelAt('(1b, 0b, 0b)');
  assert.deepEqual(blocks.diagnostics, []);
  assert.deepEqual(blocks.unit.anchors[0]?.at, modelAt('(16u, 0u, 0u)').unit.anchors[0]?.at);
  assert.deepEqual(blocks.unit.anchors[0]?.at, [16, 0, 0]);
  assert.ok(modelAt('(1b, 2u, 0)').diagnostics.some((d) => d.code === 'hooks.mixed-unit'));
  assert.ok(
    parseHooksSource(
      'ashfox 1\nstructure s { anchor a : std.entry { at = (4u, 0u, 0u); } }',
      's.ashfox',
    ).diagnostics.some((d) => d.code === 'hooks.invalid-unit'),
  );

  const pkg = (name: string, root: string, entry: string) => ({
    name,
    root,
    manifest: {
      format: 'ashfox-package',
      version: 1,
      entries: [{ name: entry, path: `${entry}.ashfox` }],
      modules: [],
      dependencies: [],
    },
  });
  const cfg = JSON.stringify({
    format: 'ashfox-workspace',
    version: 1,
    name: 'hook-frame',
    packages: [
      pkg('structures', 'assets/structures', 'hut'),
      pkg('models', 'assets/models', 'knight'),
    ],
    include: ['assets/**/*.ashfox'],
    ignore: [],
    build: { directory: 'dist/build' },
    exports: [],
  });
  const files: DirectoryFile[] = [
    {
      path: 'assets/structures/hut.ashfox',
      source: `ashfox 1\nstructure hut { density = 2; seed = 7; size = (9b, 6b, 9b); palette { stone = stone_bricks; plank = oak_planks; } floor ground { at = 0b; height = 4b; room cell { from = (1b, 1b); size = (7b, 6b); floor = plank; wall = stone; ceiling = plank; volume nook : std.hitbox { from = (0b, 0b, 0b); size = (2b, 2b, 2b); } } } anchor main_door : std.entry { room = cell; wall = south; normal = south; pool = "v:streets"; target = "road_join"; } zone yard : std.courtyard { from = (1b, 0b, 7b); to = (7b, 3b, 8b); enclosure = semi_open; shape = rect; pool = "yard"; } anchor side_door : std.entry { at = (8b, 1b, 4b); facing = east; pool = "v:streets"; target = "road_join"; } }`,
    },
    {
      path: 'assets/models/knight.ashfox',
      source: `ashfox 1\nmodel knight { resource HelmSocket : socket_contract {} resource KnightRig : rig_contract { joint root { parent = none; role = root; channels = rotation; } joint head { parent = root; role = head; channels = rotation; } anchor crest_tip { joint = head; offset = (0u, 6u, 0u); } socket head_helm: HelmSocket { joint = head; capacity = one; frame { at = (0u, 4u, 0u); x_axis = (0, 0, -1); y_axis = (0, 1, 0); z_axis = (1, 0, 0); } } } skeleton KnightSkeleton : KnightRig { bind root { parent_origin = (0u, 0u, 0u); } bind head { parent_origin = (0u, 10u, 0u); } } resource KnightSurface : surface_contract { chart helmet { layout = box; coverage = opaque; } chart body { layout = box; coverage = opaque; } material = opaque; } surface plate: KnightSurface { material = opaque; texture atlas { density = 2; background = shade; background_alpha = 255; palette { shade = #2b303a; steel = (#5c6678, #8d9bb0, #c8d4e6); } stamp pair { size = (4px, 2px); rect iris { at = (0px, 0px); size = (2px, 2px); mirror = x; fill = shade; } dot glint { at = (0px, 0px); mirror = x; fill = steel; } } chart body { layout = box; fill = steel; grain = soft; } chart helmet { layout = box; fill = steel; grain = soft; face north { stamp pair { at = (2px, 3px); } } } } } component KnightBody { requires rig skeleton: KnightRig; requires surface skin: KnightSurface; bind bone root to skeleton.root; bind bone head to skeleton.head; geometry { bone root { cube torso { at = (-2u, 0u, -2u); size = (4u, 4u, 4u); surface = skin.body; } } bone head { cube skull { at = (-2u, 4u, -2u); size = (4u, 4u, 4u); surface = skin.helmet; } } } } settings { density = 16; forward = north; profile = prop; } skeleton = KnightSkeleton; use model : KnightBody { skeleton = KnightRig; skin = plate; } }`,
    },
  ];
  const near = (a: readonly number[], b: readonly number[], what: string) => {
    assert.equal(a.length, b.length, what);
    a.forEach((v, i) => assert.ok(Math.abs(v - b[i]!) < 1e-6, `${what}: ${a} vs ${b}`));
  };
  registerTest(
    (async () => {
      const ws = compileDirectoryWorkspace(cfg, files);
      assert.ok(ws.ok, ws.ok ? '' : JSON.stringify(ws.diagnostics));
      const struct = ws.products.find((p) => p.kind === 'structure');
      const model = ws.products.find((p) => p.kind === 'model');
      assert.ok(struct?.kind === 'structure' && model?.kind === 'model');
      const product = struct.structure,
        hooks = product.hooks!,
        [w, , d] = product.grid.size;
      const cell = product.grid.rooms.find((r) => r.name === 'cell')!;
      near(
        hooks.anchors.find((a) => a.id === 'main_door')!.position,
        [
          Math.floor((cell.from[0] + cell.to[0]) / 2) + 0.5 - w / 2,
          cell.from[1] + 1,
          cell.to[2] + 0.5 - d / 2,
        ],
        'main_door',
      );
      const bundle = await exportStructureGltfResolved(product, 'hut', testStructureSource('hut'));
      const glb = bundle.files.find((f) => f.path === 'hut.glb');
      assert.ok(glb?.kind === 'binary');
      const gltf = JSON.parse(
        Buffer.from(glb.data.subarray(20, 20 + Buffer.from(glb.data).readUInt32LE(12))).toString(
          'utf8',
        ),
      ) as {
        nodes: { name?: string; translation?: number[] }[];
        extras: { ashfox: { hooks: typeof hooks } };
      };
      assert.equal(product.playableMeta.sockets.length, 2);
      for (const s of product.playableMeta.sockets) {
        near(hooks.anchors.find((a) => a.id === s.id)!.position, s.position, s.id);
        near(
          gltf.nodes.find((n) => n.name === `anchor_${s.id}`)!.translation ?? [0, 0, 0],
          s.position,
          s.id,
        );
        near(
          gltf.extras.ashfox.hooks.anchors.find((a) => a.id === s.id)!.position,
          s.position,
          s.id,
        );
      }
      near(
        hooks.volumes.find((v) => v.id === 'nook')!.min,
        [cell.from[0] - w / 2, cell.from[1], cell.from[2] - d / 2],
        'nook',
      );
      near(hooks.zones.find((z) => z.id === 'yard')!.min, [1 - w / 2, 0, 7 - d / 2], 'yard');
      assert.deepEqual(gltf.extras.ashfox.hooks.volumes, hooks.volumes);
      const mh = model.hooks!;
      const crest = mh.anchors.find((a) => a.id === 'crest_tip')!,
        helm = mh.anchors.find((a) => a.id === 'head_helm')!;
      assert.ok(
        crest.schema === 'rig.anchor' &&
          crest.bone === 'head' &&
          helm.schema === 'rig.socket' &&
          helm.props.contract === 'HelmSocket',
      );
      near(crest.position, [0, 16, 0], 'crest');
      near(helm.position, [0, 14, 0], 'helm pos');
      near(helm.rotation, [0, 90, 0], 'helm rot');
      const runtime = generateRuntimeSdk('three')[0]!.content;
      assert.ok(!runtime.includes('SOCKET_BONE_FALLBACKS') && runtime.includes('Unknown socket'));
    })(),
  );
}
