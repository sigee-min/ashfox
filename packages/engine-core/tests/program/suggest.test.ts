import { inspectNativeSource } from '../../src/project/directory/source';
import { sourceFailures, type SourceFailure } from '../../src/project/source/failure';
import { declarationSchemas } from '../../src/project/program/syntax/schemas';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';

import { compileStructureUnits, virtualLibrarySpecifierFromPath, VfxInputError } from '../../src';
import { compileDirectoryWorkspace } from '../support/camera';
import { docsHint, suggestUnit } from '../../src/project/source/suggest';
import { damerauLevenshtein, suggestClosest, toSnakeCaseTrap } from '@ashfox/internal-contracts';

const loadStdLibs = (
  dir = path.resolve(__dirname, '../../../../packages/library/std'),
  rel = '',
  out = new Map<string, string>(),
): Map<string, string> => {
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    const next = rel ? `${rel}/${e.name}` : e.name;
    const full = path.join(dir, e.name);
    if (e.isDirectory()) loadStdLibs(full, next, out);
    else if (e.isFile() && e.name.endsWith('.ashfox')) {
      const spec = virtualLibrarySpecifierFromPath(`library/std/${next}`);
      if (spec) out.set(spec, fs.readFileSync(full, 'utf8'));
    }
  }
  return out;
};
const stdLibs = loadStdLibs();
import { parseHooksSource } from '../../src/hooks/parse';
import { validateHooksUnit } from '../../src/hooks/validate';
import { parseAssetSource } from '../../src/project/program/asset/parse';
import { parseAshfoxProgram } from '../../src/project/program/syntax/blockParser';
import { parseSpriteSource } from '../../src/project/sprite/source';
import { parseStructureSource } from '../../src/project/structure/parse';
import { parseVfxSource } from '../../src/project/vfx/source';

const singleEntryConfig = (name: string, folder: string, file: string): string =>
  JSON.stringify({
    format: 'ashfox-workspace',
    version: 1,
    name: 'demo',
    packages: [
      {
        name: 'demo',
        root: `assets/${folder}`,
        manifest: {
          format: 'ashfox-package',
          version: 1,
          entries: [{ name, path: file }],
          modules: [],
          dependencies: [],
        },
      },
    ],
    include: ['**/*.ashfox'],
    ignore: [],
    build: { directory: 'dist/build' },
    exports: [],
  });

// 1. Damerau-Levenshtein, maxDistance = 2, alphabetical tie-break, camelCase/kebab-case traps
assert.equal(damerauLevenshtein('abc', 'abc'), 0);
assert.equal(damerauLevenshtein('pos', 'ops'), 1);
assert.equal(damerauLevenshtein('abc', 'cba'), 2);
assert.equal(damerauLevenshtein('ab', 'ba'), 1);
assert.equal(toSnakeCaseTrap('sampleRate'), 'sample_rate');
assert.equal(toSnakeCaseTrap('mirror-x'), 'mirror_x');
assert.equal(suggestClosest('sampleRate', ['duration', 'sample_rate', 'channels']), 'sample_rate');
assert.equal(suggestClosest('mirror-x', ['mirror_x', 'mirror_y']), 'mirror_x');
// Alphabetical tie-break when two candidates tie at distance 1
assert.equal(suggestClosest('cat', ['bat', 'hat']), 'bat');
// Distance > 2 returns null
assert.equal(suggestClosest('completely_wrong', ['fps', 'loop']), null);
// Unit trap suggestion
assert.equal(suggestUnit('seconds'), 's');
assert.equal(suggestUnit('degre'), 'deg');
assert.equal(docsHint('model'), "Hint: run 'ashfox docs model'");

