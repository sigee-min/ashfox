import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { damerauLevenshtein, suggestClosest, toSnakeCaseTrap } from '@ashfox/internal-contracts';
import { compileStructureUnits, VfxInputError } from '../../src';
import { parseHooksSource } from '../../src/hooks/parse';
import { validateHooksUnit } from '../../src/hooks/validate';
import { inspectNativeSource } from '../../src/project/directory/source';
import { parseAssetSource } from '../../src/project/program/asset/parse';
import { parseAshfoxProgram } from '../../src/project/program/syntax/blockParser';
import { declarationSchemas } from '../../src/project/program/syntax/schemas';
import { sourceFailures, type SourceFailure } from '../../src/project/source/failure';
import { docsHint, suggestUnit } from '../../src/project/source/suggest';
import { parseSpriteSource } from '../../src/project/sprite/source';
import { parseStructureSource } from '../../src/project/structure/parse';
import { parseVfxSource } from '../../src/project/vfx/source';
import { compileDirectoryWorkspace } from '../support/camera';
import { loadStdLibsCached } from '../support/stdlibs';
import { workspaceJson } from './asset/fixture';

const stdLibs = loadStdLibsCached();
const singleEntryConfig = (name: string, folder: string, file: string): string =>
  workspaceJson({
    root: `assets/${folder}`,
    entries: [{ name, path: file }],
    include: ['**/*.ashfox'],
  });

// 1. Damerau-Levenshtein, maxDistance = 2, alphabetical tie-break, camelCase/kebab-case traps
for (const [a, b, d] of [
  ['abc', 'abc', 0],
  ['pos', 'ops', 1],
  ['abc', 'cba', 2],
  ['ab', 'ba', 1],
] as const) {
  assert.equal(damerauLevenshtein(a, b), d);
}
assert.equal(toSnakeCaseTrap('sampleRate'), 'sample_rate');
assert.equal(toSnakeCaseTrap('mirror-x'), 'mirror_x');
assert.equal(suggestClosest('sampleRate', ['duration', 'sample_rate', 'channels']), 'sample_rate');
assert.equal(suggestClosest('mirror-x', ['mirror_x', 'mirror_y']), 'mirror_x');
assert.equal(suggestClosest('cat', ['bat', 'hat']), 'bat');
assert.equal(suggestClosest('completely_wrong', ['fps', 'loop']), null);
assert.equal(suggestUnit('seconds'), 's');
assert.equal(suggestUnit('degre'), 'deg');
assert.equal(docsHint('model'), "Hint: run 'ashfox docs model'");
assert.equal(typeof compileStructureUnits, 'function');

// 2. Parser, asset, heron workspace, sprite, structure, hooks, sound, VFX suggestions + hints
const pProg = parseAshfoxProgram('ashfox 1\nmodle hero {\n}', 'hero.ashfox');
assert.match(pProg.diagnostics[0]!.message, /Did you mean "model"\?/);
assert.equal(pProg.diagnostics[0]!.hint, "Hint: run 'ashfox docs model'");

for (const [src, file, msgRe, hint] of [
  [
    'ashfox 1\nmodel hero { resource hero_rig : rig_contract { joint body { channels = [rotaton]; } } }',
    'hero.ashfox',
    /Did you mean "rotation"\?/,
    'rig',
  ],
  [
    'ashfox 1\nmodel bot { motion walk : BotRig { duration = 1s; fps = 24; loop = loop; ik leg { foot_lok = 0..1; } } }',
    'bot.ashfox',
    /Did you mean "foot_lock"\?/,
    'animation',
  ],
] as const) {
  const diags = parseAssetSource(src, file).diagnostics;
  assert.ok(diags.some((d) => msgRe.test(d.message)));
  assert.ok(diags.some((d) => d.hint === `Hint: run 'ashfox docs ${hint}'`));
}

