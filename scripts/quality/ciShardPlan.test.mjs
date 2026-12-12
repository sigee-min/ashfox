import { expandWorkSteps } from './ciWorkflow.mjs';
import assert from 'node:assert/strict';
import ts from 'typescript';
import { createRequire } from 'node:module';
import './runtimetrace.test.mjs';
import './ciTestBudget.test.mjs';
import './ciTestClosure.test.mjs';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  CHECK_RECORDS,
  CI_PLAN,
  assertBalanced,
  assertCheckRecords,
  assertExactPartition,
  buildTestUnits,
  formatPlanOutput,
  packTestJobs,
  parseFlags,
  planAffectedJobs,
  qualitySkippableJobs,
  readCaptureGroups,
  readPoolSubjects,
  readVolatileUnits,
  spreadPercent,
  workflowCheckRecords,
} from './ciShardPlan.mjs';
import { jobPhases } from './ciTestJob.mjs';
import unitTimings from '../tests/unitTimings.js';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');

const require = createRequire(import.meta.url);
const { getSourceAst } = require('./astCache');
const { analyzeModule } = require('./moduleSyntax');
const { domainLoadSpecifiers } = require('./ciDomainLoads');
const {
  DOMAIN_BUILD_ENTRIES,
  FULL_PUBLIC_BUILD_ENTRY,
  FULL_PUBLIC_ENGINE_ENTRY,
} = require('@ashfox/asset-build/entries/table');
const domainLoader = path.join(ROOT, 'packages/asset-build/src/node/domainEntries.ts');
const domainLoaderSource = readFileSync(domainLoader, 'utf8');
const analyzeDomainLoader = (source) =>
  analyzeModule(
    domainLoader,
    source,
    (specifier) => specifier,
    domainLoadSpecifiers(ROOT, domainLoader),
  );
const domainLoaderGraph = analyzeDomainLoader(domainLoaderSource);
assert.equal(domainLoaderGraph.unknown, false);
const domainTargets = new Set(domainLoaderGraph.imports.map(({ target }) => target));
for (const target of [
  ...Object.values(DOMAIN_BUILD_ENTRIES),
  FULL_PUBLIC_BUILD_ENTRY,
  FULL_PUBLIC_ENGINE_ENTRY,
]) {
  assert.ok(domainTargets.has(target), `planned source-mode executor: ${target}`);
}
const unboundedDomainLoader = domainLoaderSource.replace(
  'require(workerModulePath)',
  'require(runtimePath)',
);
assert.equal(analyzeDomainLoader(unboundedDomainLoader).unknown, true);

const TESTS = { engine: true, cli: true };
const NONE = { engine: false, cli: false, products: false, site: false, sound: false };

// #641: three plain tests jobs on 4-vCPU runners inside exactly six check records per run.
assert.deepEqual(CI_PLAN, { testJobs: 3, runnerCpus: 4, maxSpreadPercent: 15 });
assert.deepEqual(CHECK_RECORDS, [
  'prepare',
  'products',
  'tests (1)',
  'tests (2)',
  'tests (3)',
  'quality',
]);

// Unit costs: pooled files share the runner's CPUs; a capture group owns the whole runner.
const groups = { knight: 'capture.test.ts', tree: 'treecapture.test.ts' };
const manifest = {
  suites: {
    'engine-core': { 'e/a.test.ts': 4000, 'e/b.test.ts': 8000 },
    cli: {
      'c/build.test.ts': 4000,
      'c/x.test.ts': 2000,
      'apps/cli/tests/integration/capture.test.ts#knight': 3000,
      'apps/cli/tests/integration/treecapture.test.ts#tree': 1000,
    },
  },
};
const lists = { engine: ['e/a.test.ts', 'e/b.test.ts'], cli: ['c/build.test.ts', 'c/x.test.ts'] };
const units = buildTestUnits(lists, manifest, groups, new Set(['build.test.ts']));
assert.deepEqual(
  units.map((unit) => [unit.kind, unit.id, unit.cost, unit.exclusive]),
  [
    ['engine', 'e/a.test.ts', 1000, false],
    ['engine', 'e/b.test.ts', 2000, false],
    ['cli', 'c/build.test.ts', 4000, true],
    ['cli', 'c/x.test.ts', 500, false],
    ['capture', 'knight', 3000, false],
    ['capture', 'tree', 1000, false],
  ],
);
// An unmeasured unit fails the plan instead of weighing a median.
assert.throws(
  () => buildTestUnits({ ...lists, engine: ['e/new.test.ts'] }, manifest, groups, new Set()),
  /no measured timing for \[engine-core:e\/new\.test\.ts\]/,
);

