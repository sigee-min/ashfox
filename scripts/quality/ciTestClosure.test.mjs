import assert from 'node:assert/strict';
import './ciRuntimeReads.test.mjs';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { ALWAYS_UNIT_BUDGET, buildTestClosureIndex, selectTestUnits } from './ciTestClosure.mjs';
import { scanRuntimeReads } from './ciRuntimeReads.mjs';
import { assertExactPartition, planAffectedJobs } from './ciAssignments.mjs';
import { readCaptureGroups } from './ciInventory.mjs';
const require = createRequire(import.meta.url);
const {
  affectedEffectfulModules,
  createModuleClosureIndex,
  eagerModuleClosure,
  resolveModuleClosure,
} = require('./moduleGraph');
const ROOT = path.resolve(import.meta.dirname, '../..');
const ALL = { engine: true, cli: true, products: true, site: true, sound: true };
const NONE = Object.fromEntries(Object.keys(ALL).map((key) => [key, false]));
const makeUnit = (kind, id) => ({ kind, id, cost: 1, exclusive: false });

const graphFixture = (overrides = {}) => {
  const fixtures = {
    'leaf.ts': 'export const leaf = 1;',
    'other.ts': 'export const other = 2;',
    'effect.ts': 'export const effect = 3;',
    'inner.ts':
      "import './effect'; export { leaf as Leaf } from './leaf'; export type { Other } from './type';",
    'type.ts': 'export type Other = string;',
    'barrel.ts': "export * from './inner'; export { other } from './other';",
    'entry.ts': "import { Leaf } from './barrel';",
    ...overrides,
  };
  const sources = new Map(
    Object.entries(fixtures).map(([name, source]) => [path.join(ROOT, name), source]),
  );
  const index = createModuleClosureIndex({
    files: [...sources.keys()],
    sources,
  });
  const closure = resolveModuleClosure(index, path.join(ROOT, 'entry.ts'));
  return {
    files: [...closure.files].map((file) => path.relative(ROOT, file)).sort(),
    always: closure.hasDynamicSpecifier,
  };
};

assert.deepEqual(graphFixture().files, [
  'barrel.ts',
  'effect.ts',
  'entry.ts',
  'inner.ts',
  'leaf.ts',
]);
assert.deepEqual(graphFixture({ 'entry.ts': "import type { Other } from './barrel';" }).files, [
  'barrel.ts',
  'effect.ts',
  'entry.ts',
  'inner.ts',
  'type.ts',
]);
const wholeBarrel = 'barrel.ts effect.ts entry.ts inner.ts leaf.ts other.ts type.ts'.split(' ');
for (const source of [
  "import * as mod from './barrel';",
  "void import('./barrel');",
  "require('./barrel');",
  "require.resolve('./barrel');",
  "import mod = require('./barrel');",
  "import { Missing } from './barrel';",
]) {
  assert.deepEqual(graphFixture({ 'entry.ts': source }).files, wholeBarrel, source);
}
for (const statement of [
  "export * from './missing';",
  'const effect = true;',
  "console.log('effect');",
]) {
  const result = graphFixture({
    'barrel.ts': `export * from './inner'; export { other } from './other'; ${statement}`,
  });
  assert.deepEqual(result.files, wholeBarrel, statement);
}
assert.deepEqual(
  graphFixture({
    'barrel.ts': "export { Leaf } from './inner'; export { other } from './other';",
    'entry.ts': "import { other } from './barrel';",
  }).files,
  ['barrel.ts', 'effect.ts', 'entry.ts', 'inner.ts', 'other.ts'],
);
for (const expr of ['import(name)', 'require(name)']) {
  assert.equal(graphFixture({ 'entry.ts': `const name = './barrel'; ${expr};` }).always, true);
}
assert.equal(graphFixture({ 'entry.ts': "import './deleted';" }).always, true);
// Finding 1: fail closed when an eagerly evaluated barrel sibling has a nonliteral load.
assert.equal(
  graphFixture({
    'barrel.ts': "export { safe } from './safe'; export { dyn } from './dyn';",
    'safe.ts': 'export const safe = 1;',
    'dyn.ts': 'export const dyn = (p) => require(p); require(dynamicTarget);',
    'entry.ts': "import { safe } from './barrel';",
  }).always,
  true,
);

