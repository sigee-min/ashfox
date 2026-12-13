import assert from 'node:assert/strict';
import { fileURLToPath } from 'node:url';
import { scanRuntimeReads } from './ciRuntimeReads.mjs';
import { readFileSync } from 'node:fs';
import { assertTestTimeout, standardDeadline } from './ciTestBudget.mjs';
import { buildTestUnits, planTestRun, packTestJobs } from './ciAssignments.mjs';
import { matrixFor, CHECK_RECORDS } from './ciContract.mjs';
import { readCaptureGroups, readPoolSubjects, readVolatileUnits } from './ciInventory.mjs';
import { executionBudgets, mergeTimings, overlayTimings } from './ciTimings.mjs';
import { EventEmitter } from 'node:events';
import { mock } from 'node:test';
import deadline from '../tests/deadline.js';
import { jobPhases, phaseLimits, runPhase } from './ciTestJob.mjs';
import packing from '../tests/packing.js';
import unitTimings from '../tests/unitTimings.js';

const root = fileURLToPath(new URL('../../', import.meta.url));
const read = scanRuntimeReads(
  fileURLToPath(import.meta.url),
  `import fs from 'node:fs';
   import path from 'node:path';
   fs.readFileSync(path.join('packages', virtualLibraryLogicalPath(specifier)));`,
  root,
);
assert.deepEqual(read.roots, new Set(['packages/library/std']));

const probe = await runPhase({
  slot: 'library-checkout',
  args: [
    '--input-type=module',
    '-e',
    `
    import assert from 'node:assert/strict';
    import { lstatSync } from 'node:fs';
    assert.equal(lstatSync('library', { throwIfNoEntry: false }), undefined);
    assert.ok(lstatSync('packages/library/std').isDirectory());
  `,
  ],
  env: {},
  limit: 10000,
});
assert.ok(probe.ok, probe.detail);

const workflow = readFileSync(new URL('../../.github/workflows/ci.yml', import.meta.url), 'utf8');
assertTestTimeout(workflow);
assert.throws(
  () => assertTestTimeout(workflow.replaceAll('timeout-minutes: 20', 'timeout-minutes: 40')),
  /tests timeout/,
);

// Three jobs can each fit exactly 18 minutes with startup and contention. One extra millisecond
// must fail during placement, even if all three loads remain balanced.
const flags = { engine: true, cli: true };
const limit = 340_000;
const pack = (cost) =>
  packTestJobs(
    ['a', 'b', 'c'].map((id) => ({ kind: 'capture', id, cost })),
    flags,
    new Set(),
  );
assert.deepEqual(
  pack(limit).map((job) => job.load),
  [limit, limit, limit],
);
assert.throws(() => pack(limit + 1), /tests \(1\).*3x contention/);
// The lighter shard already carries a larger cold deadline. Adding the
// observed case to it would exceed the wall bound despite a lower raw load.
const constrained = packTestJobs(
  [
    { kind: 'capture', id: 'warm', cost: 500000, observed: true, limit: 600000 },
    { kind: 'capture', id: 'cold', cost: 300000, limit: standardDeadline(300000) },
    { kind: 'capture', id: 'last', cost: 100000, observed: true, limit: 130000 },
  ],
  flags,
  new Set(),
  { testJobs: 2, runnerCpus: 4 },
);
assert.deepEqual(
  constrained.map((job) => job.capture),
  [['last', 'warm'], ['cold']],
);

// A single pooled file still occupies the whole phase for its full duration.
assert.throws(
  () => packTestJobs([{ kind: 'engine', id: 'slow', cost: limit / 4 + 1 }], flags, new Set()),
  /3x contention/,
);

// Two heavy slots share a 100 s cold file and twelve later 80 s files.
// Replaying the cold file leaves 400 s for serial work. Adding thirty
// medium files consumes another 160 s under the shared capacity limit.
const pooled = (serial, backfill = []) =>
  packTestJobs(
    [
      { kind: 'engine', id: 'first', rank: 100000, cost: 25000 },
      ...Array.from({ length: 12 }, (_, i) => ({
        kind: 'engine',
        id: String(i),
        rank: 80000,
        cost: 20000,
        observed: true,
      })),
      ...backfill,
      { kind: 'capture', id: 'serial', cost: serial, observed: true },
    ],
    flags,
    new Set(),
    { testJobs: 1, runnerCpus: 4 },
  );
const backfill = Array.from({ length: 30 }, (_, i) => ({
  kind: 'engine',
  id: 'light-' + i,
  rank: 30000,
  cost: 7500,
  observed: true,
}));
assert.doesNotThrow(() => pooled(400000));
assert.doesNotThrow(() => pooled(240000, backfill));
assert.throws(() => pooled(240001, backfill), /needs 1080001 ms/);
assert.throws(() => pooled(400001), /needs 1080001 ms/);

