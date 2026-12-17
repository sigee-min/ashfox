import assert from 'node:assert/strict';
import {
  compileAssetWorkspaceEntry,
  describeVirtualModule,
  extractSourceImports,
  inspectNativeSource,
} from '../../src';
import { createSpriteWorkspaceCache } from '../../src/compiler/directory/cache';
import { prepareDirectorySound } from '../../src/compiler/directory/sound';
import { compileWorkspaceSprite } from '../../src/compiler/directory/spriteProducts';
import { compileDirectoryStructure } from '../../src/compiler/directory/structure';
import { compileDirectoryVfx } from '../../src/compiler/directory/vfx';
import { analyzeModularityFile } from '../../src/hooks/modularityScan';
import type { DirectoryFile } from '../../src/project/directory/contract';
import { parseAssetSource } from '../../src/project/program/asset/parse';
import type { AshfoxNumberExpr } from '../../src/project/program/syntax/blockAst';
import { decodeUnitNumber } from '../../src/project/program/syntax/blockLowering';
import { parseAshfoxProgram } from '../../src/project/program/syntax/blockParser';
import { lexProgramSource, programTopKind } from '../../src/project/program/syntax/lex';
import { SourceInputError } from '../../src/project/source/failure';
import { workspaceFixture } from '../project/workspace/fixtures';

for (const source of [
  'ashfox 1 // comment before the kind\nmodel M { }',
  'ashfox 1 module M { import "lib" { a, b }; }',
  'ashfox 1 world W { invalid @ }',
  'ashfox 1',
  '',
]) {
  assert.equal(programTopKind(source), lexProgramSource(source).tokens[2]?.value);
}

// 1. Lexer: header, ranges, colors, units
{
  const lexed = lexProgramSource(
    'ashfox 1\nmodel x { r = 7..18; t = 0.10s..0.34s; a = -45deg..65deg; }',
  );
  assert.equal(lexed.diagnostics.length, 0);
  assert.deepEqual(
    lexed.tokens.slice(0, 3).map((t) => t.value),
    ['ashfox', '1', 'model'],
  );
  const vals = lexed.tokens.map((t) => `${t.kind}:${t.value}`);
  for (const v of [
    'number:7',
    'symbol:..',
    'number:18',
    'number:0.10s',
    'number:0.34s',
    'symbol:-',
    'number:45deg',
    'number:65deg',
  ])
    assert.ok(vals.includes(v), v);
  const colors = lexProgramSource('ashfox 1\nmodel c { a = #FF8800; b = #ff8800aa; }');
  assert.equal(colors.diagnostics.length, 0);
  for (const hex of ['#ff8800', '#ff8800aa'])
    assert.equal(colors.tokens.find((t) => t.kind === 'color' && t.value === hex)?.value, hex);
  for (const bad of ['#12345', '#1234567', '#123456789'])
    assert.ok(
      lexProgramSource(`ashfox 1\nmodel c { a = ${bad}; }`).diagnostics.some(
        (d) => d.code === 'program.invalid-color',
      ),
      bad,
    );
  assert.equal(
    lexProgramSource(
      'ashfox 1\nsound u { a = 1s; b = 4ms; c = 90deg; d = 2.5u; e = 16px; f = 3b; g = 680hz; h = -1.5db; i = -13lufs; j = 12st; k = -65cents; l = 45%; }',
    ).diagnostics.length,
    0,
  );
  for (const bad of ['0.25ratio', '16tx'])
    assert.ok(
      lexProgramSource(`ashfox 1\nmodel u { a = ${bad}; }`).diagnostics.some(
        (d) => d.code === 'program.invalid-number-unit',
      ),
      bad,
    );
}

