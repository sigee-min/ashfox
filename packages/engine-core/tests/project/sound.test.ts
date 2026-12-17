import assert from 'node:assert/strict';
import { mock } from 'node:test';
import {
  compileSoundRecipe,
  prepareSoundRecipe,
  soundRecipeBudget,
  SoundError,
} from '@ashfox/audio-core';
import {
  compileDirectoryWorkspace as compileRawWorkspace,
  validateDirectoryCueLinks,
  type DirectoryFile,
} from '../../src';
import { prepareDirectorySound } from '../../src/compiler/directory/sound';
import { compileDirectoryWorkspace } from '../support/camera';
import { makeDirectoryConfig } from './harness';

// 1. Sound planning, budget gate before synthesis, and prepared recipe immutability.
{
  const sound = (id: string, index = 0) => ({
    path: `assets/sounds/${id}.ashfox`,
    source: `ashfox 1\nsound ${id} {\n  profile = ui; duration = 100ms; seed = 7;\n  voice flutter : noise { color = pink; gain { env = ad; attack = 0ms; peak = ${0.4 + index * 0.001}; } }\n  seq main { step first { voice = flutter; at = 0s; duration = ${30 + index}ms; } }\n  master { peak = -2db; }\n}`,
  });
  const compile = (count: number) => {
    const entries = Array.from({ length: count }, (_, i) => ({
      name: `lunar_whirr_${i}`,
      path: `sounds/lunar_whirr_${i}.ashfox`,
    }));
    return compileRawWorkspace(
      makeDirectoryConfig({ name: 'lunar', packageName: 'tones', entries }),
      entries.map(({ name }, i) => sound(name, i)),
    );
  };
  const plan: typeof import('../../../audio-core/src/plan') = require('../../../audio-core/src/plan');
  const render: typeof import('../../../audio-core/src/render') = require('../../../audio-core/src/render');
  const validate = mock.fn(plan.validatePlan);
  const synthesize = mock.fn(render.renderValidatedRecipe);
  const validation = mock.getter(plan, 'validatePlan', () => validate);
  const rendering = mock.getter(render, 'renderValidatedRecipe', () => synthesize);
  try {
    const accepted = compile(2);
    assert.ok(accepted.ok, accepted.ok ? undefined : JSON.stringify(accepted.diagnostics));
    assert.equal(validate.mock.callCount(), 2);
    assert.equal(synthesize.mock.callCount(), 4);
    for (const call of synthesize.mock.calls) {
      assert.ok(validate.mock.calls.some(({ arguments: [input] }) => input === call.arguments[0]));
    }
    validate.mock.resetCalls();
    synthesize.mock.resetCalls();
    const denied = compile(65);
    assert.ok(!denied.ok && denied.diagnostics[0]?.code === 'sound.budget');
    assert.match(denied.diagnostics[0]!.message, /sources=65\/64/);
    assert.equal(validate.mock.callCount(), 65);
    assert.equal(synthesize.mock.callCount(), 0);
  } finally {
    rendering.mock.restore();
    validation.mock.restore();
  }

  const file = sound('quartz_whisper');
  const { resolvedRecipe } = prepareDirectorySound(new Map([[file.path, file]]), file.path);
  const raw = structuredClone(resolvedRecipe);
  const expected = compileSoundRecipe(raw, file.path);
  const prepared = prepareSoundRecipe(raw);
  assert.ok(Object.isFrozen(prepared) && Object.isFrozen(prepared.budget));
  assert.deepEqual(prepared.budget, soundRecipeBudget(raw));
  Object.assign(raw.output as object, { gainDb: 200 });
  assert.deepEqual(prepared.compile(file.path), expected);
  for (const read of [compileSoundRecipe, soundRecipeBudget, prepareSoundRecipe]) {
    assert.throws(() => read(raw), /recipe.output.gainDb/);
  }
  const loud = { ...resolvedRecipe, output: { gainDb: 24, peakDb: -12 } };
  const clipped = prepareSoundRecipe(loud);
  const diagnostic = (fn: () => unknown) => {
    try {
      fn();
      assert.fail('expected master ceiling failure');
    } catch (e) {
      assert.ok(e instanceof SoundError);
      return [e.path, e.detail, e.hint];
    }
  };
  const failure = diagnostic(() => compileSoundRecipe(loud, file.path));
  assert.ok(failure[1]?.includes(file.path));
  loud.output.gainDb = -24;
  assert.deepEqual(
    diagnostic(() => clipped.compile(file.path)),
    failure,
  );
}

