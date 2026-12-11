import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import {
  copyFileSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  realpathSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { listEngineUnits } from './ciRuntimeTrace.mjs';
import { assertExactPartition, CI_PLAN } from './ciShardPlan.mjs';
import { scanRuntimeReads } from './ciRuntimeReads.mjs';
import { buildTestClosureIndex, selectTestUnits } from './ciTestClosure.mjs';
import { assertWorkflowGuards, jobBlocks } from './ciWorkflow.mjs';

const root = fileURLToPath(new URL('../..', import.meta.url));
const script = fileURLToPath(new URL('./ciRuntimeTrace.mjs', import.meta.url));
const preload = fileURLToPath(new URL('./ciRuntimeTracePreload.cjs', import.meta.url));
const math = 'packages/engine-core/tests/program/math.test.ts';
const descendantModule = 'packages/engine-core/src/textures/colorSpace.ts';
const scratch = realpathSync(mkdtempSync(path.join(tmpdir(), 'ashfox-runtime-trace-test-')));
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
  assertWorkflowGuards(workflow);
  const jobs = new Map(jobBlocks(workflow).map(({ id, text }) => [id, text]));
  assert.doesNotMatch(jobs.get('static'), /ciRuntimeTrace|runtime-trace/);
  const tests = jobs.get('tests');
  assert.match(tests, /ref: \$\{\{ github\.event\.pull_request\.head\.sha \}\}/);
  assert.match(tests, /needs\.prepare\.outputs\.runtime_trace == 'true'/);
  assert.match(tests, /timeout-minutes: 15/);
  assert.match(tests, /working-directory: trace-head/);
  assert.match(
    tests,
    /ciRuntimeTrace\.mjs --shard "\$\{\{ matrix\.shard \}\}\/\$\{\{ needs\.prepare\.outputs\.test_count \}\}"/,
  );
  assert.match(tests, /steps\.runtime-trace\.outcome == 'failure'/);
  assert.match(tests, /name: ci-runtime-trace-part-.*matrix\.shard/);
  assert.match(tests, /overwrite: true\n +if-no-files-found: error/);
  const quality = jobs.get('quality');
  assert.match(quality, /needs\.tests\.result == 'success'/);
  assert.match(quality, /name: ci-runtime-trace-full-.*github\.run_attempt/);
  assert.match(quality, /pattern: ci-runtime-trace-part-.*-\*/);
  assert.match(quality, /separate-directories: true/);
};

const fixtureWriter = (dir) => (rel, source) => {
  const file = path.join(dir, rel);
  mkdirSync(path.dirname(file), { recursive: true });
  writeFileSync(file, source);
};

const runPreloadFixture = (name, source) => {
  const dir = path.join(scratch, name);
  const write = fixtureWriter(dir);
  const runner = path.join(dir, 'packages/engine-core/run.js');
  const target = path.join(dir, descendantModule);
  const localPreload = path.join(dir, 'scripts/quality/ciRuntimeTracePreload.cjs');
  const records = path.join(dir, 'records');
  mkdirSync(path.dirname(localPreload), { recursive: true });
  mkdirSync(records);
  copyFileSync(preload, localPreload);
  symlinkSync(path.join(root, 'node_modules'), path.join(dir, 'node_modules'), 'junction');
  write(math, "require('../../src/math/vec3.ts').cleanVec3;");
  write(
    'packages/engine-core/src/math/vec3.ts',
    "Object.defineProperty(exports, 'cleanVec3', { configurable: true, enumerable: true, get: () => true });",
  );
  write(descendantModule, 'exports.color = true;');
  const fixture = `
    const { createRequire } = require('node:module');
    const [runner, testFile, target] = process.argv.slice(1);
    createRequire(runner)(testFile);
    ${source}
  `;
  execFileSync(
    process.execPath,
    ['--require', localPreload, '-e', fixture, runner, path.join(dir, math), target],
    { env: { ...process.env, ASHFOX_RUNTIME_TRACE_DIR: records } },
  );
  const files = readdirSync(records);
  assert.equal(files.length, 1);
  return JSON.parse(readFileSync(path.join(records, files[0]), 'utf8'));
};

const testDescendantFallback = () => {
  const fixtureRoot = path.join(scratch, 'closure');
  const write = fixtureWriter(fixtureRoot);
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

const testShardValidation = () => {
  const total = CI_PLAN.testJobs;
  const shards = Array.from({ length: total }, (_, index) =>
    listEngineUnits(`${index + 1}/${total}`),
  );
  assertExactPartition('runtime trace', listEngineUnits(), shards);
  const index = shards.findIndex((units) => units.includes(math));
  const shard = `${index + 1}/${total}`;
  const expected = shards[index];
  const emptyRecord = { loaded: [], reads: [] };
  const mathRecord = runPreloadFixture('named', '');
  assert.ok(
    mathRecord.reads.some(
      ([file, name]) => file === 'packages/engine-core/src/math/vec3.ts' && name === 'cleanVec3',
    ),
  );
  assert.equal(mathRecord.unattributable, false);
  assert.equal(mathRecord.descendantActivity, false);

  const units = Object.fromEntries(expected.map((unit) => [unit, emptyRecord]));
  units[math] = mathRecord;
  const trace = { shard, runnerExitCode: 0, units };
  const tracePath = path.join(scratch, 'runtime-trace.json');
  writeFileSync(tracePath, JSON.stringify(trace));
  assert.match(
    run('--validate-only', tracePath),
    new RegExp(`filesChecked=[1-9]\\d* units=${expected.length}/${expected.length} .*ok=true`),
  );

  const missing = expected.find((unit) => unit !== math);
  delete units[missing];
  units[shards[(index + 1) % total][0]] = emptyRecord;
  units[math].descendantActivity = true;
  writeFileSync(tracePath, JSON.stringify(trace));
  assert.throws(
    () => run('--validate-only', tracePath),
    ({ status, stdout }) =>
      status === 1 && /untraceable=1 unexpected=1 .*descendantFallbackViolations=1/.test(stdout),
  );
};

try {
  testCallbackCatalogs();
  testWorkflow();
  testDescendantFallback();
  testShardValidation();
  const namespace = runPreloadFixture('namespace', 'Object.keys(require(target));');
  assert.equal(namespace.unattributable, true, 'namespace enumeration triggers fallback');
  assert.ok(namespace.loaded.includes(descendantModule));

  const code = `
    const code = 'require(' + JSON.stringify(target) + ');';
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