// 2. Unified LL(1) blockParser across all 6 domains + optional hook fields
{
  const modSrc =
    'ashfox 1\nmodule game_world { export schema LootSpawn : anchor { field tier : enum(common, rare, epic) = common; field respawn : second = 120s; target { minecraft = "minecraft:chest[facing=${facing}]"; } } }';
  for (const [kind, src, file] of [
    [
      'model',
      'ashfox 1\nmodel fox { import "./rig.ashfox" as rig; import "./surface.ashfox" as surface; import "./body.ashfox" as body; settings { density = 16; forward = north; profile = creature; } skeleton = rig.CreatureSkeleton; motions = [rig.idle, rig.run, rig.pounce]; use body.FoxBody { skeleton = rig.CreatureRig; skin = surface.russet; } }',
      'fox.ashfox',
    ],
    [
      'sprite',
      'ashfox 1\nsprite icon_probe { import "../module/shared.ashfox" as shared; profile = item; canvas = (32px, 32px); polygon blade_body { points = [(11px, 16px), (15px, 20px), (26px, 9px)]; material = shared.steel; shade { form = bevel; light = top_left; contrast = 2; } pattern gradient { axis = radial; to_material = shared.steel_edge; dither = false; } } outline edge { mode = sel_out; strength = 2; inner_rim = true; } }',
      'sword.ashfox',
    ],
    [
      'structure',
      'ashfox 1\nstructure room_probe { import "../std/arch/medieval.ashfox" as med; density = 2; seed = 404; size = (19b, 22b, 17b); outputs = [java_structure, glb]; palette { stone_brick = mix(stone_bricks * 75%, mossy_stone_bricks * 25%); oak_floor = oak_planks; } floor ground { at = 0b; height = 5b; room taproom { from = (1b, 1b); size = (15b, 9b); kind = tavern; floor = oak_floor; zone hearth_lounge { from = (1b, 1b); size = (6b, 5b); floor_offset = -0.25b; } } facade taproom.south { door main { at = 2b; size = (2b, 2b); hinge = left; porch { depth = 2b; } } } } }',
      'room_probe.ashfox',
    ],
    [
      'vfx',
      'ashfox 1\nvfx spark_probe { import "../std/vfx/palettes.ashfox" as pal; duration = 0.65s; fps = 30; loop = once; palette = pal.EmberSolar; element main_slash : slash_arc { time = 0.10s..0.34s; blend = additive; radius = 7u..18u; arc = -75deg..95deg; rotation_y = -35deg -> 115deg snap; curve_test = 0u -> 6.5u cubic_bezier(0.2, 0, 0.8, 1) -> 0u; } emitter sparks : voxel_burst { time = 0.13s..0.62s; count = 28; size_over_life = 1.2u -> 0.9u -> 0u; color_over_life = core -> mid -> edge; } }',
      'cleave.ashfox',
    ],
    ['module', modSrc, 'game_world.ashfox'],
  ] as const) {
    const r = parseAshfoxProgram(src, file);
    assert.ok(r.diagnostics.length === 0 && r.file?.top.kind === kind, kind);
  }
  const soundRes = parseAshfoxProgram(
    'ashfox 1\nsound swing_probe { import "../std/audio/foley.ashfox" as foley; profile = impact; duration = 0.56s; seed = 5193; space { preset = courtyard; mix = 16%; } voice air_slice : whoosh { velocity = 1.2; filter : bandpass { cutoff = 1800hz -> 8800hz ease_out -> 950hz; q = 1.1; } highpass = 85hz; gain { env = ad; attack = 6ms; peak = 0.96; curve = exp; } } seq slash { start = 10ms; step whoosh { voice = air_slice; at = 0ms; duration = 0.34s; vary_gain = 90%..110%; } step edge { voice = air_slice; at = 10ms; duration = 0.38s; vary_pitch = -65cents..65cents; } } master { target = -13lufs; peak = -1.5db; punch = 45%; air = 25%; limit = true; } }',
    'slash.ashfox',
  );
  assert.ok(soundRes.diagnostics.length === 0 && soundRes.file?.top.kind === 'sound');
  const voice = soundRes.file!.top.block.statements.find(
    (s) => s.kind === 'named-block' && s.blockKind === 'voice',
  );
  const filter =
    voice?.kind === 'named-block'
      ? voice.block.statements.find((s) => s.kind === 'named-block' && s.blockKind === 'filter')
      : undefined;
  const cutoff =
    filter?.kind === 'named-block'
      ? filter.block.statements.find((s) => s.kind === 'assign' && s.path === 'cutoff')
      : undefined;
  assert.ok(
    cutoff?.kind === 'assign' &&
      cutoff.value.kind === 'transition' &&
      cutoff.value.steps.length === 3 &&
      cutoff.value.steps[1]?.easing?.name === 'ease_out',
  );

  assert.equal(
    parseAshfoxProgram(
      modSrc.replace('field respawn', 'field prefab? : asset;\n    field respawn'),
      'game_world.ashfox',
    ).diagnostics.length,
    0,
  );
  for (const bad of ['size? = 2;', 'field ? : asset;', 'field a : asset?;'])
    assert.ok(
      parseAshfoxProgram(modSrc.replace('target', `${bad}\n    target`)).diagnostics.length > 0,
      bad,
    );
}