// 2. Sound cross-module references, collision mangling, parameterized imports, and layer expansion bounds.
{
  const entryPath = 'assets/sounds/click.ashfox';
  const kitPath = 'assets/module/kit.ashfox';
  const cfg = makeDirectoryConfig({
    name: 'sound_refs',
    packageName: 'sounds',
    entries: [{ name: 'click', path: 'sounds/click.ashfox' }],
    modules: [{ subpath: './kit', path: 'module/kit.ashfox' }],
  });
  const entry = `ashfox 1
sound click {
  import "../module/kit.ashfox" as fx;
  profile = ui; duration = 100ms; seed = 7;
  voice tail : noise {
    color = pink;
    duck { by = fx.hit; amount = 35%; release_ms = 30ms; }
    gain { env = ad; attack = 0ms; peak = 0.4; }
  }
  seq main {
    step attack { voice = fx.hit; at = 0s; duration = 60ms; }
    step decay { voice = tail; at = 0s; duration = 80ms; }
  }
  seq layer = fx.extra;
  master { peak = -2db; }
}`;
  const kit = `ashfox 1
module kit {
  export voice hit : noise {
    color = white;
    gain { env = ad; attack = 0ms; peak = 0.5; }
  }
  export seq extra {
    step hit { voice = hit; at = 10ms; duration = 50ms; }
  }
}`;
  const compile = (e = entry, k = kit) =>
    compileRawWorkspace(cfg, [
      { path: entryPath, source: e },
      { path: kitPath, source: k },
    ]);

  const worker = prepareDirectorySound(
    new Map([
      [entryPath, { path: entryPath, source: entry.replace('100ms', '100.000000000000001ms') }],
      [kitPath, { path: kitPath, source: kit.replace('50ms', '50.000000000000001ms') }],
    ]),
    entryPath,
  ).resolvedRecipe;
  assert.equal(worker.duration, 0.1);
  assert.deepEqual(JSON.parse(JSON.stringify(worker)), worker);
  assert.equal(compile(entry, kit.replace('50ms', '19.99999999999999999ms')).ok, false);

  const valid = compile();
  assert.ok(
    valid.ok && valid.products[0]?.kind === 'sound' && valid.products[0].sounds.length === 2,
  );

  for (const [result, file, line, column, offset] of [
    [compile(entry.replace('voice = fx.hit;', 'voice = fx.hit.typo;')), entryPath, 11, 16, 287],
    [compile(entry.replace('by = fx.hit;', 'by = fx.hit.typo;')), entryPath, 7, 5, 151],
    [compile(entry, kit.replace('voice = hit;', 'voice = fx.hit.typo;')), kitPath, 8, 13, 156],
    [
      compile(
        entry.replace('voice = fx.hit;', 'voice = fx.hit.typo;'),
        kit.replace('module kit {', 'module kit { export design hit { typo: string = "hit"; }'),
      ),
      entryPath,
      11,
      16,
      287,
    ],
  ] as const) {
    const point = { offset, line, column };
    assert.equal(result.ok, false);
    assert.deepEqual(
      result.diagnostics.map(({ code, file: f, location }) => ({ code, file: f, location })),
      [
        {
          code: 'sound.invalid',
          file,
          location: { file, line, column, span: { start: point, end: point } },
        },
      ],
    );
    assert.match(result.diagnostics[0]!.message, /fx\.hit\.typo/u);
  }

  const collisionRecipe = (name: string, alias: string, occupied: readonly string[]) => {
    const locals = [name, ...occupied];
    const imported = `${alias}.${name}`;
    const src = `ashfox 1\nsound click {\n  import "../module/kit.ashfox" as ${alias};\n  profile = ui; duration = 100ms; seed = 7;\n  ${locals.map((id) => `voice ${id} : noise { color = pink; gain { env = ad; attack = 0ms; peak = 0.4; } }`).join('\n')}\n  seq main { ${[...locals, imported, imported].map((id, i) => `step s${i} { voice = ${id}; at = 0s; duration = 60ms; }`).join(' ')} }\n  master { peak = -2db; }\n}`;
    return prepareDirectorySound(
      new Map([
        [entryPath, { path: entryPath, source: src }],
        [kitPath, { path: kitPath, source: kit.replaceAll(/\bhit\b/gu, name) }],
      ]),
      entryPath,
    ).resolvedRecipe;
  };
  const longest = 'a'.repeat(32);
  for (const [name, alias, occupied, expected] of [
    ['hit', 'fx', ['fx_hit', 'fx_hit_2'], 'fx_hit_3'],
    [longest, 'fx', [], `fx_${longest.slice(0, 29)}`],
    [longest, longest, [], `${longest.slice(0, 30)}_2`],
    ['hit', '_FX', [], 'v_fx_hit'],
  ] as const) {
    const r = collisionRecipe(name, alias, occupied);
    assert.deepEqual(
      (r.voices as { id: string }[]).map((v) => v.id),
      [name, ...occupied, expected],
    );
    assert.deepEqual(
      (r.sequences as { steps: { voice: string }[] }[])[0]!.steps.map((s) => s.voice),
      [name, ...occupied, expected, expected],
    );
  }
  assert.throws(() => collisionRecipe(longest + 'a', 'fx', []), /invalid or duplicate identifier/u);

  const layeredKit = `ashfox 1\nmodule kit {\n  params { level = 0.5; }\n  export voice trigger : noise { color = white; gain { env = ad; attack = 0ms; peak = level; } }\n  export voice tail : noise { color = pink; duck { by = trigger; amount = 35%; release_ms = 30ms; } gain { env = ad; attack = 0ms; peak = level; } }\n  export seq layer { step decay { voice = tail; at = 0s; duration = 80ms; } step attack { voice = trigger; at = 0s; duration = 60ms; } }\n}`;
  const layeredEntry = (a: string, b: string) =>
    `ashfox 1\nsound click {\n  import "../module/kit.ashfox" as soft { level = 0.2; }\n  import "../module/kit.ashfox" as loud { level = 0.4; }\n  profile = ui; duration = 100ms; seed = 7;\n  seq a = ${a}.layer; seq b = ${b}.layer;\n  master { peak = -2db; }\n}`;
  for (const [first, second, a, b] of [
    ['soft', 'loud', 0.2, 0.4],
    ['loud', 'soft', 0.4, 0.2],
  ] as const) {
    const src = layeredEntry(first, second);
    assert.ok(compile(src, layeredKit).ok);
    const { resolvedRecipe } = prepareDirectorySound(
      new Map([
        [entryPath, { path: entryPath, source: src }],
        [kitPath, { path: kitPath, source: layeredKit }],
      ]),
      entryPath,
    );
    const tail = `${second}_tail`;
    const trigger = `${second}_trigger`;
    assert.partialDeepStrictEqual(resolvedRecipe, {
      sequences: [
        { id: 'a', steps: [{ voice: 'tail' }, { voice: 'trigger' }] },
        { id: 'b', steps: [{ voice: tail }, { voice: trigger }] },
      ],
      voices: [
        { id: 'tail', gain: { peak: a }, duck: { by: 'trigger' } },
        { id: 'trigger', gain: { peak: a } },
        { id: tail, gain: { peak: b }, duck: { by: trigger } },
        { id: trigger, gain: { peak: b } },
      ],
    });
  }
  const badParam = compile(layeredEntry('soft', 'loud').replace('0.4;', '1ms;'), layeredKit);
  assert.ok(!badParam.ok && /unit "ms" is invalid for raw/u.test(badParam.diagnostics[0]!.message));

  const measureLayers = (layers: number, steps: number) => {
    const root = entry.replace(
      /voice tail[\s\S]*?seq layer = fx.extra;/u,
      Array.from({ length: layers }, (_, i) => `seq layer${i} = fx.extra;`).join(' '),
    );
    const modSrc = kit.replace(
      /step hit [^}]*\}/u,
      Array.from(
        { length: steps },
        (_, i) =>
          `step probe${i} { voice = hit; at = ${i * 30}ms; duration = 20.000000000000001ms; }`,
      ).join(' '),
    );
    const files = new Map([
      [entryPath, { path: entryPath, source: root.replace('100ms', '1s') }],
      [kitPath, { path: kitPath, source: modSrc }],
    ]);
    const branches = new Set<object>();
    let visits = 0;
    const origEntries = Object.entries;
    Object.entries = new Proxy(origEntries, {
      apply(target, receiver, args) {
        const [item] = args;
        if (typeof item?.id === 'string' && item.id.startsWith('probe')) {
          visits += 1;
          branches.add(item);
        }
        return Reflect.apply(target, receiver, args);
      },
    });
    try {
      if (layers > 32 || steps > 32) {
        assert.throws(
          () => prepareDirectorySound(files, entryPath),
          layers > 32
            ? /recipe.sequences: expected 1\.\.32 entries; received 33/u
            : /recipe.sequences\[0\].steps: expected 1\.\.32 entries; received 33/u,
        );
      } else if (layers * steps > 256) {
        assert.throws(
          () => prepareDirectorySound(files, entryPath),
          /expanded instance limit 256/u,
        );
      } else {
        const { resolvedRecipe } = prepareDirectorySound(files, entryPath);
        const sequences = resolvedRecipe.sequences as { id: string; steps: object[] }[];
        assert.equal(new Set(sequences.map((s) => s.steps)).size, 1);
        const expectedSteps = Array.from({ length: steps }, (_, i) => ({
          id: 'probe' + i,
          voice: 'hit',
          at: (i * 30) / 1000,
          duration: 0.02,
        }));
        assert.deepEqual(
          sequences,
          Array.from({ length: layers }, (_, i) => ({
            id: 'layer' + i,
            start: 0,
            steps: expectedSteps,
          })),
        );
        assert.deepEqual(JSON.parse(JSON.stringify(resolvedRecipe)), resolvedRecipe);
      }
      return { visits, branches: branches.size };
    } finally {
      Object.entries = origEntries;
    }
  };
  for (const layers of [32, 33]) {
    for (const steps of [32, 33]) {
      const counts = measureLayers(layers, steps);
      if (layers === 32 && steps === 32) {
        assert.ok(counts.visits > 0 && counts.visits <= 5 * steps);
        assert.ok(counts.branches <= 3 * steps);
      } else {
        assert.deepEqual(counts, { visits: 0, branches: 0 });
      }
    }
  }
  for (const steps of [1, 32]) {
    const single = measureLayers(1, steps);
    assert.ok(single.visits > 0);
    assert.deepEqual(measureLayers(steps === 1 ? 32 : 2, steps), single);
  }
}