// 2. Program parser & asset compiler: model / rig / motion / surface suggestions + hints
{
  const parsed = parseAshfoxProgram('ashfox 1\nmodle hero {\n}', 'hero.ashfox');
  assert.ok(parsed.diagnostics.length > 0);
  assert.match(parsed.diagnostics[0]!.message, /Did you mean "model"\?/);
  assert.equal(parsed.diagnostics[0]!.hint, "Hint: run 'ashfox docs model'");
}
{
  const parsed = parseAssetSource(
    'ashfox 1\nmodel hero {\n  resource hero_rig : rig_contract {\n    joint body {\n      channels = [rotaton];\n    }\n  }\n}\n',
    'hero.ashfox',
  );
  assert.ok(parsed.diagnostics.length > 0);
  assert.ok(parsed.diagnostics.some((d) => /Did you mean "rotation"\?/.test(d.message)));
  assert.ok(parsed.diagnostics.some((d) => d.hint === "Hint: run 'ashfox docs rig'"));
}
{
  const heronPath = path.resolve(
    __dirname,
    '../../../../docs/showcase/assets/models/tideline_heron.ashfox',
  );
  const baseHeron = fs.readFileSync(heronPath, 'utf8');
  const geomBad = baseHeron.replace('cube tailfan {', 'cube tailfan { miror = true;');
  const geomRes = compileDirectoryWorkspace(
    singleEntryConfig('tideline_heron', 'models', 'tideline_heron.ashfox'),
    [{ path: 'assets/models/tideline_heron.ashfox', source: geomBad }],
    stdLibs,
  );
  assert.equal(geomRes.ok, false);
  if (!geomRes.ok) {
    const geomDiag = geomRes.diagnostics.find((d) => d.code === 'asset.invalid-geometry-property');
    assert.ok(geomDiag);
    assert.match(geomDiag.message, /Did you mean "mirror"\?/);
    assert.equal(geomDiag.hint, "Hint: run 'ashfox docs model'");
  }

  const motionBad = baseHeron.replace('loop = loop;', 'loop = looop;');
  const motionRes = compileDirectoryWorkspace(
    singleEntryConfig('tideline_heron', 'models', 'tideline_heron.ashfox'),
    [{ path: 'assets/models/tideline_heron.ashfox', source: motionBad }],
    stdLibs,
  );
  assert.equal(motionRes.ok, false);
  if (!motionRes.ok) {
    const motionDiag = motionRes.diagnostics.find((d) => d.code === 'asset.invalid-motion-loop');
    assert.ok(motionDiag);
    assert.match(motionDiag.message, /Did you mean "loop"\?/);
    assert.equal(motionDiag.hint, "Hint: run 'ashfox docs animation'");
  }

  const surfaceBad = baseHeron.replace(
    'density = 2;',
    'density = 2;\n      render_mode = emssive;',
  );
  const surfaceRes = compileDirectoryWorkspace(
    singleEntryConfig('tideline_heron', 'models', 'tideline_heron.ashfox'),
    [{ path: 'assets/models/tideline_heron.ashfox', source: surfaceBad }],
    stdLibs,
  );
  assert.equal(surfaceRes.ok, false);
  if (!surfaceRes.ok) {
    const surfDiag = surfaceRes.diagnostics.find(
      (d) => d.code === 'asset.texture.invalid-render-mode',
    );
    assert.ok(surfDiag);
    assert.match(surfDiag.message, /Did you mean "emissive"\?/);
    assert.equal(surfDiag.hint, "Hint: run 'ashfox docs surface'");
  }
}

// 3. Sprite domain suggestions + hint
{
  assert.throws(
    () =>
      parseSpriteSource(
        'ashfox 1\nsprite gem {\n  canvs = [16px, 16px];\n  rect body { from = [0px, 0px]; to = [16px, 16px]; color = #ffffff; }\n}',
        'gem.ashfox',
      ),
    (err: unknown) => {
      assert.ok(err instanceof Error);
      assert.match(err.message, /Hint: run 'ashfox docs sprite'/);
      return true;
    },
  );
}

// 4. Structure domain suggestions + hint
{
  assert.throws(
    () =>
      parseStructureSource(
        'ashfox 1\nstructure hut {\n  size = (8b, 6b, 8b);\n  staircase s { style = spirall; at = (2b, 2b); facing = norht; }\n}',
        'hut.ashfox',
      ),
    (err: unknown) => {
      assert.ok(err instanceof Error);
      assert.match(err.message, /Did you mean "spiral"\?/);
      assert.match(err.message, /Hint: run 'ashfox docs structure'/);
      return true;
    },
  );
  // Keep compileStructureUnits exercised via direct export check
  assert.equal(typeof compileStructureUnits, 'function');
}