// LPT packs every unit into exactly one job; unaffected tracks contribute nothing.
const noVolatile = new Set();
const packed = packTestJobs(units, TESTS, noVolatile);
assert.equal(packed.length, CI_PLAN.testJobs);
assertExactPartition(
  'engine',
  lists.engine,
  packed.map((job) => job.engine),
);
assertExactPartition(
  'cli',
  lists.cli,
  packed.map((job) => job.cli),
);
assertExactPartition(
  'capture',
  Object.keys(groups),
  packed.map((job) => job.capture),
);
assert.deepEqual(
  packed.map((job) => job.load),
  [4000, 4000, 3500],
);
assert.ok(
  packTestJobs(units, { ...NONE, engine: true }, noVolatile).every((job) => !job.cli.length),
);
assert.ok(packTestJobs(units, NONE, noVolatile).every((job) => job.load === 0));
// Fixed delivery work must change placement, not just the reported totals.
const full = { ...TESTS, site: true, docs: true };
const delivery = unitTimings.readTimingManifest().suites.delivery;
const site = delivery['.github/actions/ci-delivery/action.yml#site'];
const docs = delivery['.github/actions/ci-delivery/action.yml#docs'];
const loads = (flags) => packTestJobs([], flags, noVolatile).map((job) => job.load);
const planned = planAffectedJobs([], NONE, noVolatile, null, {});
assert.deepEqual(
  planned.jobs.map((job) => job.load),
  [site, docs, 0],
);
assert.deepEqual(loads({ site: true }), [site, 0, 0]);
assert.deepEqual(loads({ docs: true }), [0, docs, 0]);
const first = packTestJobs([units[0]], full, new Set(['engine:e/a.test.ts']));
assert.deepEqual(first[2].engine, [units[0].id]);
for (const track of ['site', 'docs']) {
  const incomplete = { ...delivery };
  delete incomplete[`.github/actions/ci-delivery/action.yml#${track}`];
  assert.throws(
    () => packTestJobs([], full, noVolatile, { ...CI_PLAN, delivery: incomplete }),
    new RegExp('Missing delivery timing for ' + track),
  );
}
const subjects = [...readPoolSubjects()];
const mixed = jobPhases(
  { engine: [], cli: ['other.test.ts', ...subjects], capture: [] },
  1,
  '/t',
  '/l',
  '/f',
);
assert.ok(subjects.length > CI_PLAN.testJobs);
assert.deepEqual(
  mixed.map((p) => p.files),
  [['other.test.ts'], ...subjects.map((f) => [f])],
);
assert.equal(new Set(mixed.map((p) => p.env.ASHFOX_TEST_TIMINGS_OUT)).size, mixed.length);
assert.throws(
  () => packTestJobs(units, TESTS, noVolatile, { ...CI_PLAN, testJobs: 0 }),
  /at least one test shard/,
);
// The variance list comes from configuration rather than planner constants.
const scratch = mkdtempSync(path.join(tmpdir(), 'ashfox-volatile-'));
try {
  const file = path.join(scratch, 'scripts/config/ci-test-volatile.json');
  mkdirSync(path.dirname(file));
  const fixtureKeys = ['cli:c/x.test.ts', 'capture:tree'];
  writeFileSync(file, JSON.stringify(fixtureKeys));
  const fromFile = readVolatileUnits(scratch);
  assert.deepEqual([...fromFile], fixtureKeys);
  const seeded = packTestJobs(units, TESTS, fromFile);
  assert.deepEqual(seeded[0].capture, ['tree']);
  assert.deepEqual(seeded[1].cli, ['c/x.test.ts']);
  writeFileSync(file, JSON.stringify(['cli:c/x.test.ts', 'cli:c/x.test.ts']));
  assert.throws(() => readVolatileUnits(scratch), /unique kind:id unit keys/);
} finally {
  rmSync(scratch, { recursive: true, force: true });
}
assert.throws(() => packTestJobs(units, TESTS, new Set(['cli:missing'])), /unknown units/);