const baseHeron = fs.readFileSync(
  path.resolve(__dirname, '../../../../docs/showcase/assets/models/tideline_heron.ashfox'),
  'utf8',
);
for (const [find, repl, code, msgRe, hint] of [
  [
    'cube tailfan {',
    'cube tailfan { miror = true;',
    'asset.invalid-geometry-property',
    /Did you mean "mirror"\?/,
    'model',
  ],
  [
    'loop = loop;',
    'loop = looop;',
    'asset.invalid-motion-loop',
    /Did you mean "loop"\?/,
    'animation',
  ],
  [
    'density = 2;',
    'density = 2;\n      render_mode = emssive;',
    'asset.texture.invalid-render-mode',
    /Did you mean "emissive"\?/,
    'surface',
  ],
  [
    'expression_slot gaze {',
    'expression_slot gaze { position = (1u,2u,3u);',
    'asset.surface-chart-binding',
    /position/,
    null,
  ],
  [
    'density = 2;',
    'density = 2;\n      roughness = 2;',
    'asset.texture.invalid-pbr',
    null,
    'surface',
  ],
] as const) {
  const res = compileDirectoryWorkspace(
    singleEntryConfig('tideline_heron', 'models', 'tideline_heron.ashfox'),
    [{ path: 'assets/models/tideline_heron.ashfox', source: baseHeron.replace(find, repl) }],
    stdLibs,
  );
  assert.equal(res.ok, false);
  const diag = !res.ok ? res.diagnostics.find((d) => d.code === code) : undefined;
  assert.ok(diag, code);
  if (msgRe) assert.match(diag.message, msgRe);
  if (hint) assert.equal(diag.hint, `Hint: run 'ashfox docs ${hint}'`);
}

for (const [fn, msgRe, hintRe, checkVfx] of [
  [
    () =>
      parseSpriteSource(
        'ashfox 1\nsprite gem { canvs = [16px, 16px]; rect body { from = [0px, 0px]; to = [16px, 16px]; color = #ffffff; } }',
        'gem.ashfox',
      ),
    null,
    /Hint: run 'ashfox docs sprite'/,
    false,
  ],
  [
    () =>
      parseStructureSource(
        'ashfox 1\nstructure hut { size = (8b, 6b, 8b); staircase s { style = spirall; at = (2b, 2b); facing = norht; } }',
        'hut.ashfox',
      ),
    /Did you mean "spiral"\?/,
    /Hint: run 'ashfox docs structure'/,
    false,
  ],
  [
    () =>
      parseStructureSource(
        'ashfox 1\nstructure hall { size = (10b, 6b, 10b); floor f { at = 0b; height = 4b; room main { from = (1b, 1b); size = (7b, 7b); interior { dna { arch = rustic; } partiion divider { axis = x; } } } } }',
        'hall.ashfox',
      ),
    /Did you mean "partition"\?/,
    /Hint: run 'ashfox docs structure'/,
    false,
  ],
  [
    () =>
      parseVfxSource(
        'ashfox 1\nvfx spark { duration = 0.5; emiter burst { at = 0..0.4; } }',
        'spark.ashfox',
      ),
    /Did you mean "emitter"\?/,
    /Hint: run 'ashfox docs vfx'/,
    true,
  ],
  [
    () =>
      parseVfxSource(
        'ashfox 1\nvfx spark { element slash : slash_arc { color = cor; } }',
        'spark.ashfox',
      ),
    /Did you mean "core"\?/,
    /Hint: run 'ashfox docs vfx'/,
    true,
  ],
] as const) {
  assert.throws(fn, (err: unknown) => {
    assert.ok(checkVfx ? err instanceof VfxInputError : err instanceof Error);
    if (msgRe) assert.match((err as Error).message, msgRe);
    assert.match(
      checkVfx ? ((err as VfxInputError).detail.hint ?? '') : (err as Error).message,
      hintRe,
    );
    return true;
  });
}

const hookParse = parseHooksSource(
  'ashfox 1\nmodel prop { anchor grip : std.grip { facing = norht; } }',
  'prop.ashfox',
);
assert.ok(hookParse.diagnostics.some((d) => /Did you mean "north"\?/.test(d.message)));
assert.ok(hookParse.diagnostics.some((d) => d.hint === "Hint: run 'ashfox docs hooks'"));
const hookVal = validateHooksUnit(
  parseHooksSource(
    'ashfox 1\nstructure keep { anchor door : std.door_hinge { facing = north; lockd = true; } }',
    'keep.ashfox',
  ).unit,
);
const unknownProp = hookVal.diagnostics.find((d) => d.code === 'hooks.unknown-property');
assert.ok(
  unknownProp &&
    /Did you mean "locked"\?/.test(unknownProp.message) &&
    unknownProp.hint === "Hint: run 'ashfox docs hooks'",
);

const soundBad = compileDirectoryWorkspace(singleEntryConfig('beep', 'sounds', 'beep.ashfox'), [
  {
    path: 'assets/sounds/beep.ashfox',
    source:
      'ashfox 1\nsound beep { profile = interface; sampleRate = 48000hz; duration = 0.2s; voice v : osc { pitch = 440hz; } seq s { step hit { voice = v; at = 0s; } } }',
  },
]);
assert.ok(
  !soundBad.ok &&
    /Did you mean "sample_rate"\?/.test(soundBad.diagnostics[0]!.message) &&
    soundBad.diagnostics[0]!.hint === "Hint: run 'ashfox docs sound'",
);