// 5. Hooks domain suggestions + hint
{
  const parsed = parseHooksSource(
    'ashfox 1\nmodel prop {\n  anchor grip : std.grip {\n    facing = norht;\n  }\n}',
    'prop.ashfox',
  );
  assert.ok(parsed.diagnostics.some((d) => /Did you mean "north"\?/.test(d.message)));
  assert.ok(parsed.diagnostics.some((d) => d.hint === "Hint: run 'ashfox docs hooks'"));

  const validParsed = parseHooksSource(
    'ashfox 1\nstructure keep {\n  anchor door : std.door_hinge {\n    facing = north;\n    lockd = true;\n  }\n}',
    'keep.ashfox',
  );
  const validated = validateHooksUnit(validParsed.unit);
  const unknownProp = validated.diagnostics.find((d) => d.code === 'hooks.unknown-property');
  assert.ok(unknownProp);
  assert.match(unknownProp.message, /Did you mean "locked"\?/);
  assert.equal(unknownProp.hint, "Hint: run 'ashfox docs hooks'");
}

// 6. Sound domain suggestions + hint via compileDirectoryWorkspace
{
  const compiled = compileDirectoryWorkspace(singleEntryConfig('beep', 'sounds', 'beep.ashfox'), [
    {
      path: 'assets/sounds/beep.ashfox',
      source:
        'ashfox 1\nsound beep {\n  profile = interface;\n  sampleRate = 48000hz;\n  duration = 0.2s;\n  voice v : osc { pitch = 440hz; }\n  seq s { step hit { voice = v; at = 0s; } }\n}',
    },
  ]);
  assert.equal(compiled.ok, false);
  if (!compiled.ok) {
    assert.match(compiled.diagnostics[0]!.message, /Did you mean "sample_rate"\?/);
    assert.equal(compiled.diagnostics[0]!.hint, "Hint: run 'ashfox docs sound'");
  }
}

// 7. VFX, PR #47 interior, PR #48 motionStmt, and PR #49 primitives/PBR suggestions + hints
{
  assert.throws(
    () =>
      parseVfxSource(
        'ashfox 1\nvfx spark {\n  duration = 0.5;\n  emiter burst {\n    at = 0..0.4;\n  }\n}',
        'spark.ashfox',
      ),
    (err: unknown) => {
      assert.ok(err instanceof VfxInputError);
      assert.match(err.message, /Did you mean "emitter"\?/);
      assert.equal(err.detail.hint, "Hint: run 'ashfox docs vfx'");
      return true;
    },
  );
  assert.throws(
    () =>
      parseVfxSource(
        'ashfox 1\nvfx spark {\n  element slash : slash_arc {\n    color = cor;\n  }\n}',
        'spark.ashfox',
      ),
    (err: unknown) => {
      assert.ok(err instanceof VfxInputError);
      assert.match(err.message, /Did you mean "core"\?/);
      assert.equal(err.detail.hint, "Hint: run 'ashfox docs vfx'");
      return true;
    },
  );
}
{
  assert.throws(
    () =>
      parseStructureSource(
        'ashfox 1\nstructure hall {\n  size = (10b, 6b, 10b);\n  floor f {\n    at = 0b;\n    height = 4b;\n    room main {\n      from = (1b, 1b);\n      size = (7b, 7b);\n      interior {\n        dna { arch = rustic; }\n        partiion divider { axis = x; }\n      }\n    }\n  }\n}',
        'hall.ashfox',
      ),
    (err: unknown) => {
      assert.ok(err instanceof Error);
      assert.match(err.message, /Did you mean "partition"\?/);
      assert.match(err.message, /Hint: run 'ashfox docs structure'/);
      return true;
    },
  );
}
{
  const ikBad = parseAssetSource(
    'ashfox 1\nmodel bot {\n  motion walk : BotRig {\n    duration = 1s;\n    fps = 24;\n    loop = loop;\n    ik leg {\n      foot_lok = 0..1;\n    }\n  }\n}',
    'bot.ashfox',
  );
  assert.ok(ikBad.diagnostics.some((d) => /Did you mean "foot_lock"\?/.test(d.message)));
  assert.ok(ikBad.diagnostics.some((d) => d.hint === "Hint: run 'ashfox docs animation'"));
}
{
  const heronPath = path.resolve(
    __dirname,
    '../../../../docs/showcase/assets/models/tideline_heron.ashfox',
  );
  const baseHeron = fs.readFileSync(heronPath, 'utf8');
  const misplaced = baseHeron.replace(
    'expression_slot gaze {',
    'expression_slot gaze { position = (1u,2u,3u);',
  );
  const slot = compileDirectoryWorkspace(
    singleEntryConfig('tideline_heron', 'models', 'tideline_heron.ashfox'),
    [{ path: 'assets/models/tideline_heron.ashfox', source: misplaced }],
    stdLibs,
  );
  assert.ok(
    !slot.ok &&
      slot.diagnostics.some(
        (d) => d.code === 'asset.surface-chart-binding' && d.message.includes('position'),
      ),
  );
  const pbrBad = baseHeron.replace('density = 2;', 'density = 2;\n      roughness = 2;');
  const pbrRes = compileDirectoryWorkspace(
    singleEntryConfig('tideline_heron', 'models', 'tideline_heron.ashfox'),
    [{ path: 'assets/models/tideline_heron.ashfox', source: pbrBad }],
    stdLibs,
  );
  assert.equal(pbrRes.ok, false);
  if (!pbrRes.ok) {
    const pbrDiag = pbrRes.diagnostics.find((d) => d.code === 'asset.texture.invalid-pbr');
    assert.ok(pbrDiag);
    assert.equal(pbrDiag.hint, "Hint: run 'ashfox docs surface'");
  }
}