// Every consecutive three flagged units are placed in distinct jobs, even when a
// pool subject is flagged. No job gets over ceil(flagged / jobs).
const volatile = readVolatileUnits();
assert.deepEqual(
  [...volatile],
  JSON.parse(readFileSync(path.join(ROOT, 'scripts/config/ci-test-volatile.json'), 'utf8')),
);
const allPoolSubjects = readPoolSubjects();
const flaggedLists = {
  engine: [...volatile].filter((key) => key.startsWith('engine:')).map((key) => key.slice(7)),
  cli: [...volatile].filter((key) => key.startsWith('cli:')).map((key) => key.slice(4)),
};
const flaggedGroups = Object.fromEntries(
  Object.entries(readCaptureGroups()).filter(([group]) => volatile.has(`capture:${group}`)),
);
const flaggedAndExclusiveUnits = buildTestUnits(
  {
    ...flaggedLists,
    cli: [
      ...new Set([
        ...flaggedLists.cli,
        ...[...allPoolSubjects].map((subject) => `apps/cli/tests/integration/${subject}`),
      ]),
    ],
  },
  unitTimings.readTimingManifest(),
  flaggedGroups,
  allPoolSubjects,
);
const isFlagged = (unit) => volatile.has(`${unit.kind}:${unit.id}`);
const flaggedUnits = flaggedAndExclusiveUnits.filter(isFlagged);
const assertVolatilePlan = (entries) => {
  const ranked = entries
    .filter(isFlagged)
    .sort((a, b) => b.cost - a.cost || (`${a.kind}:${a.id}` < `${b.kind}:${b.id}` ? -1 : 1));
  assert.ok(ranked.length >= CI_PLAN.testJobs);
  assert.equal(ranked.length, volatile.size);
  const jobs = packTestJobs(entries, TESTS, volatile);
  const placements = ranked.map((unit) =>
    jobs.findIndex((job) => job[unit.kind].includes(unit.id)),
  );
  assert.deepEqual(
    placements.slice(0, CI_PLAN.testJobs),
    Array.from({ length: CI_PLAN.testJobs }, (_, index) => index),
  );
  for (let start = CI_PLAN.testJobs; start < placements.length; start += CI_PLAN.testJobs) {
    const round = placements.slice(start, start + CI_PLAN.testJobs);
    assert.equal(new Set(round).size, round.length);
  }
  for (const kind of ['engine', 'cli', 'capture']) {
    assertExactPartition(
      kind,
      entries.filter((unit) => unit.kind === kind).map((unit) => unit.id),
      jobs.map((job) => job[kind]),
    );
  }
  for (const job of jobs) {
    const keys = ['engine', 'cli', 'capture'].flatMap((kind) =>
      job[kind].map((id) => `${kind}:${id}`),
    );
    assert.ok(
      keys.filter((key) => volatile.has(key)).length <= Math.ceil(volatile.size / CI_PLAN.testJobs),
    );
  }
};
assertVolatilePlan(flaggedAndExclusiveUnits);