// 3. Strict rejection of legacy headers, kebab-case, camelCase, double-wrapped asset
for (const bad of [
  'ashfox-' + 'model 1\nmodel x {}',
  'ashfox-' + 'vfx 1\nvfx x {}',
  'ashfox ' + '2\nmodel x {}',
  'ashfox 1\nasset x {}',
]) {
  assert.ok(
    parseAshfoxProgram(bad).diagnostics.length > 0 && parseAssetSource(bad).diagnostics.length > 0,
    bad,
  );
}
for (const bad of [
  'model x { parent-' + 'at = (0u, 0u, 0u); }',
  'model x { background-' + 'alpha = 255; }',
  'model x { to' + 'Material = shared.steel; }',
  'sound x { sample' + 'Rate = 48000hz; }',
  'sprite x { inner' + 'Rim = true; }',
]) {
  assert.ok(parseAshfoxProgram(`ashfox 1\n${bad}`).diagnostics.length > 0, bad);
}
assert.ok(parseAssetSource('ashfox 1\nmodel x { export asset x {} }').diagnostics.length > 0);

// 4. End-to-end model compilation using sensible defaults & snake_case keys
{
  const mainSrc =
    'ashfox 1\nmodel wolf { import "./rig.ashfox" as rig; import "./surface.ashfox" as surface; import "./body.ashfox" as body; settings { density = 16; forward = north; profile = creature; } skeleton = rig.WolfSkeleton; motions = [rig.idle]; use body.WolfBody { skeleton = rig.CreatureRig; skin = surface.coat; } }';
  const compiled = compileAssetWorkspaceEntry(
    workspaceFixture(
      [
        { path: 'wolf/main.ashfox', source: mainSrc },
        {
          path: 'wolf/rig.ashfox',
          source:
            'ashfox 1\nmodule rig { export resource CreatureRig : rig_contract { joint root { role = root; channels = (rotation, scale); } joint head { parent = root; role = head; channels = rotation; } } export skeleton WolfSkeleton : CreatureRig { bind root { parent_origin = (0u, 0u, 0u); } bind head { parent_origin = (0u, 6u, -2u); } } export motion idle : CreatureRig { duration = 1000ms; fps = 20; loop = loop; track head.rotation { key 0s = (0deg, 0deg, 0deg) linear; key 1s = (5deg, 0deg, 0deg) linear; } } }',
        },
        {
          path: 'wolf/surface.ashfox',
          source:
            'ashfox 1\nmodule surface { export resource Fur : surface_contract { chart head { layout = box; size = (16px, 8px); } chart ear { layout = flat; size = (4px, 4px); } material = double; } export surface coat: Fur { material = double; texture atlas { atlas = (32px, 32px); density = 1; background = bg; background_alpha = 255; render_mode = default; palette { bg = #3a231c; ink = #151921; glint = #f8f3eb; coat = (#5c3324, #8c4f37, #bf7252); } stamp glance { size = (4px,2px); rect iris { at = (0px, 0px); size = (1px, 2px); mirror = x; fill = ink; } dot shine { at = (0px,0px); mirror = x; fill = glint; } } chart head { layout = box; at = (0px, 0px); fill = coat; face north { stamp glance { at = (0px,1px); } } } chart ear { layout = flat; at = (0px, 16px); fill = coat; } } } }',
        },
        {
          path: 'wolf/body.ashfox',
          source:
            'ashfox 1\nmodule body { import "./rig.ashfox" as rig; import "./surface.ashfox" as surface; export component WolfBody { requires rig skeleton: rig.CreatureRig; requires surface skin: surface.Fur; bind bone root to skeleton.root; bind bone head to skeleton.head; geometry { bone root { bone head { cube skull { at = (-2u, 0u, -2u); size = (4u, 4u, 4u); surface = skin.head; } plane ear_l { at = (-2.1u, 3u, 0u); size = (4u, 4u); u_axis = (0u, 0u, 1u); v_axis = (0u, 1u, 0u); mirror_x = ear_r; surface = skin.ear; } } } } } }',
        },
      ],
      {
        root: 'wolf',
        packageName: 'wolf',
        entries: [{ name: 'wolf', path: 'main.ashfox' }],
        modules: [
          { subpath: './rig', path: 'rig.ashfox' },
          { subpath: './surface', path: 'surface.ashfox' },
          { subpath: './body', path: 'body.ashfox' },
        ],
      },
    ),
    { packageName: 'wolf', entryName: 'wolf' },
  );
  assert.ok(compiled.ok, compiled.ok ? '' : JSON.stringify(compiled.diagnostics));
  assert.ok(
    Object.values(compiled.model.scene.nodes).some((n) => n.id.includes('ear_r')) &&
      Object.values(compiled.model.animations).some((a) => a.name === 'idle'),
  );
  assert.equal(
    parseAssetSource(mainSrc.replace('skin = surface.coat; }', 'skin = surface.coat; };'))
      .diagnostics.length,
    0,
  );
}
console.log('ashfox 1 unified grammar tests pass');