// AST-only effects: literal/function containers are pure; evaluating a call,
// side-effect import, static initializer, computed class name or parse error is not.
const effectsOf = (source, base) => {
  const file = path.join(ROOT, 'leaf.ts');
  const sources = new Map([[file, source]]);
  const index = createModuleClosureIndex({ files: [file], sources });
  return affectedEffectfulModules(index, [file], base ? new Map([[file, base]]) : new Map()).has(
    file,
  );
};
for (const source of [
  'export const literal = 1;',
  'const object = { a: [1, true, () => 2] }; export { object };',
  'export class Pure { static x = 1; get x() { return 2; } }',
  'export const template = `x${1}`;',
])
  assert.equal(effectsOf(source), false, source);
for (const source of [
  'export const value = call();',
  'export const value = new Map();',
  'import "./missing";',
  'export class Effect { static { call(); } }',
  'export class Effect { static x = call(); }',
  'export class Effect { static [call()] = 0; }',
  'export const { x = initialize() } = {};',
  'export const [y = initialize()] = [];',
  'export const { [key()]: z } = obj;',
  'throw new Error("mutation");',
  'export const broken = ;',
])
  assert.equal(effectsOf(source), true, source);
assert.equal(effectsOf('export const safe = 1;', 'throw new Error("base effect");'), true);
const effectFiles = {
  'leaf.ts': 'export const leaf = 1;',
  'other.ts': "import { leaf } from './leaf'; export const other = leaf + 1;",
  'unrelated.ts': 'export const unrelated = 2;',
  'barrel.ts': "export { other } from './other'; export { unrelated } from './unrelated';",
  'entry.ts': "import { unrelated } from './barrel';",
};
const effectSources = new Map(
  Object.entries(effectFiles).map(([file, source]) => [path.join(ROOT, file), source]),
);
const effectIndex = createModuleClosureIndex({
  files: [...effectSources.keys()],
  sources: effectSources,
});
const affected = affectedEffectfulModules(effectIndex, [path.join(ROOT, 'leaf.ts')]);
assert.ok(affected.has(path.join(ROOT, 'other.ts')));
assert.ok(
  eagerModuleClosure(effectIndex, path.join(ROOT, 'entry.ts')).has(path.join(ROOT, 'other.ts')),
);
assert.ok(
  !resolveModuleClosure(effectIndex, path.join(ROOT, 'entry.ts')).files.has(
    path.join(ROOT, 'other.ts'),
  ),
);
// Finding 2: affected top-level effects traverse the static reverse-import graph, including unselected barrel re-exports.
const staticRevFiles = {
  'leaf.ts': 'export const leaf = 1;',
  'sibling.ts': 'export const sibling = 2;',
  'barrel1.ts': "export { leaf } from './leaf'; export { sibling } from './sibling';",
  'effectful.ts': "import { sibling } from './barrel1'; export const eff = init(sibling);",
  'unrelated.ts': 'export const unrelated = 3;',
  'barrel2.ts': "export { eff } from './effectful'; export { unrelated } from './unrelated';",
  'entry.ts': "import { unrelated } from './barrel2';",
};
const staticRevSources = new Map(
  Object.entries(staticRevFiles).map(([file, source]) => [path.join(ROOT, file), source]),
);
const staticRevIndex = createModuleClosureIndex({
  files: [...staticRevSources.keys()],
  sources: staticRevSources,
});
assert.ok(
  affectedEffectfulModules(staticRevIndex, [path.join(ROOT, 'leaf.ts')]).has(
    path.join(ROOT, 'effectful.ts'),
  ),
);
assert.ok(
  eagerModuleClosure(staticRevIndex, path.join(ROOT, 'entry.ts')).has(
    path.join(ROOT, 'effectful.ts'),
  ),
);
// Finding 3: top-level binding pattern defaults are effectful for eager barrel importers.
const bindingPatternFiles = {
  'leaf.ts': 'export const { x = initialize() } = {};',
  'other.ts': 'export const other = 1;',
  'barrel.ts': "export { x } from './leaf'; export { other } from './other';",
  'entry.ts': "import { other } from './barrel';",
};
const bindingPatternSources = new Map(
  Object.entries(bindingPatternFiles).map(([file, source]) => [path.join(ROOT, file), source]),
);
const bindingPatternIndex = createModuleClosureIndex({
  files: [...bindingPatternSources.keys()],
  sources: bindingPatternSources,
});
assert.ok(
  affectedEffectfulModules(bindingPatternIndex, [path.join(ROOT, 'leaf.ts')]).has(
    path.join(ROOT, 'leaf.ts'),
  ),
);
assert.ok(
  eagerModuleClosure(bindingPatternIndex, path.join(ROOT, 'entry.ts')).has(
    path.join(ROOT, 'leaf.ts'),
  ),
);

