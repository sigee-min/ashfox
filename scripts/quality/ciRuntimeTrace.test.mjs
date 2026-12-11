import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { scanRuntimeReads } from './ciRuntimeReads.mjs';
import { buildTestClosureIndex, selectTestUnits } from './ciTestClosure.mjs';
import { jobBlocks } from './ciWorkflow.mjs';

const root = fileURLToPath(new URL('../..', import.meta.url));
const script = fileURLToPath(new URL('./ciRuntimeTrace.mjs', import.meta.url));
const preload = fileURLToPath(new URL('./ciRuntimeTracePreload.cjs', import.meta.url));
const transition = 'packages/engine-core/tests/animation/steptransition.test.ts';
const math = 'packages/engine-core/tests/program/math.test.ts';
const engineRunner = path.join(root, 'packages/engine-core/run.js');
const descendantModule = 'packages/engine-core/src/textures/colorSpace.ts';
const scratch = mkdtempSync(path.join(tmpdir(), 'ashfox-runtime-trace-test-'));
const run = (...args) =>
  execFileSync(process.execPath, [script, ...args], {
    encoding: 'utf8',
    env: {
      ...process.env,
      ASHFOX_TEST_FILES: path.join(scratch, 'unused-shard-list.json'),
      ASHFOX_TEST_SHARD: '2/7',
    },
  });

const testCallbackCatalogs = () => {
  const scan = (body) =>
    scanRuntimeReads(path.join(root, math), `import fs from 'node:fs'; ${body}`, root);
  for (const [catalog, callback, read] of [
    [
      "[{ file: 'library/std/a.ashfox' }]",
      "catalog.forEach((_entry, i, entries) => { entries[i].file = 'showcase/a.ashfox'; });",
      'fs.readFileSync(entry.file);',
    ],
    [
      "[{ file: 'library/std/a.ashfox' }]",
      "catalog.map((entry) => { const alias = entry; alias.file = 'showcase/a.ashfox'; });",
      'fs.readFileSync(entry.file);',
    ],
    [
      "['library/std/a.ashfox']",
      "catalog.reduce((_result, _entry, i, entries) => { entries[i] = 'showcase/a.ashfox'; }, null);",
      'fs.readFileSync(entry);',
    ],
    [
      "['library/std/a.ashfox']",
      "catalog.forEach(function () { arguments[2][0] = 'showcase/a.ashfox'; });",
      'fs.readFileSync(entry);',
    ],
  ]) {
    assert.equal(
      scan(`const catalog = ${catalog}; ${callback} for (const entry of catalog) ${read}`).always,
      true,
      callback,
    );
  }
  assert.deepEqual(
    scan(
      "const catalog = ['library/std/a.ashfox']; catalog.forEach((entry) => fs.readFileSync(entry));",
    ),
    { roots: new Set(['library/std']), spawnsCli: false, always: false },
  );
};

const testWorkflow = () => {
  const workflow = readFileSync(path.join(root, '.github/workflows/ci.yml'), 'utf8');
  const { text: job } = jobBlocks(workflow).find(({ id }) => id === 'static');
  const [smoke, full] = job.split('      - name: Full engine runtime closure trace at PR head');
  assert.match(smoke, /node scripts\/quality\/ciRuntimeTrace\.mjs \\/);
  assert.doesNotMatch(smoke, /ciRuntimeTrace\.mjs --full/);
  assert.match(full, /TRACE_HEAD: \$\{\{ github\.event\.pull_request\.head\.sha \}\}/);
  assert.match(full, /git checkout --detach "\$TRACE_HEAD"/);
  assert.match(full, /node scripts\/quality\/ciRuntimeTrace\.mjs --full/);
  assert.match(full, /steps\.runtime-trace-full\.outcome == 'failure'/);
  assert.match(full, /path: .*\/ashfox-runtime-trace-full\/\*\.json/);
};

const runPreloadFixture = (name, source) => {
  const dir = path.join(scratch, name);
  mkdirSync(dir);
  const fixture = `
    const { createRequire } = require('node:module');
    const [runner, testFile, target, register] = process.argv.slice(1);
    require(register).register();
    createRequire(runner)(testFile);
    ${source}
  `;
  execFileSync(
    process.execPath,
    [
      '--require',
      preload,
      '-e',
      fixture,
      engineRunner,
      path.join(root, math),
      path.join(root, descendantModule),
      path.join(root, 'scripts/tests/tsRegister.js'),
    ],
    { env: { ...process.env, ASHFOX_RUNTIME_TRACE_DIR: dir } },
  );
  const files = readdirSync(dir);
  assert.equal(files.length, 1);
  return JSON.parse(readFileSync(path.join(dir, files[0]), 'utf8'));
};