// A telemetry overlay can change ranks: put build.test.ts in the same round-robin
// slot as another exclusive unit in an earlier round, using the entire flagged set.
const build = flaggedUnits.find((unit) => unit.id === 'apps/cli/tests/integration/build.test.ts');
assert.ok(build?.exclusive);
const prior = flaggedUnits.find((unit) => unit.exclusive && unit !== build);
assert.ok(prior);
const firstRound = [
  prior,
  ...flaggedUnits.filter((unit) => !unit.exclusive).slice(0, CI_PLAN.testJobs - 1),
];
const collisionOrder = [
  ...firstRound,
  build,
  ...flaggedUnits.filter((unit) => !firstRound.includes(unit) && unit !== build),
];
assertVolatilePlan([
  ...collisionOrder.map((unit, rank) => ({ ...unit, cost: collisionOrder.length - rank })),
  ...flaggedAndExclusiveUnits.filter((unit) => !isFlagged(unit)),
]);

assert.equal(spreadPercent([100, 85]), 15);
assert.equal(assertBalanced([{ load: 100 }, { load: 85 }]), 15);
assert.throws(() => assertBalanced([{ load: 100 }, { load: 84 }]), /exceeds 15%/);

// Skippable quality jobs follow the classifier; outputs publish whether each job runs.
assert.deepEqual(qualitySkippableJobs({ products: true }), []);
assert.deepEqual(qualitySkippableJobs(NONE), ['products']);
const output = formatPlanOutput(NONE, packTestJobs(units, NONE, noVolatile));
assert.match(output, /^test_1_run=false$/m);
assert.match(output, /^quality_skippable=\["products"\]$/m);
assert.match(formatPlanOutput(TESTS, packed), /^test_3_run=true$/m);

// Partition self-check fails closed on duplicate, unassigned or unknown files.
assert.equal(assertExactPartition('t', ['a', 'b', 'c'], [['a'], ['c', 'b']]), 3);
assert.throws(() => assertExactPartition('t', ['a', 'b'], [['a'], ['a', 'b']]), /runs in shards 1/);
assert.throws(() => assertExactPartition('t', ['a', 'b'], [['a'], []]), /unassigned=\[b\]/);
assert.throws(() => assertExactPartition('t', ['a'], [['a'], ['z']]), /extra=\[z\]/);

assert.deepEqual(parseFlags('engine=true,cli=false,products=true,site=false,sound=false'), {
  ...NONE,
  engine: true,
  products: true,
});
assert.throws(() => parseFlags('engine=true'), /Missing CI flags/);
assert.throws(
  () => parseFlags('engine=yes,cli=true,products=true,site=true,sound=true'),
  /Invalid/,
);

// A tests job runs one pool at a time: engine, then CLI core, then each capture group.
const phases = jobPhases(
  { engine: ['e/a.test.ts'], cli: ['c/x.test.ts'], capture: ['knight', 'tree'] },
  2,
  '/t',
  '/l',
  '/f',
);
assert.deepEqual(
  phases.map((phase) => [phase.slot, phase.args.slice(1).join(' ')]),
  [
    ['tests-2-engine', ''],
    ['tests-2-cli', 'core'],
    ['tests-2-capture-knight', 'capture'],
    ['tests-2-capture-tree', 'capture'],
  ],
);
assert.equal(phases[0].env.ASHFOX_TEST_FILES, '/l/tests-2-engine.json');
assert.equal(phases[3].env.ASHFOX_CAPTURE_GROUP, 'tree');
assert.equal(phases[3].env.ASHFOX_TEST_TIMINGS_OUT, '/t/tests-2-capture-tree.json');
assert.ok(phases.every((phase) => phase.env.ASHFOX_FIXTURE_CACHE_DIR === '/f'));
assert.deepEqual(jobPhases({ engine: [], cli: [], capture: [] }, 1, '/t', '/l', '/f'), []);