const scan = (source) =>
  scanRuntimeReads(path.join(ROOT, 'packages/engine-core/tests/fixture.test.ts'), source, ROOT);
assert.deepEqual(
  scan(
    "import { readFileSync } from 'node:fs'; readFileSync('docs/showcase/assets/worlds/village.ashfox');",
  ).roots,
  new Set(['docs/showcase/assets/worlds/village.ashfox']),
);
// Finding 4: unknown path segments must fail closed unless statically confined to the inferred root.
assert.equal(
  scan(
    "import fs from 'fs'; import path from 'path'; fs.readdirSync(path.join('packages/library/std', name));",
  ).always,
  true,
);
assert.equal(
  scan(
    "import fs from 'fs'; import path from 'path'; fs.readFileSync(path.resolve('packages/library/std', suppliedPath));",
  ).always,
  true,
);
assert.equal(
  scan(
    "import fs from 'fs'; import path from 'path'; fs.readFileSync(path.resolve('packages/library/std', '/abs/showcase/a.ashfox'));",
  ).always,
  true,
);
assert.equal(
  scan(
    "import fs from 'fs'; import path from 'path'; fs.readFileSync(path.join('packages/library/std', `../${suppliedPath}`));",
  ).always,
  true,
);
assert.deepEqual(
  scan(
    "import fs from 'fs'; import path from 'path'; const dir = 'packages/library/std'; for (const e of fs.readdirSync(dir)) fs.readFileSync(path.join(dir, e));",
  ),
  { roots: new Set(['packages/library/std']), spawnsCli: false, always: false },
);
assert.equal(scan("import { readFileSync as read } from 'fs'; read(getPath());").always, true);
assert.equal(scan("const { readFileSync: read } = require('fs'); read(getPath());").always, true);
assert.equal(
  scan("import fs from 'fs'; let file = 'docs/showcase/a'; file = dynamic; fs.readFileSync(file);")
    .always,
  true,
);
assert.equal(
  scan("import fs from 'fs'; fs.readFileSync('packages/library/std/example.ashfox');").always,
  false,
);

assert.equal(
  scan("import fs from 'fs'; const read = fs.readFileSync; read(getPath());").always,
  true,
);
assert.equal(scan("require('node:fs').readFileSync(getPath());").always, true);
assert.deepEqual(scan("import { readFileSync } from 'node:fs'; readFileSync(0, 'utf8');"), {
  roots: new Set(),
  spawnsCli: false,
  always: false,
});
assert.equal(scan("import fs from 'node:fs'; fs.readFileSync(3, 'utf8');").always, true);
assert.deepEqual(
  scan(
    "import fs from 'fs'; const { readFileSync: read } = fs; read('packages/library/std/a.ashfox');",
  ).roots,
  new Set(['packages/library/std/a.ashfox']),
);

