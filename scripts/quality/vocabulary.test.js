'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { check } = require('./engineVocabulary');

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ashfox-vocabulary-'));
const engine = 'packages/engine-core/src/fixture.ts';
const sdk = 'packages/library/sdk/spec/sample.ts';
const baseline = path.join(root, 'baseline.json');
function write(file, source) {
  const target = path.join(root, file);
  fs.mkdirSync(path.dirname(target), { recursive: true });
  fs.writeFileSync(target, source);
}

try {
  write(
    'packages/library/std/a/module.ashfox',
    `module sample {
    export design CrimsonSky {}
    export design GoldenHour {}
    export surface contract LunarTint {}
    export palette IndigoWash {}
    export component Box {}
    // export design Pretend {}
    /* export design Invented {} */
  }`,
  );
  write('docs/showcase/world.ashfox', 'world lagoon { cue 1s sound "ping" at body; }');
  write('docs/showcase/models/friend.ashfox', 'model curious_friend {}');
  for (const name of ['wall', 'floor', 'roof', 'arc'])
    write('docs/showcase/' + name + '.ashfox', 'model ' + name + ' {}');
  write(engine.replace('.ts', '.test.ts'), "const bad = 'gargoyle_lamp';");
  write('baseline.json', '{}');
  write(
    sdk,
    "const allowed = ['std/core/index','box','arc','floor','roof','wall','pretend','invented','at'];",
  );
  write(
    engine,
    `// 'gargoyle_lamp'
    type Example = 'gargoyle_lamp' | 'other';
    const fixtures = {gargoyle_lamp: 1, 'chair': 2};
    const re = /^(gargoyle_lamp|other)$/;
    const pattern = new RegExp('^(chair|desk)$');
    const std = 'std/core/look/presets';
    asset.id.includes('x');
    assetName.toLowerCase().startsWith('x');
    item.role.endsWith('x');
    /foo/.test(item.tag);
    new RegExp(asset.id);
    re.exec(jointId);
    asset.tags.includes('x');
    other.includes('x');
    const dynamic = \`std/\${key}\`;
    asset.id["includes"]("x");
    /x/["test"](asset.role);
    value.match("^gargoyle_lamp$");
    value.search("^gargoyle_lamp$");
    value["matchAll"]("^chair$");
    value["includes"]("^chair$");
    value[method]("^chair$");
  `,
  );
  const errors = check(root, baseline, false);
  assert.deepEqual(
    errors,
    [
      '2: rule 1 gargoyle_lamp',
      '3: rule 1 gargoyle_lamp',
      '4: rule 1 gargoyle_lamp',
      '18: rule 1 gargoyle_lamp',
      '19: rule 1 gargoyle_lamp',
      '3: rule 1 chair',
      '5: rule 1 chair',
      '20: rule 1 chair',
      '5: rule 1 desk',
      '6: rule 2 std/core/look/presets',
      '7: rule 3 includes',
      '13: rule 3 includes',
      '16: rule 3 includes',
      '8: rule 3 startsWith',
      '9: rule 3 endsWith',
      '10: rule 3 test',
      '17: rule 3 test',
      '11: rule 3 RegExp',
      '12: rule 3 exec',
      '15: rule 2 std/',
    ].map((entry) => engine + ':' + entry),
  );
  write(engine, '');
  const owner = 'packages/library/sdk/spec/timeStages.ts';
  const tuple = "export const WORLD_TIME_STAGES = ['golden_hour', 'chair'] as const;";
  write(owner, tuple + "\nconst other = 'golden_hour';");
  write(sdk, tuple);
  assert.deepEqual(check(root, baseline), [
    sdk + ':1: rule 1 golden_hour',
    sdk + ':1: rule 1 chair',
    owner + ':1: rule 1 chair',
    owner + ':2: rule 1 golden_hour',
  ]);
  write(owner, '');
  write(sdk, "const ids = ['lagoon','curious_friend','crimson_sky','IndigoWash','LunarTint'];");
  assert.deepEqual(
    check(root, baseline, true),
    ['lagoon', 'curious_friend', 'crimson_sky', 'IndigoWash', 'LunarTint'].map(
      (id) => sdk + ':1: rule 1 ' + id,
    ),
  );
  assert.equal(fs.readFileSync(baseline, 'utf8'), '{}');

  write(sdk, "const ids = ['lagoon'];");
  const initial = JSON.stringify({ [sdk]: { 'rule 1 lagoon': 1 } });
  write('baseline.json', initial);
  assert.deepEqual(check(root, baseline, false), []);
  write(sdk, "const ids = ['lagoon',\n'lagoon'];");
  assert.deepEqual(check(root, baseline, true), [sdk + ':2: rule 1 lagoon']);
  assert.equal(fs.readFileSync(baseline, 'utf8'), initial);
  write(
    'baseline.json',
    JSON.stringify({ [sdk]: { 'rule 1 lagoon': 3 }, [engine]: { 'rule 1 chair': 1 } }),
  );
  const before = fs.readFileSync(baseline, 'utf8');
  assert.deepEqual(check(root, baseline), []);
  assert.equal(fs.readFileSync(baseline, 'utf8'), before);
  assert.deepEqual(check(root, baseline, true), []);
  assert.deepEqual(JSON.parse(fs.readFileSync(baseline, 'utf8')), {
    [sdk]: { 'rule 1 lagoon': 2 },
  });
  fs.unlinkSync(path.join(root, sdk));
  assert.deepEqual(check(root, baseline), []);
  assert.deepEqual(check(root, baseline, true), []);
  assert.deepEqual(JSON.parse(fs.readFileSync(baseline, 'utf8')), {});
  write('baseline.json', JSON.stringify({ [sdk]: { 'rule 1 lagoon': -1 } }));
  assert.throws(() => check(root, baseline, true), /Invalid count/);
} finally {
  fs.rmSync(root, { recursive: true, force: true });
}
