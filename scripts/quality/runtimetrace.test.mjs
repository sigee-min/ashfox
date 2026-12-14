import { discoveredIds } from './ciInventory.mjs';
import { classifyStaticTasks } from './classifyCiChanges.mjs';
import { CHECK_RECORDS, matrixFor, planDigest } from './ciContract.mjs';
import { isStandard } from './ciTiers.mjs';
import { executionBudgets } from './ciTimings.mjs';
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
import { transformSync } from 'esbuild';
import {
  listEngineUnits,
  prepareTraceEnvironment,
  validateRuntimeTrace,
} from './ciRuntimeTrace.mjs';
import { assertExactPartition, planAffectedJobs } from './ciAssignments.mjs';
import { CI_PLAN } from './ciTestBudget.mjs';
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
      ASHFOX_TEST_SHARD: '2/3',
    },
  });

const testCallbackCatalogs = () => {
  const scan = (body) =>
    scanRuntimeReads(path.join(root, math), `import fs from 'node:fs'; ${body}`, root);
  for (const [catalog, callback, read] of [
    [
      "[{ file: 'packages/library/std/a.ashfox' }]",
      "catalog.forEach((_entry, i, entries) => { entries[i].file = 'docs/showcase/a.ashfox'; });",
      'fs.readFileSync(entry.file);',
    ],
    [
      "[{ file: 'packages/library/std/a.ashfox' }]",
      "catalog.map((entry) => { const alias = entry; alias.file = 'docs/showcase/a.ashfox'; });",
      'fs.readFileSync(entry.file);',
    ],
    [
      "['packages/library/std/a.ashfox']",
      "catalog.reduce((_result, _entry, i, entries) => { entries[i] = 'docs/showcase/a.ashfox'; }, null);",
      'fs.readFileSync(entry);',
    ],
    [
      "['packages/library/std/a.ashfox']",
      "catalog.forEach(function () { arguments[2][0] = 'docs/showcase/a.ashfox'; });",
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
      "const catalog = ['packages/library/std/a.ashfox']; catalog.forEach((entry) => fs.readFileSync(entry));",
    ),
    { roots: new Set(['packages/library/std/a.ashfox']), spawnsCli: false, always: false },
  );
};

const testWorkflow = () => {
  const workflow = readFileSync(path.join(root, '.github/workflows/ci.yml'), 'utf8');
  assertWorkflowGuards(workflow);
  const jobs = new Map(jobBlocks(workflow).map(({ id, text }) => [id, text]));
  assert.equal(jobs.has('static'), false);
  const tests = jobs.get('tests1');
  assert.equal(tests.match(/uses: actions\/checkout@/g)?.length, 1);
  assert.doesNotMatch(tests, /trace-head|npm ci|ciRuntimeTrace\.mjs --shard/);
  assert.match(jobs.get('prepare'), /runtime_trace: .*steps\.plan\.outputs\.runtime_trace/);
  assert.match(
    tests,
    /ASHFOX_TRACE_PR_HEAD: .*runtime_trace == 'true'.*github\.event\.pull_request\.head\.sha/,
  );
  assert.match(tests, /steps\.units\.outcome == 'failure'/);
  assert.match(tests, /name: ci-runtime-trace-part-.*github\.sha.*env\.SHARD/);
  assert.match(tests, /overwrite: true\n +if-no-files-found: error/);
  const quality = jobs.get('quality');
  for (const n of [1, 2, 3])
    assert.ok(quality.includes('needs.tests' + n + ".result == 'success'"));
  assert.match(quality, /name: ci-runtime-trace-full-.*github\.sha.*github\.run_attempt/);
  assert.match(quality, /pattern: ci-runtime-trace-part-.*github\.sha.*-\*/);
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
  write(
    math,
    `
    const vector = require('../../src/math/vec3.ts');
    const add = Set.prototype.add;
    let count = 0;
    Set.prototype.add = function (value) {
      if (value === 'packages/engine-core/src/math/vec3.ts\\0cleanVec3') count++;
      return add.call(this, value);
    };
    if (vector.cleanVec3 === vector.cleanVec3 || count !== 1) throw Error('expected one trace for two live reads');
    Set.prototype.add = add;
  `,
  );
  write(
    'packages/engine-core/src/math/vec3.ts',
    "Object.defineProperty(exports, 'cleanVec3', { configurable: true, enumerable: true, get: () => ({}) });",
  );
  write(descendantModule, 'exports.color = true;');
  const reexport = "export * from './textures/colorSpace.ts';";
  const cjs = (source) => transformSync(source, { format: 'cjs' }).code;
  write('packages/engine-core/src/barrel.ts', cjs(reexport));
  write('packages/engine-core/src/mixed.ts', cjs(reexport + ' export const local = 1;'));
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
  const names = ['child', 'namedbarrel', 'worker', 'plain'];
  const units = names.map((name) => ({
    kind: 'engine',
    id: `packages/engine-core/tests/program/${name}.test.ts`,
  }));
  const launcher = 'packages/engine-core/tests/program/launch-child.ts';
  write(units[0].id, "import './launch-child';");
  write(
    launcher,
    `require('child_process').execFileSync(process.execPath, ['-e', "require('./${descendantModule}')"]); export const unused = true;`,
  );
  write(
    'packages/engine-core/tests/program/barrel.ts',
    "export { used } from './used'; export { unused } from './launch-child';",
  );
  write('packages/engine-core/tests/program/used.ts', 'export const used = true;');
  write(units[1].id, "import { used } from './barrel'; if (!used) throw Error('missing used');");
  write(
    units[2].id,
    "import { Worker } from 'node:worker_threads'; new Worker('/* dynamic entry */', { eval: true });",
  );
  write(units[3].id, 'export {};');
  const index = buildTestClosureIndex(fixtureRoot);
  const barrelClosure = index.resolveUnit(units[1], {});
  assert.ok(!barrelClosure.files.has(launcher));
  assert.ok(barrelClosure.eager.has(path.join(fixtureRoot, launcher)));
  const result = selectTestUnits(units, [descendantModule], {}, index);
  assert.deepEqual(result.selectedUnits, units.slice(0, 3));
  assert.equal(result.alwaysCounts.engine, 3);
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
  const emptyRecord = { loaded: [], reads: [], namespaceReads: [] };
  const mathRecord = runPreloadFixture('named', '');
  assert.ok(
    mathRecord.reads.some(
      ([file, name]) => file === 'packages/engine-core/src/math/vec3.ts' && name === 'cleanVec3',
    ),
  );
  assert.deepEqual(mathRecord.namespaceReads, []);
  assert.equal(mathRecord.descendantActivity, false);

  const units = Object.fromEntries(expected.map((unit) => [unit, emptyRecord]));
  units[math] = mathRecord;
  const trace = { schemaVersion: 2, shard, runnerExitCode: 0, units };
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

const testEffectAndReadValidation = () => {
  const fixtureRoot = path.join(scratch, 'effect-and-read');
  const write = fixtureWriter(fixtureRoot);
  const leaf = 'packages/engine-core/src/leaf.ts';
  const barrel = 'packages/engine-core/src/index.ts';
  const helper = 'packages/engine-core/tests/support/effect.ts';
  write('package.json', '{"workspaces":[]}');
  write('tsconfig.json', '{}');
  write(leaf, 'export const leaf = true;');
  write(descendantModule, 'export const color = true;');
  write(barrel, "export { leaf } from './leaf'; export { color } from './textures/colorSpace';");
  write(helper, "import { color } from '../../src/textures/colorSpace'; console.log(color);");
  write(math, "import { leaf } from '../../src'; if (!leaf) throw Error('missing leaf');");

  const record = {
    loaded: [math, barrel, leaf, descendantModule],
    reads: [[leaf, 'leaf']],
    namespaceReads: [],
  };
  const validate = (unit) =>
    validateRuntimeTrace(
      {
        schemaVersion: 2,
        shard: '1/1',
        runnerExitCode: 0,
        units: { [math]: unit },
      },
      '',
      [math],
      fixtureRoot,
    );
  assert.equal(validate(record).ok, true, 'ignore the test entry and unread eager modules');
  const missingRead = validate({
    ...record,
    reads: [...record.reads, [descendantModule, 'color'], [descendantModule, 'shade']],
  });
  assert.equal(missingRead.ok, false);
  assert.deepEqual(missingRead.exportReadViolations, [
    { file: descendantModule, unit: math, export: 'color' },
    { file: descendantModule, unit: math, export: 'shade' },
  ]);
  const missingNamespaceLeaf = validate({ ...record, namespaceReads: [barrel] });
  assert.equal(missingNamespaceLeaf.ok, false);
  assert.deepEqual(missingNamespaceLeaf.exportReadViolations, [
    { file: descendantModule, unit: math, export: '*' },
  ]);
  const missingEffect = validate({ ...record, loaded: [...record.loaded, helper] });
  assert.equal(missingEffect.ok, false);
  assert.deepEqual(missingEffect.effectfulLoadViolations, [
    { file: descendantModule, effectfulModule: helper, unit: math },
  ]);
  write(
    math,
    "import { leaf } from '../../src'; import * as ns from '../../src/leaf'; console.log(ns, leaf);",
  );
  assert.equal(validate({ ...record, namespaceReads: [leaf] }).ok, true);
};

const testTracePlanning = () => {
  const units = [
    { kind: 'engine', id: math, cost: 1, exclusive: false },
    { kind: 'cli', id: 'apps/cli/tests/integration/example.test.ts', cost: 1, exclusive: false },
  ];
  const { jobs } = planAffectedJobs(
    units,
    { engine: false, cli: false },
    new Set(),
    ['README.md'],
    {},
    undefined,
    CI_PLAN,
    true,
  );
  assert.deepEqual(
    jobs.flatMap((job) => job.engine),
    [math],
  );
  assert.deepEqual(
    jobs.flatMap((job) => job.cli),
    [],
  );
};

import tiers from '../config/ci-tiers.json' with { type: 'json' };
const tierKey = (id) =>
  id.startsWith('#')
    ? 'capture:' + id.slice(1)
    : (id.startsWith('apps/') ? 'cli:' : 'engine:') + id;
const traceFixture = (prHeadSha) => {
  const rest = listEngineUnits().filter((file) => isStandard(file) && file !== math);
  const jobs = [[math], rest.slice(0, 1), rest.slice(1)].map((engine) => ({
    engine,
    load: engine.length,
    cli: [],
    capture: [],
  }));
  const included = jobs.flatMap((job) => job.engine.map((id) => 'engine:' + id)).sort();
  const changedFiles = [math];
  const scope = { ...classifyStaticTasks(changedFiles), changedFiles };
  return {
    version: 2,
    projects: [],
    head: prHeadSha,
    base: '',
    expectedJobs: CHECK_RECORDS,
    jobs,
    scope,
    trace: true,
    matrix: matrixFor(jobs, scope.flags),
    budgets: executionBudgets('standard'),
    tier: 'standard',
    event: 'pull_request',
    cacheInputs: { 'node-nm': '^fixture$' },
    nightlyOnly: Object.keys(tiers.nightly).map(tierKey).sort(),
    selection: {
      excluded: discoveredIds()
        .filter(isStandard)
        .map(tierKey)
        .filter((key) => !key.startsWith('engine:'))
        .sort(),
      reasons: Object.fromEntries(included.map((id) => [id, 'trace'])),
      included,
    },
  };
};
const testPlannedTrace = () => {
  const plan = path.join(scratch, 'plan.json');

  const mergeSha = execFileSync('git', ['rev-parse', 'HEAD'], {
    cwd: root,
    encoding: 'utf8',
  }).trim();
  const prHeadSha = mergeSha;
  const execution = traceFixture(prHeadSha);
  writeFileSync(plan, JSON.stringify(execution));
  const output = execFileSync(process.execPath, ['scripts/quality/ciTestJob.mjs'], {
    cwd: root,
    encoding: 'utf8',
    env: {
      ...process.env,
      GITHUB_EVENT_NAME: execution.event,
      ASHFOX_CI_PLAN: plan,
      SHARD: '1',
      RUNNER_TEMP: scratch,
      GITHUB_SHA: mergeSha,
      ASHFOX_TRACE_PR_HEAD: prHeadSha,
      ASHFOX_CI_HEAD_SHA: prHeadSha,
      ASHFOX_CI_BASE_SHA: '',
      ASHFOX_CI_PLAN_DIGEST: planDigest(execution),
    },
  });
  assert.equal(output.match(/engine-core tests ok/g)?.length, 1);
  const dir = path.join(scratch, 'ashfox-runtime-trace');
  const traceFile = path.join(dir, 'runtime-trace.json');
  const trace = JSON.parse(readFileSync(traceFile, 'utf8'));
  const validation = JSON.parse(
    readFileSync(path.join(dir, 'runtime-trace-validation.json'), 'utf8'),
  );
  for (const record of [trace, validation]) {
    assert.equal(record.mergeSha, mergeSha);
    assert.equal(record.prHeadSha, prHeadSha);
    assert.equal(record.shard, '1/3');
  }
  assert.deepEqual(Object.keys(trace.units), [math]);
  assert.equal(validation.ok, true);
  assert.match(run('--validate-only', traceFile), /units=1\/1 .*ok=true/);
};

const testNativeTraceEnvironment = () => {
  const fixtureRoot = path.join(scratch, 'native-env');
  const write = fixtureWriter(fixtureRoot);
  const nativeUnit = 'packages/engine-core/tests/export/gamewire.test.ts';
  write(
    '.github/scripts/native-wire.sh',
    `
set -eu
test "$1" = 1
case "$(cat ci-plan/test-plan.json)" in
  *'"engine":["${nativeUnit}"]'*)
    printf '%s\\n' '/fixture/bin' '/fixture/dotnet' >> "$GITHUB_PATH"
    printf '%s\\n' 'DOTNET_ROOT=/fixture/dotnet' 'NATIVE_VALUE=a=b' >> "$GITHUB_ENV"
    ;;
  *'"engine":["${math}"]'*) ;;
  *) exit 1 ;;
esac
`,
  );
  const env = { GITHUB_ACTIONS: 'true', PATH: process.env.PATH };
  const prepare = (name, unit, runnerEnv = env) =>
    prepareTraceEnvironment(fixtureRoot, mkdtempSync(path.join(scratch, name)), [unit], runnerEnv);
  const local = { ...env, GITHUB_ACTIONS: '' };
  assert.equal(prepare('local', nativeUnit, local), local);
  assert.deepEqual(prepare('skip', math), env);
  assert.deepEqual(prepare('native', nativeUnit), {
    ...env,
    PATH: ['/fixture/dotnet', '/fixture/bin', env.PATH].join(path.delimiter),
    DOTNET_ROOT: '/fixture/dotnet',
    NATIVE_VALUE: 'a=b',
  });
};

try {
  testCallbackCatalogs();
  testWorkflow();
  testDescendantFallback();
  testShardValidation();
  testEffectAndReadValidation();
  testNativeTraceEnvironment();
  testTracePlanning();
  testPlannedTrace();
  const namespace = runPreloadFixture('namespace', 'Object.keys(require(target));');
  assert.deepEqual(namespace.namespaceReads, [descendantModule]);
  assert.ok(namespace.loaded.includes(descendantModule));
  const barrel = runPreloadFixture(
    'barrel',
    `
    const file = target.replace('textures/colorSpace', 'barrel');
    require(file);
    const mod = require.cache[file];
    require(file);
    Object.defineProperty(mod, 'children', { get() { throw Error('repeated subtree walk'); } });
    require(file);
  `,
  );
  assert.ok(barrel.loaded.includes(descendantModule));
  assert.ok(!barrel.loaded.includes('scripts/quality/ciRuntimeTracePreload.cjs'));
  assert.deepEqual(barrel.namespaceReads, [], 'CommonJS export wiring does not read the namespace');

  const mixed = runPreloadFixture(
    'mixed',
    "require(target.replace('textures/colorSpace', 'mixed'));",
  );
  assert.ok(mixed.loaded.includes(descendantModule));
  assert.deepEqual(mixed.namespaceReads, []);
  const explicit = runPreloadFixture(
    'explicit',
    "Object.getOwnPropertyNames(require(target.replace('textures/colorSpace', 'mixed')));",
  );
  assert.deepEqual(explicit.namespaceReads, ['packages/engine-core/src/mixed.ts']);

  const code = `const code = "require(" + JSON.stringify(target) + ");";`;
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