const makeFixtureTree = (root, sources) => {
  for (const [name, source] of Object.entries(sources)) {
    const file = path.join(root, name);
    mkdirSync(path.dirname(file), { recursive: true });
    writeFileSync(file, source);
  }
};

const scratch = mkdtempSync(path.join(tmpdir(), 'ashfox-closure-'));
try {
  const engine = 'packages/engine-core';
  const cli = 'apps/cli';
  const leaf = `${engine}/src/leaf.ts`;
  const world = `${engine}/src/compiler/world/compile.ts`;
  const test = (name) => `${engine}/tests/${name}.test.ts`;
  const a = test('a');
  const b = test('b');
  const c = test('c');
  const reader = test('reader');
  const unknown = test('unknown');
  const dyn = test('dynamic');
  const cliDirect = `${cli}/tests/integration/direct.test.ts`;
  const capture = `${cli}/tests/integration/capture.test.ts`;
  const groups = { capture: 'capture.test.ts' };
  makeFixtureTree(scratch, {
    'package.json': JSON.stringify({ workspaces: [engine] }),
    'tsconfig.json': JSON.stringify({
      compilerOptions: {
        baseUrl: '.',
        paths: { '@ashfox/engine-core': [`${engine}/src/index.ts`] },
      },
    }),
    [`${engine}/package.json`]: JSON.stringify({ main: 'src/index.ts' }),
    [`${engine}/src/index.ts`]:
      "export { leaf } from './leaf'; export { world } from './compiler/world/compile';",
    [leaf]: 'export const leaf = 1;',
    [world]: 'export const world = 2;',
    [a]: "import { leaf } from '@ashfox/engine-core';",
    [b]: "import { world } from '../src/index';",
    [c]: "import { world } from '../src/compiler/world/compile';",
    [reader]:
      "import { readFileSync } from 'node:fs'; readFileSync('docs/showcase/assets/worlds/example.ashfox');",
    [unknown]: "import { readFileSync } from 'node:fs'; readFileSync(pathFromEnvironment);",
    [dyn]: 'import(pathFromEnvironment);',
    [`${cli}/src/main.ts`]: "import { world } from '@ashfox/engine-core';",
    'packages/render-core/src/observation/browser.ts': 'export const browser = 1;',
    'packages/render-core/src/devViewer.ts': 'export const viewer = 1;',
    [`${cli}/src/direct.ts`]: "import { leaf } from '@ashfox/engine-core';",
    [cliDirect]: "import '../../src/direct';",
    [capture]: "const cli = 'apps/cli/dist/ashfox.cjs';",
    'scripts/release/stable.js': "const { ok } = require('./validate'); module.exports = { ok };",
    'scripts/release/validate.js':
      "const { manifest } = require('../quality/manifest'); module.exports = { ok: manifest };",
    'scripts/quality/manifest/index.js': 'module.exports = { manifest: true };',
  });
  const units = [
    ...[a, b, c, reader, unknown, dyn].map((id) => makeUnit('engine', id)),
    makeUnit('cli', cliDirect),
    makeUnit('capture', 'capture'),
  ];
  const index = buildTestClosureIndex(scratch);
  const plan = (files, flags = ALL, ix = index) =>
    planAffectedJobs(units, flags, new Set(), files, groups, ix);
  const selected = (result, kind) => result.jobs.flatMap((job) => job[kind]).sort();
  const leafPlan = plan([leaf]);
  const other = 'docs/showcase/assets/worlds/other.ashfox';
  assert.deepEqual(selected(plan([other]), 'engine'), [dyn, unknown].sort());
  const mixed = plan([leaf, world]);
  assert.deepEqual(mixed, plan([world, leaf, world]));
  assert.deepEqual(mixed.summary.excluded, ['engine:' + reader]);
  assert.deepEqual(
    mixed.summary.included,
    units
      .filter((unit) => unit.id !== reader)
      .map((unit) => unit.kind + ':' + unit.id)
      .sort(),
  );
  const testOnly = plan([cliDirect]);
  assert.deepEqual(testOnly.summary.included, ['cli:' + cliDirect]);
  assert.deepEqual(
    testOnly.jobs.flatMap((job) => job.cli),
    [cliDirect],
  );
  assert.deepEqual(selected(leafPlan, 'engine'), [a, dyn, unknown].sort());
  assert.deepEqual(selected(leafPlan, 'cli'), [cliDirect]);
  assert.deepEqual(selected(leafPlan, 'capture'), []);
  assert.equal(leafPlan.summary.alwaysCounts.capture, 0);
  assert.deepEqual(selected(plan([world]), 'engine'), [b, c, dyn, unknown].sort());
  assert.deepEqual(selected(plan([world]), 'capture'), ['capture']);
  const moduleOnly = plan(['docs/showcase/assets/models/finishes/climbing_gecko.ashfox']);
  assert.deepEqual(selected(moduleOnly, 'capture'), ['capture']);
  assert.deepEqual(selected(moduleOnly, 'cli'), []);
  assert.deepEqual(selected(plan(['scripts/release/stable.json']), 'capture'), ['capture']);
  // CLI build helpers importing scripts/quality/manifest resolve cleanly instead of forcing always.
  assert.deepEqual(selected(plan(['scripts/quality/manifest/index.js']), 'capture'), ['capture']);
  assert.deepEqual(
    selected(plan(['docs/showcase/assets/worlds/example.ashfox']), 'engine'),
    [dyn, reader, unknown].sort(),
  );
  assert.deepEqual(
    selected(plan([`${engine}/package.json`]), 'engine'),
    [a, b, dyn, unknown].sort(),
  );
  assert.deepEqual(selected(plan([leaf], { ...NONE, engine: true }), 'cli'), [cliDirect]);
  assert.deepEqual(plan(null, NONE).summary.selectedByKind, { engine: 6, cli: 1, capture: 1 });
  // Literal require.resolve() is a dependency when used as a subprocess preload.
  const subprocess = test('subprocess');
  writeFileSync(
    path.join(scratch, subprocess),
    "import { execFileSync } from 'node:child_process'; execFileSync(process.execPath, ['-r', require.resolve('./a.test')]);",
  );
  const subprocessUnit = makeUnit('engine', subprocess);
  assert.deepEqual(
    selectTestUnits([subprocessUnit], [leaf], groups, buildTestClosureIndex(scratch)).selectedUnits,
    [subprocessUnit],
  );

  // An enumerated namespace cannot attribute individual export reads. Follow the
  // actual namespace-valued factory, not an unrelated Object.keys(data) call.
  const namespace = test('namespace');
  const namespaceUnit = makeUnit('engine', namespace);
  const moduleFactory =
    "import { world } from '../src/index'; const load = () => require('../src/compiler/world/compile'); const ns = load(); ";
  writeFileSync(path.join(scratch, namespace), moduleFactory + 'Object.keys(ns);');
  assert.deepEqual(
    selectTestUnits([namespaceUnit], [leaf], groups, buildTestClosureIndex(scratch)).selectedUnits,
    [namespaceUnit],
  );
  writeFileSync(path.join(scratch, namespace), moduleFactory + 'Object.keys({ world });');
  assert.deepEqual(
    selectTestUnits([namespaceUnit], [leaf], groups, buildTestClosureIndex(scratch)).selectedUnits,
    [],
  );

  // A newly effectful pure leaf is evaluated by every eager barrel importer.
  const effectfulLeaf = 'export const leaf = 1; throw new Error("top-level mutation");';
  writeFileSync(path.join(scratch, leaf), effectfulLeaf);
  const effectPlan = plan([leaf], ALL, buildTestClosureIndex(scratch));
  assert.deepEqual(selected(effectPlan, 'engine'), [a, b, dyn, unknown].sort());
  assert.deepEqual(selected(effectPlan, 'capture'), ['capture']);
  // The base version must remain authoritative when an effect is removed in head.
  writeFileSync(path.join(scratch, leaf), 'export const leaf = 1;');
  const baseIndex = buildTestClosureIndex(
    scratch,
    new Map([[path.join(scratch, leaf), effectfulLeaf]]),
  );
  assert.deepEqual(selected(plan([leaf], ALL, baseIndex), 'engine'), [a, b, dyn, unknown].sort());
  // Round 2 planner fixtures: cyclic imported constant and mutated path catalog both fail closed.
  const cyclicTest = test('cyclic');
  const mutatedCatalogTest = test('mutatedcatalog');
  makeFixtureTree(scratch, {
    [`${engine}/tests/cycleA.ts`]:
      "import { B } from './cycleB'; export const A = false ? B : 'packages/library/std/a.ashfox';",
    [`${engine}/tests/cycleB.ts`]:
      "import { A } from './cycleA'; export const B = false ? A : 'packages/library/std/b.ashfox';",
    [cyclicTest]: "import fs from 'node:fs'; import { A } from './cycleA'; fs.readFileSync(A);",
    [mutatedCatalogTest]:
      "import fs from 'node:fs'; const catalog = [{ file: 'packages/library/std/a.ashfox' }]; catalog[0].file = 'docs/showcase/a.ashfox'; for (const entry of catalog) fs.readFileSync(entry.file);",
  });
  const round2Sel = selectTestUnits(
    [makeUnit('engine', cyclicTest), makeUnit('engine', mutatedCatalogTest)],
    ['docs/showcase/a.ashfox'],
    groups,
    buildTestClosureIndex(scratch),
  );
  assert.deepEqual(
    round2Sel.selectedUnits.map((u) => u.id).sort(),
    [cyclicTest, mutatedCatalogTest].sort(),
  );
  assert.equal(round2Sel.alwaysCounts.engine, 2);

  // Independent coverage oracle: deleting a required import edge must not silently shrink the partition.
  writeFileSync(path.join(scratch, a), 'export {};');
  const mutated = plan([leaf], ALL, buildTestClosureIndex(scratch));
  assert.throws(
    () =>
      assertExactPartition(
        'leaf coverage',
        [a, dyn, unknown],
        mutated.jobs.map((job) => job.engine),
      ),
    /unassigned=.*a\.test\.ts/,
  );
} finally {
  rmSync(scratch, { recursive: true, force: true });
}