const manifest = unitTimings.readTimingManifest();
const units = buildTestUnits(
  {
    engine: Object.keys(manifest.suites['engine-core']),
    cli: Object.keys(manifest.suites.cli).filter((file) => !file.includes('#')),
  },
  manifest,
  readCaptureGroups(),
  readPoolSubjects(),
);
const jobs = packTestJobs(units, { ...flags, site: true, docs: true }, readVolatileUnits(), {
  nightly: true,
  testJobs: 3,
  runnerCpus: 4,
});
assert.equal(jobs.length, 3);
for (const job of jobs) assert.ok(job.load <= 1400000);
const phases = jobs.flatMap((job, i) => jobPhases(job, i + 1, '/t', '/l', '/f'));
const isolated = phases.filter((phase) => phase.scratch);
assert.equal(new Set(isolated.map((phase) => phase.env.TMPDIR)).size, readPoolSubjects().size);
const parity = 'apps/cli/tests/integration/worldparallel2.test.ts';
const owners = phases.filter((phase) => phase.files?.includes(parity));
assert.equal(owners.length, 1);
assert.deepEqual(owners[0].files, [parity]);
assert.ok(owners[0].scratch);
for (const { scratch, env } of isolated) {
  assert.equal(env.TMPDIR, scratch);
  assert.equal(env.TEMP, scratch);
  assert.equal(env.TMP, scratch);
  assert.equal(env.ASHFOX_FIXTURE_CACHE_DIR, scratch + '/fixtures');
}