// 5. Deep nesting guard, ms/% unit decoding & brace/statement string-literal scanners
{
  const deep = `${'('.repeat(5000)}1${')'.repeat(5000)}`,
    unary = `${'-'.repeat(5000)}1`;
  for (const kind of ['model', 'module', 'sprite', 'sound', 'structure', 'vfx', 'world'] as const) {
    for (const expr of [deep, unary]) {
      let thrown: unknown = null;
      try {
        inspectNativeSource(`ashfox 1\n${kind} deep { value = ${expr}; }\n`, `${kind}.ashfox`);
      } catch (e) {
        thrown = e;
      }
      assert.ok(thrown && !(thrown instanceof RangeError), kind);
    }
  }
  const nested = parseAshfoxProgram(`ashfox 1\nmodel deep { value = ${deep}; }\n`, 'deep.ashfox');
  assert.ok(
    nested.file === null &&
      nested.diagnostics.map((e) => e.code).join(',') === 'program.nesting-limit',
  );

  const findNum = (node: unknown): AshfoxNumberExpr | null => {
    if (!node || typeof node !== 'object') return null;
    if ((node as { kind?: unknown }).kind === 'number') return node as AshfoxNumberExpr;
    for (const v of Object.values(node)) {
      const f = findNum(v);
      if (f) return f;
    }
    return null;
  };
  for (const [lit, expected] of [
    ['250ms', 0.25],
    ['1.5ms', 0.0015],
    ['2.0ms', 0.002],
    ['.5ms', 0.0005],
    ['1.5s', 1.5],
    ['12.5%', 0.125],
  ] as const) {
    const p = parseAshfoxProgram(`ashfox 1\nstructure s { note = ${lit}; }`);
    assert.deepEqual(p.diagnostics, []);
    const dec = decodeUnitNumber(findNum(p.file?.top)!, 'any');
    assert.ok(dec.ok && dec.value === expected, lit);
  }

  assert.deepEqual(
    describeVirtualModule(
      'std/model/test/braces',
      'module braces { export resource Open : material { label: "{"; } export resource Close : material { label: "}"; } export resource Semi : material { label: ";"; } export resource Tail : material { } }',
    ).exports.map((e) => e.name),
    ['Open', 'Close', 'Semi', 'Tail'],
  );
  assert.deepEqual(
    extractSourceImports(
      'module braces { prefab door { label: "{"; } import "std/model/rig/biped" as biped; "{" ; import "std/model/prop/crate" as crate; }',
    ),
    ['std/model/rig/biped', 'std/model/prop/crate'],
  );
  assert.deepEqual(
    analyzeModularityFile(
      {
        path: 'assets/models/braces.ashfox',
        source:
          'model braces { prefab open { label: "{"; } prefab close { label: "}"; } palette { a: "{"; } prefab tail { } }',
      },
      new Set(),
    ).blocks.map((b) => `${b.kind}:${b.id}`),
    ['prefab:open', 'prefab:close', 'palette:palette', 'prefab:tail'],
  );
}