// Ratchet against the real discovery authorities. No synthetic count or hand-maintained test list.
const list = (runner, args) =>
  JSON.parse(execFileSync(process.execPath, [runner, ...args, '--list'], { cwd: ROOT }));
const realGroups = readCaptureGroups();
const realUnits = [
  ...list('packages/engine-core/run.js', []).map((id) => makeUnit('engine', id)),
  ...list('apps/cli/run.js', ['default']).map((id) => makeUnit('cli', id)),
  ...Object.keys(realGroups).map((id) => makeUnit('capture', id)),
];
const leaf = 'packages/engine-core/src/animation/playback.ts';
const index = buildTestClosureIndex(ROOT);
const real = selectTestUnits(realUnits, [leaf], realGroups, index);
const sdk = 'packages/library/sdk/spec/lifeModels.ts';
const sdkSelection = selectTestUnits(realUnits, [sdk], realGroups, index);
for (const unit of realUnits) {
  const { files } = index.resolveUnit(unit, realGroups);
  if (![...files].some((file) => /\/support\/(propmodel|streets)\.ts$/.test(file))) continue;
  assert.equal(sdkSelection.reasons[unit.kind + ':' + unit.id], sdk, unit.id);
}
for (const [kind, cap] of Object.entries(ALWAYS_UNIT_BUDGET)) {
  assert.ok(
    real.alwaysCounts[kind] <= cap,
    `${kind} always count ${real.alwaysCounts[kind]} exceeds ratchet ${cap}`,
  );
}
assert.ok(real.selectedByKind.engine / real.totalByKind.engine < 0.25);
console.log('ciTestClosure tests ok');
