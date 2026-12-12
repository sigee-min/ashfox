import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { assertTestTimeout } from './ciTestBudget.mjs';
import {
  buildTestUnits,
  packTestJobs,
  readCaptureGroups,
  readPoolSubjects,
  readVolatileUnits,
} from './ciShardPlan.mjs';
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