// The check-record guard expands matrices and counts event-gated jobs as skipped records.
const sample = [
  'jobs:',
  '  prepare:',
  '    runs-on: x',
  '  only-pr:',
  "    if: github.event_name == 'pull_request'",
  '    runs-on: x',
  '  tests:',
  '    strategy:',
  '      matrix:',
  '        shard: [1, 2]',
  '    runs-on: x',
  '',
].join('\n');
const sampleRecords = ['prepare', 'only-pr', 'tests (1)', 'tests (2)'];
assert.deepEqual(workflowCheckRecords(sample), sampleRecords);
assert.deepEqual(assertCheckRecords(sample, sampleRecords), sampleRecords);
assert.throws(
  () => assertCheckRecords(sample.replace('[1, 2]', '[1, 2, 3]'), sampleRecords),
  /must be exactly \[prepare, only-pr, tests \(1\), tests \(2\)\] \(4 records\)/,
);
assert.throws(
  () => assertCheckRecords(`${sample}  extra:\n    runs-on: x\n`, sampleRecords),
  /check records \[prepare, only-pr, tests \(1\), tests \(2\), extra\]/,
);
assert.throws(
  () => assertCheckRecords(`${sample}  q:\n    uses: ./.github/workflows/ci-tests.yml\n`),
  /reusable-workflow test jobs are retired/,
);

// The real workflow lists exactly the six records on every event, no reusable test quarters.
const workflow = expandWorkSteps(readFileSync(path.join(ROOT, '.github/workflows/ci.yml'), 'utf8'));
assert.deepEqual(assertCheckRecords(workflow), CHECK_RECORDS);
assert.equal(existsSync(path.join(ROOT, '.github/workflows/ci-tests.yml')), false);
const qualityNeeds = /^ {2}quality:\n(?: {4}.*\n)*? {4}needs:\n((?: {6}- .*\n)+)/m.exec(workflow);
assert.ok(qualityNeeds, 'ci.yml quality gate must list needs');
const needed = qualityNeeds[1].split('\n').map((line) => line.replace(/^ *- /, '').trim());
assert.deepEqual(needed.filter(Boolean), ['prepare', 'products', 'tests']);
for (const k of [1, 2, 3]) {
  assert.match(
    workflow,
    new RegExp(`^ {6}test_${k}_run: \\$\\{\\{ steps\\.plan\\.outputs\\.test_${k}_run \\}\\}$`, 'm'),
  );
}
assert.match(workflow, /ciTestJob\.mjs --plan ci-plan\/test-plan\.json/);
// The budget reads the whole timings directory so no record hides behind another (#522).
assert.match(workflow, /ciTimings\.mjs budget "\$RUNNER_TEMP\/ashfox-timings"/);
assert.doesNotMatch(workflow, /for record in .*ashfox-timings/);
assert.match(
  workflow,
  /name: timings-tests-\$\{\{ matrix\.shard \}\}-a\$\{\{ github\.run_attempt \}\}/,
);
assert.match(workflow, /runParallelChecks\.js static/);
// Tracked scripts/config/ci-test-timings.json is never a cache restore or save target.
assert.doesNotMatch(workflow, /path:\s*scripts\/config\/ci-test-timings\.json/);
assert.match(workflow, /path:\s*\$\{\{\s*runner\.temp\s*\}\}\/ashfox-ci-timings\/telemetry\.json/);
// Telemetry refresh and cache pruning are quality steps gated to a main push, after the gate.
const qualityBlock = workflow.slice(workflow.indexOf('  quality:'));
const gateAt = qualityBlock.indexOf('Aggregate quality jobs and every test shard');
for (const step of [
  'Merge unit timings into telemetry',
  'Save timing telemetry',
  'Prune superseded',
]) {
  const at = qualityBlock.indexOf(step);
  assert.ok(at > gateAt, `${step} runs after the aggregate gate`);
  assert.match(qualityBlock.slice(at, at + 160), /if: env\.CI_ON_MAIN_PUSH == 'true'/, step);
}
// Every work job reports its /proc/stat utilization.
for (const job of ['prepare', 'products', '"tests (${{ matrix.shard }})"']) {
  assert.ok(workflow.includes(`ciCpuMeter.mjs report ${job}`), `${job} reports CPU utilization`);
}

// Real inputs: every capture group maps to a capture file and the pool subjects exist.
const realGroups = readCaptureGroups();
assert.ok(Object.keys(realGroups).length >= 2);
for (const subject of readPoolSubjects()) {
  assert.ok(existsSync(path.join(ROOT, 'apps/cli/tests/integration', subject)), subject);
}