process.stdout.write('suggest: fuzzy suggestions, case traps, and domain hints passed\n');

// 3. Multi-error recovery, auto-fix repair corpus, and offset checks
{
  const broken = (source: string): readonly SourceFailure[] => {
    try {
      inspectNativeSource(source, 'a.ashfox');
    } catch (error) {
      const issues = sourceFailures(error);
      assert.ok(issues && issues.length > 0, String(error));
      for (const d of issues) {
        const span = d.location?.span;
        assert.ok(span && d.location?.file === 'a.ashfox', JSON.stringify(d));
        assert.ok(
          span.start.offset >= 0 &&
            span.end.offset >= span.start.offset &&
            span.end.offset <= source.length,
        );
      }
      return issues;
    }
    assert.fail(source);
  };
  const assignmentErrors = (count: number) =>
    Array.from({ length: count }, (_, i) => `bad_${i} = ;`).join('\n');
  const unit = (kind: string, body: string) => `ashfox 1\n${kind} a {\n${body}\n}`;
  const corpus = new Set<string>();
  for (const kind of ['module', 'model', 'sound', 'sprite', 'structure', 'vfx', 'world']) {
    for (const n of [1, 2, 3, 4, 5, 10, 20, 24]) {
      const body =
        kind === 'model' || kind === 'module'
          ? Array.from({ length: n }, (_, i) => `unknown_${i};`).join('\n')
          : assignmentErrors(n);
      const source = unit(kind, body);
      corpus.add(source);
      const issues = broken(source);
      assert.deepEqual(issues, broken(source));
      assert.equal(issues.length, Math.min(20, n), JSON.stringify(issues));
      assert.ok(issues.every((d) => !d.fix));
    }
  }
  const vfxConfig = (names: readonly string[]) =>
    workspaceJson({
      root: 'assets/vfx',
      entries: names.map((name) => ({ name, path: `${name}.ashfox` })),
      include: ['**/*.ashfox'],
    });
  const good = fs.readFileSync(
    path.resolve(__dirname, '../../../../docs/showcase/assets/vfx/sand_eddy.ashfox'),
    'utf8',
  );
  let fixed = 0;
  let improved = 0;
  for (const field of [
    'duration',
    'radius',
    'alpha',
    'pitch',
    'bristles',
    'frames',
    'edge_glow',
    'gravity',
    'strength',
    'radial_pull',
  ]) {
    assert.ok(good.includes(`${field} =`));
    const typo = field.slice(0, -1);
    const source = good.replace(`${field} =`, `${typo} =`);
    corpus.add(source);
    const problems = broken(source);
    assert.equal(problems[0]?.actual, typo);
    assert.ok(problems[0]?.expected?.fields?.includes(field));
    assert.equal(problems[0]?.suggestions?.[0], field);
    assert.match(problems[0]?.docs ?? '', /^ashfox docs vfx$/);
    const fixes = problems
      .flatMap((d) => (d.fix ? [d.fix] : []))
      .sort((a, b) => b.span.start.offset - a.span.start.offset);
    if (!fixes.length) continue;
    fixed++;
    let repaired = source;
    for (const { span, replacement } of fixes) {
      assert.equal(repaired.slice(span.start.offset, span.end.offset), typo);
      repaired =
        repaired.slice(0, span.start.offset) + replacement + repaired.slice(span.end.offset);
    }
    assert.equal(repaired, good);
    const result = compileDirectoryWorkspace(vfxConfig(['sand_eddy']), [
      { path: 'assets/vfx/sand_eddy.ashfox', source: repaired },
    ]);
    if (result.ok) improved++;
    else
      assert.ok(result.diagnostics.length <= problems.length, JSON.stringify(result.diagnostics));
  }
  assert.ok(corpus.size >= 60 && fixed >= 6 && improved >= 0.9 * fixed);

  const issues = broken(unit('model', 'settings { forwad = north; }'));
  assert.equal(issues.length, 1);
  assert.deepEqual(
    issues[0]?.expected?.fields,
    Object.keys(declarationSchemas.model.settings.fields),
  );
  assert.equal(issues[0]?.fix?.replacement, 'forward');
  assert.equal(
    broken(unit('model', 'settings { forwad = north; forward = south; }'))[0]?.fix,
    undefined,
  );
  assert.deepEqual(
    broken(unit('model', 'preview { siz = (45,42); zom = 1; }')).map((d) => [
      d.actual,
      d.fix?.replacement,
    ]),
    [
      ['siz', 'size'],
      ['zom', 'zoom'],
    ],
  );
  const invalidKeys = Array.from({ length: 5 }, (_, i) => `unknown_${i} = 1;`).join(' ');
  const files = ['a', 'b'].map((name) => ({
    path: `assets/vfx/${name}.ashfox`,
    source: unit('vfx', invalidKeys).replace('vfx a', `vfx ${name}`),
  }));
  const failed = compileDirectoryWorkspace(vfxConfig(['a', 'b']), files);
  assert.ok(!failed.ok);
  assert.deepEqual(
    failed.diagnostics.map((d) => d.file),
    files.flatMap((f) => Array(5).fill(f.path)),
  );
  for (const d of failed.diagnostics)
    assert.deepEqual(d.expected?.fields, Object.keys(declarationSchemas.vfx.root.fields));
  for (const old of [
    'voices',
    'sequences',
    'sequence',
    'output',
    'timeline',
    'oneshot',
    'sampleRate',
  ]) {
    const [issue] = broken(unit('sound', `${old} = 1;`));
    assert.equal(issue?.code, 'sound.syntax');
    assert.equal(issue.actual, old);
    if (old === 'sampleRate') assert.deepEqual(issue.suggestions, ['sample_rate']);
  }
  for (const body of ['forwad = invalid;', 'forwad = north; forwar = east;']) {
    assert.ok(broken(unit('model', `settings { ${body} }`)).every((d) => !d.fix));
  }
  assert.ok(broken(unit('vfx', 'duraton = nope;')).every((d) => !d.fix));
  assert.equal(broken(unit('model', 'settings {forward = ; profile = ;}')).length, 2);
  assert.equal(broken(unit('vfx', 'x = (; y = ;')).length, 2);
  const checkOffsets = (source: string, roots: RegExp) =>
    assert.deepEqual(
      broken(source).map((d) => d.location!.span!.start.offset),
      Array.from(source.matchAll(roots), (m) => m.index),
    );
  for (const kind of ['vfx', 'world']) {
    const roots = /(?<= = )[@;]/g;
    checkOffsets(unit(kind, 'x = ; y = @; z = ;'), roots);
    checkOffsets(unit(kind, `x = @ ; ${assignmentErrors(19)}`), roots);
    for (const gap of ['', ' ', ' /* comment */ ', ' // comment\n'])
      checkOffsets(unit(kind, `x = @${gap}; y = ;`), roots);
  }
  const elements = (n: number) =>
    Array.from({ length: n }, (_, i) => `element e${i} : beam { widht = 1; }`).join(' ');
  checkOffsets(unit('vfx', `bad_root = 1; ${elements(4)}`), /bad_root|widht/g);
  for (const kind of ['sprite', 'structure', 'world', 'sound', 'vfx']) {
    const problems = broken(unit(kind, invalidKeys));
    assert.equal(problems.length, 5, JSON.stringify(problems));
    assert.ok(
      problems.every((d) => d.expected?.fields?.length),
      kind,
    );
  }
  for (const [kind, body] of [
    ['sound', 'voice a : osc { pitc = 1; wrong = ";}"; } master {bad = 1; foo = 2;} bar = 3;'],
    ['model', 'preview { widt = 45; } preview b {hight = 42;} wrong; bad; last;'],
    ['model', 'design params { x: wat = 1; y: wat = 2; z: wat = 3; } bad; last;'],
    ['vfx', elements(5)],
  ] as const) {
    assert.equal(broken(unit(kind, body)).length, 5);
  }
  const hookErrors = parseHooksSource(
    unit(
      'model',
      'anchor a : std.grip { facing = nort; shape = bax; } anchor b : std.grip { facing = westt; shape = bo; frame = abc; }',
    ),
  ).diagnostics;
  assert.equal(hookErrors.length, 5, JSON.stringify(hookErrors));
  assert.ok(hookErrors.every((d) => d.span.end.offset > d.span.start.offset));
  const hooks = parseHooksSource(unit('structure', 'anchor gate : std.entry { facing = nort; }'));
  assert.equal(hooks.diagnostics[0]?.suggestions?.[0], 'north');
  assert.equal(hooks.diagnostics[0]?.actual, 'nort');
}