// Replay the skew of run 48988540870 at one tenth scale with deterministic pooled files.
const engine = Array.from({ length: 740 }, (_, i) => `slow-${i}.test.ts`);
const delivery = {
  '.github/actions/ci-delivery/action.yml#site': 9000,
  '.github/actions/ci-delivery/action.yml#docs': 9000,
};
const seed = {
  version: 1,
  suites: { 'engine-core': Object.fromEntries(engine.map((id) => [id, 1000])), delivery },
};
const sample = Object.fromEntries(engine.map((id, i) => [id, 4 * (i === 0 ? 877 : 757)]));
const slow = overlayTimings(seed, mergeTimings(seed, [{ suite: 'engine-core', units: sample }]));
const inputs = {
  lists: { engine, cli: [] },
  captureGroups: {},
  subjects: new Set(),
  volatileUnits: new Set(),
  flags: { engine: false, cli: false, site: false },
};
// Pooled files and standalone captures share the tracked profile and must
// still fit a full standard plan with the enlarged cold reserve.
const budgets = executionBudgets('standard');
assert.equal(budgets.products, 153_825);
assert.equal(budgets.block, 120_000);
for (const [suite, key, elapsed] of [
  ['engine-core', 'packages/engine-core/tests/program/worldcivil.test.ts', 120801],
  ['engine-core', 'packages/engine-core/tests/program/worldurban.test.ts', 135899],
  ['engine-core', 'packages/engine-core/tests/program/worldvillage.test.ts', 120007],
  ['cli', 'apps/cli/tests/integration/showcaseworld5.test.ts', 125300],
  ['cli', 'apps/cli/tests/integration/capture.test.ts#world-npc-closeup', 125200],
]) {
  const id = key.replace(/^.*#/, '#');
  assert.equal(budgets.cases[id], standardDeadline(manifest.suites[suite][key]));
  assert.ok(budgets.cases[id] > elapsed);
}
for (const [file, elapsed] of [
  ['packages/engine-core/tests/program/worldz3trees.test.ts', 132000],
  ['packages/engine-core/tests/program/worldurban.test.ts', 142691],
  ['packages/engine-core/tests/program/worldambient.test.ts', 135000],
  ['apps/cli/tests/integration/workerreplyworld.test.ts', 50001],
]) {
  assert.ok(budgets.cases[file] > elapsed);
}
// Run 49031202366 hit both the startup floor and the old additive cap.
for (const [file, elapsed] of [
  ['apps/cli/tests/integration/worldatlas.test.ts', 31117],
  ['apps/cli/tests/integration/worldseal.test.ts', 68293],
  ['packages/engine-core/tests/program/worldcivil.test.ts', 160407],
  ['packages/engine-core/tests/program/towerproxy.test.ts', 151161],
  ['packages/engine-core/tests/export/structinterior.test.ts', 167609],
]) {
  assert.ok(budgets.cases[file] > elapsed);
}
// Run 49047204626 stopped both workers when the atlas case hit its own
// deadline. Their elapsed times are lower bounds, not completed samples.
for (const [name, elapsed] of [
  ['worldatlasrepeat', 91527],
  ['towerproxy2', 233394],
]) {
  const file = `packages/engine-core/tests/program/${name}.test.ts`;
  assert.ok(budgets.cases[file] > elapsed);
  assert.equal(packing.demand(file, 0), 1.5);
}
assert.equal(standardDeadline(371), 61113);
assert.equal(standardDeadline(67602), 262806);
assert.ok(budgets.cases['#metro-night'] > 124500);

// Replay a completion beyond the cold budget and a hung worker without waiting minutes.
const checkExecutionDeadline = () => {
  const file = 'packages/engine-core/tests/program/worldgltf2.test.ts';
  const seed = manifest.suites['engine-core'][file];
  const budget = standardDeadline(seed);
  const phase = { files: [file] };
  const [[, ms]] = phaseLimits(phase, { tier: 'standard', budgets });
  assert.equal(ms, Math.ceil(budget * 1.5));
  assert.equal(budgets.cases[file], budget);
  assert.deepEqual(phaseLimits(phase, { tier: 'nightly', budgets: executionBudgets('nightly') }), [
    [file, 900_000],
  ]);
  mock.timers.enable({ apis: ['setTimeout'] });
  try {
    for (const elapsed of [budget + 1, ms + 1]) {
      const child = new EventEmitter();
      let failure;
      deadline.supervise(child, file, ms, (error) => {
        failure = error;
      });
      mock.timers.tick(elapsed);
      child.emit('close');
      mock.timers.tick(ms);
      if (elapsed < ms) assert.equal(failure, undefined);
      else assert.match(failure.message, /timed out/);
    }
  } finally {
    mock.timers.reset();
  }
};
checkExecutionDeadline();

const standard = planTestRun(
  manifest,
  {
    ...inputs,
    tier: 'standard',
    budgets,
    changedFiles: null,
    lists: {
      engine: Object.keys(manifest.suites['engine-core']),
      cli: Object.keys(manifest.suites.cli).filter((id) => !id.includes('#')),
    },
    captureGroups: readCaptureGroups(),
    subjects: readPoolSubjects(),
    volatileUnits: readVolatileUnits(),
  },
  assert.fail,
);

for (const [scale, contract] of [
  ['program/worldcivil', 'program/worldcivil2'],
  ['program/towerproxy', 'program/towerproxy2'],
  ['export/structinterior', 'export/interiortavern'],
]) {
  const file = (name) => 'packages/engine-core/tests/' + name + '.test.ts';
  assert.ok(standard.nightlyOnly.includes('engine:' + file(scale)));
  assert.ok(standard.jobs.some((job) => job.engine.includes(file(contract))));
  assert.ok(jobs.some((job) => job.engine.includes(file(scale))));
}

const main = planTestRun(slow, { ...inputs, changedFiles: null }, assert.fail);
const pr = planTestRun(slow, { ...inputs, changedFiles: ['README.md'] }, assert.fail);
assert.deepEqual(pr.full, main.jobs);
assert.equal(
  main.jobs.reduce((sum, job) => sum + job.load, 0),
  560300 + 18000,
);
assert.ok(pr.jobs.every((job) => job.load === 0));
for (const run of [main, pr]) {
  assert.equal(run.jobs.length + 1, 4); // Concurrent with products between prepare and quality.
  assert.equal(CHECK_RECORDS.length, 6);
}

// An unusable overlay must leave a budget-checked cold plan available to refresh main.
const heavy = Object.fromEntries(
  Object.keys(manifest.suites['engine-core']).map((id) => [id, 100_000]),
);
const oversized = overlayTimings(
  manifest,
  mergeTimings(manifest, [{ suite: 'engine-core', units: heavy }]),
);
const warnings = [];
const fallback = planTestRun(
  oversized,
  {
    ...inputs,
    tier: 'nightly',
    changedFiles: null,
    lists: {
      engine: Object.keys(heavy),
      cli: Object.keys(manifest.suites.cli).filter((id) => !id.includes('#')),
    },
    captureGroups: readCaptureGroups(),
    subjects: readPoolSubjects(),
    volatileUnits: readVolatileUnits(),
  },
  (message) => warnings.push(message),
);
assert.deepEqual(fallback.jobs, jobs);
assert.equal(fallback.cold, true);
assert.equal(warnings.length, 1);
assert.match(warnings[0], /^::warning::.*exceeding.*tracked seeds/);

// The pool tail alone can push even a measured file past the wall limit.
assert.throws(
  () =>
    packTestJobs(
      [{ kind: 'engine', id: 'oversized', cost: 1080001 / 4, observed: true }],
      flags,
      new Set(),
    ),
  /needs 1080001 ms/,
);

// One measured capture and a cold delivery share the exact 18-minute boundary.
const mixed = (cost) =>
  packTestJobs(
    [{ kind: 'capture', id: 'observed', cost, observed: true }],
    { ...flags, site: true },
    new Set(),
    { testJobs: 1, runnerCpus: 4, delivery },
  );
assert.doesNotThrow(() => mixed(1053000));
assert.throws(() => mixed(1053001), /needs 1080001 ms/);

const local = { ...flags, docs: true, site: true };
const small = packTestJobs(units.slice(0, 3), local, new Set(), {
  testJobs: 3,
  runnerCpus: 4,
  compact: true,
});
assert.equal(matrixFor(small, local).include.filter((row) => row.run).length, 1);
assert.deepEqual(
  small[0].engine,
  units
    .slice(0, 3)
    .map((unit) => unit.id)
    .sort(),
);
assert.equal(
  small[0].load,
  Math.round(18000 + units.slice(0, 3).reduce((ms, unit) => ms + Math.max(1, unit.cost), 0)),
);