// 6. Directory import validation, depth cap (32) and cycle rejection
{
  type Files = Map<string, DirectoryFile>;
  const add = (files: Files, name: string, targets: string[], kind = 'module') =>
    files.set(`${name}.ashfox`, {
      path: `${name}.ashfox`,
      source: `ashfox 1\n${kind} ${name} { ${targets.map((t) => `import "./${t}.ashfox" as ${t};`).join(' ')} }`,
    });
  const diamond = (length: number, sharedFirst: boolean, tail: number): Files => {
    const files: Files = new Map(),
      shared = `unit${length - 1 - tail}`;
    add(files, 'root', [...(sharedFirst ? [shared, 'unit1'] : ['unit1', shared]), 'missing']);
    for (let i = 1; i < length; i++) add(files, `unit${i}`, i + 1 < length ? [`unit${i + 1}`] : []);
    return files;
  };
  const walkers = {
    sound: (f: Files) => prepareDirectorySound(f, 'root.ashfox'),
    sprite: (f: Files) => {
      const { result } = compileWorkspaceSprite(f, 'root.ashfox', createSpriteWorkspaceCache());
      if (!result.ok) throw new SourceInputError(result.diagnostics[0]!);
    },
    structure: (f: Files) => compileDirectoryStructure(f, 'root.ashfox', () => assert.fail(), []),
  };
  for (const [walk, invCode, missCode, kind] of [
    [walkers.sound, 'sound.invalid-import', 'sound.missing', 'module'],
    [walkers.sprite, 'sprite.resolve', 'sprite.resolve', 'module'],
    [walkers.structure, 'structure.import', 'structure.import', 'module'],
    [(f: Files) => compileDirectoryVfx(f, 'root.ashfox'), 'vfx.import', 'vfx.import', 'vfx'],
  ] as const) {
    for (const [spec, code] of [
      ['bare.ashfox', invCode],
      ['./bad//unit.ashfox', invCode],
      ['../escape.ashfox', invCode],
      ['./missing.ashfox', missCode],
    ] as const) {
      const files: Files = new Map();
      add(files, 'root', ['nested'], kind);
      const source = `ashfox 1\nmodule nested {\n  import "${spec}" as dep;\n}`;
      files.set('nested.ashfox', { path: 'nested.ashfox', source });
      assert.throws(
        () => walk(files),
        (err: unknown) =>
          err instanceof SourceInputError &&
          err.detail.file === 'nested.ashfox' &&
          err.detail.code === code &&
          source.slice(err.detail.span!.start.offset, err.detail.span!.end.offset) ===
            JSON.stringify(spec),
      );
    }
  }
  for (const [grammar, walk] of Object.entries(walkers)) {
    const depthErr =
      grammar === 'sound'
        ? /unit32\.ashfox: sound\.depth: Import depth exceeds 32/
        : /depth exceeds 32/;
    for (const sharedFirst of [true, false])
      for (const tail of [0, 2]) {
        assert.throws(() => walk(diamond(32, sharedFirst, tail)), /missing\.ashfox/);
        assert.throws(() => walk(diamond(33, sharedFirst, tail)), depthErr);
      }
    const cycle = diamond(32, true, 0);
    add(cycle, 'unit31', ['root']);
    assert.throws(() => walk(cycle), /cycle/i, grammar);
  }
}
