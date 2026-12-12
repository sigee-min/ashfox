import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { assertTestTimeout } from './ciTestBudget.mjs';
import { buildTestUnits, planTestRun, packTestJobs } from './ciAssignments.mjs';
import { CHECK_RECORDS } from './ciContract.mjs';
import { readCaptureGroups, readPoolSubjects, readVolatileUnits } from './ciInventory.mjs';
import { mergeTimings, overlayTimings } from './ciTimings.mjs';
import { jobPhases } from './ciTestJob.mjs';
import unitTimings from '../tests/unitTimings.js';

const workflow = readFileSync(new URL('../../.github/workflows/ci.yml', import.meta.url), 'utf8');
assertTestTimeout(workflow);
assert.throws(
  () => assertTestTimeout(workflow.replace('timeout-minutes: 75', 'timeout-minutes: 40')),
  /tests timeout/,
);

// Three jobs can each fit exactly 67 minutes at 3x. One extra millisecond
// must fail during placement, even if all three loads remain balanced.
const flags = { engine: true, cli: true };
const limit = (67 * 60_000) / 3;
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
// A single pooled file still occupies the whole phase for its full duration.
assert.throws(
  () => packTestJobs([{ kind: 'engine', id: 'slow', cost: limit / 4 + 1 }], flags, new Set()),
  /3x contention/,
);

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
const jobs = packTestJobs(units, { ...flags, site: true, docs: true }, readVolatileUnits());
assert.equal(jobs.length, 3);
for (const job of jobs) assert.ok(job.load <= limit);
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

// Reproduce the weighted total of run 48988540870 with deterministic pooled files.
const engine = Array.from({ length: 740 }, (_, i) => `slow-${i}.test.ts`);
const delivery = {
  '.github/actions/ci-delivery/action.yml#site': 410_000,
  '.github/actions/ci-delivery/action.yml#docs': 147_000,
};
const seed = {
  version: 1,
  suites: { 'engine-core': Object.fromEntries(engine.map((id) => [id, 1000])), delivery },
};
const sample = Object.fromEntries(engine.map((id, i) => [id, 4 * (i === 0 ? 8770 : 7570)]));
const slow = overlayTimings(seed, mergeTimings(seed, [{ suite: 'engine-core', units: sample }]));
const inputs = {
  lists: { engine, cli: [] },
  captureGroups: {},
  subjects: new Set(),
  volatileUnits: new Set(),
  flags: { engine: false, cli: false, site: false },
};
const main = planTestRun(slow, { ...inputs, changedFiles: null }, assert.fail);
const pr = planTestRun(slow, { ...inputs, changedFiles: ['README.md'] }, assert.fail);
assert.deepEqual(pr.full, main.jobs);
assert.deepEqual(
  main.jobs.map((job) => job.load),
  [2_052_690, 2_054_640, 2_052_670],
);
assert.equal(
  main.jobs.reduce((sum, job) => sum + job.load, 0),
  5_603_000 + 557_000,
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
assert.equal(warnings.length, 1);
assert.match(warnings[0], /^::warning::.*exceeding.*tracked seeds/);

// The pool tail alone can push even a measured file past the wall limit.
assert.throws(
  () =>
    packTestJobs(
      [{ kind: 'engine', id: 'oversized', cost: 4_020_001 / 4, observed: true }],
      flags,
      new Set(),
    ),
  /needs 4020001 ms/,
);

// One measured capture and a cold delivery share the exact 67-minute boundary.
const mixed = (cost) =>
  packTestJobs(
    [{ kind: 'capture', id: 'observed', cost, observed: true }],
    { ...flags, site: true },
    new Set(),
    { testJobs: 1, runnerCpus: 4, delivery },
  );
assert.doesNotThrow(() => mixed(2_790_000));
assert.throws(() => mixed(2_790_001), /needs 4020001 ms/);