// Runners weigh by the timing manifest only (hard cut: no hand weight tables).
for (const runner of ['packages/engine-core/run.js', 'apps/cli/run.js']) {
  const source = readFileSync(path.join(ROOT, runner), 'utf8');
  assert.doesNotMatch(source, /TEST_WEIGHTS|cliTestWeight|testWeight\b/, `${runner} hand weights`);
  assert.match(source, /timingWeight\(/, `${runner} must weigh by the timing manifest`);
  assert.doesNotMatch(source, /Math\.min\(4,/, `${runner} pool must use every available CPU`);
  assert.match(source, /ASHFOX_TEST_FILES/, `${runner} must select a planned job's files`);
}
// CLI test workers default to ASHFOX_JOBS=1; each parallel-pool subject uses every CPU.
const cliRunner = readFileSync(path.join(ROOT, 'apps/cli/run.js'), 'utf8');
assert.match(cliRunner, /ASHFOX_JOBS: '1'/);
const integrationDir = path.join(ROOT, 'apps/cli/tests/integration');
const supportDir = path.join(integrationDir, 'support');

function initializer(file, name, exported) {
  for (const stmt of file.statements) {
    if (!ts.isVariableStatement(stmt)) continue;
    if (exported && !stmt.modifiers?.some((m) => m.kind === ts.SyntaxKind.ExportKeyword)) continue;
    const decl = stmt.declarationList.declarations.find((d) => d.name.text === name);
    if (decl) return decl.initializer;
  }
}

// Follow named support imports only when the subject calls the helper or uses
// its exported job count. An unused import cannot establish pool ownership.
function supportBinding(file, name) {
  for (const stmt of file.statements) {
    if (!ts.isImportDeclaration(stmt) || stmt.importClause?.isTypeOnly) continue;
    const bindings = stmt.importClause?.namedBindings;
    if (!bindings || !ts.isNamedImports(bindings)) continue;
    const binding = bindings.elements.find((item) => !item.isTypeOnly && item.name.text === name);
    const specifier = stmt.moduleSpecifier.text;
    if (!binding || !specifier.startsWith('./')) continue;
    const target = path.resolve(path.dirname(file.fileName), specifier + '.ts');
    if (!target.startsWith(supportDir + path.sep)) continue;
    const source = getSourceAst(target, readFileSync(target, 'utf8'));
    return initializer(source, (binding.propertyName ?? binding.name).text, true);
  }
}

function usesAllCpus(file, name) {
  const value = initializer(file, name, false) ?? supportBinding(file, name);
  return value?.getText() === 'String(os.availableParallelism())';
}

function setsParallelJobs(root, followCalls = true) {
  const file = root.getSourceFile();
  function check(node) {
    if (
      ts.isBinaryExpression(node) &&
      node.operatorToken.kind === ts.SyntaxKind.EqualsToken &&
      node.left.getText() === 'process.env.ASHFOX_JOBS' &&
      ts.isIdentifier(node.right) &&
      usesAllCpus(file, node.right.text)
    )
      return true;
    if (followCalls && ts.isCallExpression(node) && ts.isIdentifier(node.expression)) {
      const helper = supportBinding(file, node.expression.text);
      if (helper && ts.isArrowFunction(helper) && setsParallelJobs(helper.body, false)) return true;
    }
    return ts.forEachChild(node, check);
  }
  return Boolean(check(root));
}

for (const subject of readPoolSubjects()) {
  const file = path.join(integrationDir, subject);
  const test = getSourceAst(file, readFileSync(file, 'utf8'));
  assert.ok(setsParallelJobs(test), `${subject} must set ASHFOX_JOBS to all available CPUs`);
}
const unusedHelper = getSourceAst(
  path.join(integrationDir, 'unused.ts'),
  `import { assertBundleParity } from './support/bundleparity';
   const jobs = String(os.availableParallelism());
   const serial = '1';
   process.env.ASHFOX_JOBS = serial;`,
);
assert.equal(setsParallelJobs(unusedHelper), false, 'only the assigned CPU count qualifies');
console.log('ciShardPlan tests ok');