// 3. Cue linker workspace validation, strictCues, Levenshtein suggestions, and shared suggestion caching.
{
  const makeWorkspace = (
    strictCues: boolean | undefined,
    modelExtra: string,
    includeSoundVfx = true,
    workspaceName?: string,
  ) => {
    const entries = [
      { name: 'fighter', path: 'models/fighter.ashfox' },
      ...(includeSoundVfx
        ? [
            { name: 'slash_swing', path: 'sounds/slash_swing.ashfox' },
            { name: 'spark_burst', path: 'vfx/spark_burst.ashfox' },
          ]
        : []),
    ];
    const cfg = makeDirectoryConfig({
      name: workspaceName ?? (includeSoundVfx ? 'cue_linker_test' : 'single_model_test'),
      entries,
      extra: strictCues !== undefined ? { strictCues } : undefined,
    });
    const files: DirectoryFile[] = [
      {
        path: 'assets/models/fighter.ashfox',
        source: `ashfox 1
model fighter {
  settings { density = 16; forward = north; profile = prop; }
  resource R : rig_contract { joint root { parent = none; role = root; channels = rotation; } anchor weapon_tip { joint = root; offset = (0u, 8u, 0u); } }
  skeleton S : R { bind root { parent_origin = (0u, 0u, 0u); } }
  skeleton = S;
  export motion attack : R {
    duration = 0.5s; fps = 20; loop = once; rest_relative = true;
    track root.rotation { key 0s = (0deg, 0deg, 0deg) linear; key 0.5s = (15deg, 0deg, 0deg) linear; }
    ${modelExtra}
  }
  motions = [attack];
  resource SC : surface_contract { chart body { layout = box; coverage = opaque; } material = opaque; }
  surface surf: SC {
    material = opaque;
    texture atlas { density = 2; background = void; background_alpha = 255; palette { void = #282c34; tone = (#3c4252, #6f7991, #abb6cf); } chart body { layout = box; fill = tone; } }
  }
  component Body { requires rig s: R; requires surface u: SC; bind bone root to s.root; geometry { bone root { cube b { at = (-2u, 0u, -2u); size = (4u, 8u, 4u); surface = u.body; } } } }
  use main : Body { s = R; u = surf; }
}`,
      },
      ...(includeSoundVfx
        ? [
            {
              path: 'assets/sounds/slash_swing.ashfox',
              source: `ashfox 1\nsound slash_swing {\n  profile = impact; duration = 0.4s; seed = 7;\n  voice air : whoosh { velocity = lin(0: 0.35 -> 0.25: 2.8 -> 1: 0.2); thickness = 0.32; doppler = 0.85; sweep_pan = -0.7 -> 0.7; noise_tone = 0.56; gain { env = ad; attack = 5ms; peak = 0.94; curve = exp; } }\n  seq play { start = 5ms; step a { voice = air; at = 0s; duration = 300ms; } }\n  variants { main = 1; }\n  master { gain = 0db; peak = -1.5db; limit = true; }\n}`,
            },
            {
              path: 'assets/vfx/spark_burst.ashfox',
              source: `ashfox 1\nvfx spark_burst {\n  duration = 0.5s; fps = 30; loop = once;\n  palette Ember { core = #fff1b8; mid = #eb7a28; edge = #9e2d1b; smoke = #3a2b29; }\n  element arc : slash_arc { time = 0.05s..0.4s; blend = additive; radius = 6u..14u; arc = -70deg..70deg; pitch = 10deg; texture slash_streak { posterize = 4; bristles = 50%; seed = 9; } dissolve directional_wipe { frames = 8; edge_glow = core; } scale = 0.8 -> 1.1; alpha = 0.4 -> 1.0 -> 0.0; }\n  element wave : ring { time = 0.08s..0.45s; blend = additive; radius = 2u..12u; segments = 24; bevel = 0.4; texture magic_circle { runes = 12; rings = 3; seed = 9; } scale = 0.5 -> 1.2; alpha = 0.3 -> 0.9 -> 0.0; }\n}`,
            },
          ]
        : []),
    ];
    return compileDirectoryWorkspace(cfg, files);
  };
  const cueWarnings = (w: readonly { code: string; message: string }[] | undefined) =>
    (w ?? []).filter((x) => x.code !== 'vfx.bedrock.unsupported');

  const valid = makeWorkspace(
    undefined,
    'cue 0.1s sound "slash_swing" at weapon_tip;\n    cue 0.2s vfx "spark_burst" at weapon_tip;',
  );
  assert.ok(valid.ok);
  assert.deepEqual(cueWarnings(valid.warnings), []);

  const typo = makeWorkspace(
    undefined,
    'cue 0.1s sound "slash_swng" at weapon_tip;\n    cue 0.2s vfx "spark_brst" at weapon_tip;',
  );
  assert.ok(typo.ok);
  assert.equal(cueWarnings(typo.warnings).length, 2);
  const soundWarn = typo.warnings?.find((w) => w.code === 'workspace.cue.missing_sound');
  const vfxWarn = typo.warnings?.find((w) => w.code === 'workspace.cue.missing_vfx');
  assert.match(soundWarn?.message ?? '', /Did you mean "slash_swing"\?/);
  assert.match(soundWarn?.message ?? '', /motion "attack" cue at 0\.1s/);
  assert.doesNotMatch(soundWarn?.message ?? '', /sha256/);
  assert.match(vfxWarn?.message ?? '', /Did you mean "spark_burst"\?/);

  const strictFail = makeWorkspace(true, 'cue 0.1s sound "slash_swng" at weapon_tip;');
  assert.ok(
    !strictFail.ok && strictFail.diagnostics.some((d) => d.code === 'workspace.cue.missing_sound'),
  );
  assert.match(strictFail.diagnostics[0]!.message, /Did you mean "slash_swing"\?/);

  const badAnchor = makeWorkspace(undefined, 'cue 0.1s sound "slash_swing" at weapon_tp;');
  assert.ok(!badAnchor.ok && /Did you mean "weapon_tip"\?/.test(badAnchor.diagnostics[0]!.message));

  const singleModel = makeWorkspace(
    undefined,
    'cue 0.1s sound "external_sfx" at weapon_tip;',
    false,
  );
  assert.ok(singleModel.ok && singleModel.warnings === undefined);

  const namedStrict = makeWorkspace(
    true,
    'cue 0.1s sound "missing_sfx" at weapon_tip;',
    false,
    'standalone',
  );
  assert.ok(
    !namedStrict.ok &&
      namedStrict.diagnostics.some((d) => d.code === 'workspace.cue.missing_sound'),
  );
  const namedMulti = makeWorkspace(
    undefined,
    'cue 0.1s sound "slash_swng" at weapon_tip;',
    true,
    'standalone',
  );
  assert.ok(
    namedMulti.ok && namedMulti.warnings?.some((w) => w.code === 'workspace.cue.missing_sound'),
  );

  const twoEntries = {
    strictCues: false,
    packages: [
      {
        name: 'app',
        root: 'assets',
        manifest: {
          format: 'ashfox-package' as const,
          version: 1 as const,
          entries: [
            { name: 'hero', path: 'models/hero.ashfox' },
            { name: 'sword_hit', path: 'sounds/sword_hit.ashfox' },
          ],
          modules: [],
          dependencies: [],
        },
      },
    ],
  };
  const direct = validateDirectoryCueLinks(twoEntries, {
    sounds: ['sword_hit'],
    vfx: ['hit_flash'],
    models: [
      {
        modelId: 'hero',
        filePath: 'assets/models/hero.ashfox',
        anchors: ['root', 'hand_r', 'weapon_tip'],
        cues: [{ clip: 'swing', time: 0.2, kind: 'sound', name: 'sword_ht', anchor: 'weapon_tp' }],
      },
    ],
  });
  assert.equal(direct.length, 2);
  assert.equal(direct[0]!.severity, 'error');
  assert.equal(direct[0]!.code, 'workspace.cue.missing_anchor');
  assert.match(direct[0]!.message, /Did you mean "weapon_tip"\?/);
  assert.equal(direct[1]!.severity, 'warning');
  assert.equal(direct[1]!.code, 'workspace.cue.missing_sound');
  assert.match(direct[1]!.message, /Did you mean "sword_hit"\?/);

  const names = ['cat', 'bat', 'cat', ...Array.from({ length: 256 }, (_, i) => 'sound_' + i)];
  const repeated = validateDirectoryCueLinks(twoEntries, {
    sounds: names,
    vfx: ['hat'],
    models: ['a', 'b'].map((modelId) => ({
      modelId,
      filePath: modelId + '.ashfox',
      anchors: [],
      cues: ['hat', 'hat', 'cot'].map((name, time) => ({
        kind: 'sound' as const,
        clip: 'move',
        time,
        name,
      })),
    })),
  });
  assert.equal(repeated.length, 6);
  const first = repeated[0]!;
  assert.deepEqual(first.expected?.fields, names);
  assert.ok(Object.isFrozen(first.expected?.fields));
  assert.deepEqual(first.suggestions, ['bat']);
  for (const [i, d] of repeated.entries()) {
    const model = i < 3 ? 'a' : 'b';
    assert.equal(d.source?.path, model + '.ashfox');
    assert.ok(d.message.includes(`Model "${model}" motion "move" cue at ${i % 3}s`));
    assert.equal(d.expected, first.expected);
    if (i % 3 !== 2) assert.equal(d.suggestions, first.suggestions);
    else assert.deepEqual(d.suggestions, ['cat']);
  }
}

console.log('sound: planning, cross-module refs and cue linker ok');