const testDescendantFallback = () => {
  const fixtureRoot = path.join(scratch, 'closure');
  const write = (rel, source) => {
    const file = path.join(fixtureRoot, rel);
    mkdirSync(path.dirname(file), { recursive: true });
    writeFileSync(file, source);
  };
  write('package.json', '{"workspaces":[]}');
  write('tsconfig.json', '{}');
  write(descendantModule, 'export const descendant = true;');
  const names = ['child', 'worker', 'plain'];
  const units = names.map((name) => ({
    kind: 'engine',
    id: `packages/engine-core/tests/program/${name}.test.ts`,
  }));
  write(units[0].id, "import './launch-child';");
  write(
    'packages/engine-core/tests/program/launch-child.ts',
    "require('child_process').execFileSync(process.execPath, ['-e', '/* dynamic entry */']);",
  );
  write(
    units[1].id,
    "import { Worker } from 'node:worker_threads'; new Worker('/* dynamic entry */', { eval: true });",
  );
  write(units[2].id, 'export {};');
  const index = buildTestClosureIndex(fixtureRoot);
  const result = selectTestUnits(units, [descendantModule], {}, index);
  assert.deepEqual(result.selectedUnits, units.slice(0, 2));
  assert.equal(result.alwaysCounts.engine, 2);
};

try {
  testCallbackCatalogs();
  testWorkflow();
  testDescendantFallback();
  // Invoke static's command with ambient shard inputs. Its trace must stay bounded.
  run('--out-dir', scratch);
  const tracePath = path.join(scratch, 'runtime-trace.json');
  const trace = JSON.parse(readFileSync(tracePath, 'utf8'));
  const validation = JSON.parse(
    readFileSync(path.join(scratch, 'runtime-trace-validation.json'), 'utf8'),
  );
  assert.equal(trace.scope, 'smoke');
  assert.match(trace.headSha, /^[a-f0-9]{40}$/);
  assert.deepEqual(Object.keys(trace.units), [transition, math]);
  assert.ok(
    trace.units[transition].reads.some(
      ([file, name]) =>
        file === 'packages/engine-core/src/animation/bake.ts' && name === 'bakeClip',
    ),
    'the animation export read is traced',
  );
  assert.ok(
    trace.units[math].reads.some(
      ([file, name]) => file === 'packages/engine-core/src/math/vec3.ts' && name === 'cleanVec3',
    ),
    'the direct import is traced',
  );
  assert.equal(validation.scope, 'smoke');
  assert.equal(validation.headSha, trace.headSha);
  assert.equal(validation.unitsExpected, 2);
  assert.equal(validation.unitsTraced, 2);
  assert.equal(validation.files.length, validation.filesChecked);
  assert.ok(validation.files.some(({ file, ok }) => file === descendantModule && ok));
  assert.equal(validation.ok, true);
  assert.equal(trace.units[math].unattributable, false, 'named imports remain attributable');
  assert.equal(trace.units[math].descendantActivity, false);
  assert.match(run('--validate-only', tracePath), /scope=smoke .*units=2\/2 .*ok=true/);
  const uncovered = path.join(scratch, 'uncovered-descendant.json');
  trace.units[math].descendantActivity = true;
  writeFileSync(uncovered, JSON.stringify(trace));
  assert.throws(
    () => run('--validate-only', uncovered),
    ({ status, stdout }) => status === 1 && /descendantFallbackViolations=1/.test(stdout),
  );
  const namespace = runPreloadFixture('namespace', 'Object.keys(require(target));');
  assert.equal(namespace.unattributable, true, 'namespace enumeration triggers fallback');
  assert.ok(namespace.loaded.includes(descendantModule));

  const code = `
    const code = 'require(' + JSON.stringify(register) + ').register(); require(' +
      JSON.stringify(target) + ');';
  `;
  for (const [name, launch] of [
    ['child', "require('node:child_process').execFileSync(process.execPath, ['-e', code]);"],
    ['worker', "new (require('node:worker_threads').Worker)(code, { eval: true, execArgv: [] });"],
  ]) {
    const record = runPreloadFixture(name, code + launch);
    assert.equal(record.unit, math);
    assert.equal(record.descendantActivity, true, name);
    assert.ok(!record.loaded.includes(descendantModule), 'only the descendant loads the module');
  }
} finally {
  rmSync(scratch, { recursive: true, force: true });
}

console.log('CI runtime trace tests ok');