process.stdout.write('suggest: fuzzy suggestions, case traps, and domain hints passed\n');

{
  function broken(source: string): readonly SourceFailure[] {
    try {
      inspectNativeSource(source, 'a.ashfox');
    } catch (error) {
      const issues = sourceFailures(error);
      assert.ok(issues && issues.length > 0, String(error));
      for (const d of issues) {
        const span = d.location?.span;
        assert.ok(span, JSON.stringify(d));
        assert.equal(d.location?.file, 'a.ashfox');
        assert.ok(
          span.start.offset >= 0 &&
            span.end.offset >= span.start.offset &&
            span.end.offset <= source.length,
        );
      }
      return issues;
    }
    assert.fail(source);
  }

  const assignmentErrors = (count: number) =>
    Array.from({ length: count }, (_, i) => 'bad_' + i + ' = ;').join('\n');
  const unit = (kind: string, body: string) => `ashfox 1\n${kind} a {\n${body}\n}`;
  const corpus = new Set<string>();
  for (const kind of ['module', 'model', 'sound', 'sprite', 'structure', 'vfx', 'world']) {
    for (const n of [1, 2, 3, 4, 5, 10, 20, 24]) {
      const body =
        kind === 'model' || kind === 'module'
          ? Array.from({ length: n }, (_, i) => 'unknown_' + i + ';').join('\n')
          : assignmentErrors(n);
      const source = unit(kind, body);
      corpus.add(source);
      const issues = broken(source);
      assert.deepEqual(issues, broken(source));
      assert.equal(issues.length, Math.min(20, n), JSON.stringify(issues));
      assert.ok(issues.every((d) => !d.fix));
    }
  }

  const config = (names: readonly string[]) =>
    JSON.stringify({
      format: 'ashfox-workspace',
      version: 1,
      name: 'demo',
      packages: [
        {
          name: 'demo',
          root: 'assets/vfx',
          manifest: {
            format: 'ashfox-package',
            version: 1,
            entries: names.map((name) => ({ name, path: name + '.ashfox' })),
            modules: [],
            dependencies: [],
          },
        },
      ],
      include: ['**/*.ashfox'],
      ignore: [],
      build: { directory: 'dist/build' },
      exports: [],
    });
  const good = fs.readFileSync(
    path.resolve(__dirname, '../../../../docs/showcase/assets/vfx/sand_eddy.ashfox'),
    'utf8',
  );
  const compile = (source: string) =>
    compileDirectoryWorkspace(config(['sand_eddy']), [
      { path: 'assets/vfx/sand_eddy.ashfox', source },
    ]);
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
    assert.ok(good.includes(field + ' ='));
    const typo = field.slice(0, -1);
    const source = good.replace(field + ' =', typo + ' =');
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
    const result = compile(repaired);
    if (result.ok) improved++;
    else
      assert.ok(result.diagnostics.length <= problems.length, JSON.stringify(result.diagnostics));
  }
  assert.ok(corpus.size >= 60 && fixed >= 6, `${corpus.size} sources with ${fixed} repairs`);
  assert.ok(improved >= 0.9 * fixed);

  const typo = unit('model', 'settings { forwad = north; }');
  const issues = broken(typo);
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
  const preview = broken(unit('model', 'preview { siz = (45,42); zom = 1; }'));
  assert.deepEqual(
    preview.map((d) => [d.actual, d.fix?.replacement]),
    [
      ['siz', 'size'],
      ['zom', 'zoom'],
    ],
  );
  const invalidKeys = Array.from({ length: 5 }, (_, i) => 'unknown_' + i + ' = 1;').join(' ');
  const files = ['a', 'b'].map((name) => ({
    path: 'assets/vfx/' + name + '.ashfox',
    source: unit('vfx', invalidKeys).replace('vfx a', 'vfx ' + name),
  }));
  const failed = compileDirectoryWorkspace(config(['a', 'b']), files);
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
    const [issue] = broken(unit('sound', old + ' = 1;'));
    assert.equal(issue?.code, 'sound.syntax');
    assert.equal(issue.actual, old);
    if (old === 'sampleRate') assert.deepEqual(issue.suggestions, ['sample_rate']);
  }
  for (const body of ['forwad = invalid;', 'forwad = north; forwar = east;']) {
    const errors = broken(unit('model', 'settings { ' + body + ' }'));
    assert.ok(errors.every((d) => !d.fix));
  }
  assert.ok(broken(unit('vfx', 'duraton = nope;')).every((d) => !d.fix));
  assert.equal(broken(unit('model', 'settings {forward = ; profile = ;}')).length, 2);
  assert.equal(broken(unit('vfx', 'x = (; y = ;')).length, 2);
  const checkOffsets = (source: string, roots: RegExp) => {
    const expected = Array.from(source.matchAll(roots), (m) => m.index);
    const actual = broken(source).map((d) => d.location!.span!.start.offset);
    assert.deepEqual(actual, expected);
  };
  for (const kind of ['vfx', 'world']) {
    const roots = /(?<= = )[@;]/g;
    checkOffsets(unit(kind, 'x = ; y = @; z = ;'), roots);
    checkOffsets(unit(kind, 'x = @ ; ' + assignmentErrors(19)), roots);
    for (const gap of ['', ' ', ' /* comment */ ', ' // comment\n']) {
      checkOffsets(unit(kind, 'x = @' + gap + '; y = ;'), roots);
    }
  }
  const elements = (n: number) =>
    Array.from({ length: n }, (_, i) => 'element e' + i + ' : beam { widht = 1; }').join(' ');
  checkOffsets(unit('vfx', 'bad_root = 1; ' + elements(4)), /bad_root|widht/g);
  for (const kind of ['sprite', 'structure', 'world', 'sound', 'vfx']) {
    const problems = broken(unit(kind, invalidKeys));
    assert.equal(problems.length, 5, JSON.stringify(problems));
    const hasFields = problems.every((d) => d.expected?.fields?.length);
    assert.ok(hasFields, kind);
  }
  for (const [kind, body] of [
    ['sound', 'voice a : osc { pitc = 1; wrong = ";}"; } master {bad = 1; foo = 2;} bar = 3;'],
    ['model', 'preview { widt = 45; } preview b {hight = 42;} wrong; bad; last;'],
    ['model', 'design params { x: wat = 1; y: wat = 2; z: wat = 3; } bad; last;'],
    ['vfx', elements(5)],
  ] as const) {
    const issues = broken(unit(kind, body));
    assert.equal(issues.length, 5, JSON.stringify(issues));
  }
  const hookSource = unit(
    'model',
    'anchor a : std.grip { facing = nort; shape = bax; } anchor b : std.grip { facing = westt; shape = bo; frame = abc; }',
  );
  const hookErrors = parseHooksSource(hookSource).diagnostics;
  assert.equal(hookErrors.length, 5, JSON.stringify(hookErrors));
  assert.ok(hookErrors.every((d) => d.span.end.offset > d.span.start.offset));
  const hooks = parseHooksSource(unit('structure', 'anchor gate : std.entry { facing = nort; }'));
  assert.equal(hooks.diagnostics[0]?.suggestions?.[0], 'north');
  assert.equal(hooks.diagnostics[0]?.actual, 'nort');
}
