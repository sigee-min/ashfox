import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  SHARD_PLAN,
  assertExactPartition,
  buildTestQuarters,
  formatPlanOutput,
  parseFlags,
  qualitySkippableJobs,
  readCaptureGroups,
} from './ciShardPlan.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const ALL = {
  engine: true,
  cli: true,
  products: true,
  site: true,
  sound: true,
};
const NONE = {
  engine: false,
  cli: false,
  products: false,
  site: false,
  sound: false,
};
const groups = readCaptureGroups();

// Every engine, CLI core and capture shard lands in exactly one quarter gate.
const full = buildTestQuarters(ALL, groups);
const names = full.flat().map((entry) => entry.name);
assert.equal(full.length, SHARD_PLAN.quarters);
assert.equal(names.length, SHARD_PLAN.engine + SHARD_PLAN.cli + groups.length);
assert.equal(new Set(names).size, names.length);
assert.equal(new Set(full.flat().map((entry) => entry.slot)).size, names.length);
assert.ok(full.every((quarter) => quarter.length > 0));
assert.ok(SHARD_PLAN.engine === 16 && SHARD_PLAN.cli === 4 && SHARD_PLAN.productGlb >= 8);
// Capture groups split (knight/horse turnaround vs flipbooks) to keep each unit under 120 s.
assert.ok(groups.length >= 2 && groups.length <= 3 * SHARD_PLAN.quarters);
assert.deepEqual(full[0][0], {
  name: 'engine 1/16',
  kind: 'engine',
  shard: '1/16',
  slot: 'engine-1-of-16',
});

// Unaffected tracks contribute no shards; an all-unaffected diff leaves every quarter empty.
assert.ok(
  buildTestQuarters({ ...NONE, engine: true }, groups)
    .flat()
    .every((e) => e.kind === 'engine'),
);
assert.ok(
  buildTestQuarters({ ...NONE, cli: true }, groups)
    .flat()
    .every((e) => e.kind !== 'engine'),
);
assert.ok(buildTestQuarters(NONE, groups).every((quarter) => quarter.length === 0));

// Skippable quality jobs follow the classifier; pr-check is skippable only outside PRs.
assert.deepEqual(qualitySkippableJobs(ALL, 'pull_request'), []);
assert.deepEqual(qualitySkippableJobs(ALL, 'push'), ['pr-check']);
assert.deepEqual(qualitySkippableJobs(NONE, 'pull_request'), [
  'products',
  'products-determinism',
  'site-build',
  'site-check',
  'sound',
]);

// Outputs publish each quarter matrix and whether it runs.
const output = formatPlanOutput(NONE, 'pull_request', groups);
assert.match(output, /^test_q1=\{"include":\[\]\}$/m);
assert.match(output, /^test_q4_run=false$/m);
assert.match(output, /^product_shards=\["1\/8",.*"8\/8"\]$/m);
assert.match(formatPlanOutput(ALL, 'push', groups), /^quality_skippable=\["pr-check"\]$/m);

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

// Every job id the plan names exists in ci.yml, and the quality gate needs each of them.
const workflow = readFileSync(path.join(ROOT, '.github/workflows/ci.yml'), 'utf8');
const qualityNeeds = /^ {2}quality:\n(?: {4}.*\n)*? {4}needs:\n((?: {6}- .*\n)+)/m.exec(workflow);
assert.ok(qualityNeeds, 'ci.yml quality gate must list needs');
const needed = new Set(qualityNeeds[1].split('\n').map((line) => line.replace(/^ *- /, '').trim()));
for (const job of qualitySkippableJobs(NONE, 'push')) {
  assert.match(workflow, new RegExp(`^ {2}${job}:$`, 'm'), `ci.yml must define job ${job}`);
  assert.ok(needed.has(job), `quality gate must need ${job}`);
}
for (let quarter = 1; quarter <= SHARD_PLAN.quarters; quarter += 1) {
  assert.match(workflow, new RegExp(`^ {2}test-q${quarter}:$`, 'm'));
  assert.match(workflow, new RegExp(`needs\\.prepare\\.outputs\\.test_q${quarter}\\b`));
}

// Shards balance by the measured timing manifest only (hard cut: no hand weight tables),
// emit their unit timings and fail on the straggler budget.
for (const runner of ['packages/engine-core/run.js', 'apps/cli/run.js']) {
  const source = readFileSync(path.join(ROOT, runner), 'utf8');
  assert.doesNotMatch(source, /TEST_WEIGHTS|cliTestWeight|testWeight\b/, `${runner} hand weights`);
  assert.match(source, /timingWeight\(/, `${runner} must weigh by the timing manifest`);
  assert.doesNotMatch(source, /Math\.min\(4,/, `${runner} pool must use every available CPU`);
}
// CLI test workers default to ASHFOX_JOBS=1; each parallel-pool subject owns its CLI shard.
const cliRunner = readFileSync(path.join(ROOT, 'apps/cli/run.js'), 'utf8');
assert.match(cliRunner, /ASHFOX_JOBS: '1'/);
const poolSubjects = /POOL_SUBJECT_TESTS = new Set\(\[([^\]]+)\]\)/.exec(cliRunner);
assert.ok(poolSubjects, 'apps/cli/run.js must declare POOL_SUBJECT_TESTS');
const subjects = [...poolSubjects[1].matchAll(/'([^']+)'/g)].map((match) => match[1]);
for (const subject of subjects) {
  const test = readFileSync(path.join(ROOT, 'apps/cli/tests/integration', subject), 'utf8');
  assert.match(test, /ASHFOX_JOBS = [A-Za-z_]+;?/, `${subject} sets ASHFOX_JOBS explicitly`);
  // The CPU count lives in the subject itself or in the support module it takes PARALLEL_JOBS from.
  const cpuOwners = [test];
  if (!/os\.availableParallelism\(\)/.test(test)) {
    const owner = /import \{[^}]*\bPARALLEL_JOBS\b[^}]*\} from ['"](\.\/support\/[^'"]+)['"]/.exec(
      test,
    );
    assert.ok(owner, `${subject} imports PARALLEL_JOBS from a support module`);
    const support = path.join(ROOT, 'apps/cli/tests/integration', `${owner[1]}.ts`);
    const supportSource = readFileSync(support, 'utf8');
    assert.match(
      supportSource,
      /export const PARALLEL_JOBS = String\(os\.availableParallelism\(\)\)/,
    );
    cpuOwners.push(supportSource);
  }
  assert.ok(
    cpuOwners.some((source) => /os\.availableParallelism\(\)/.test(source)),
    `${subject} uses every available CPU`,
  );
}
for (let shard = 1; shard <= SHARD_PLAN.cli; shard += 1) {
  const listed = spawnSync(
    process.execPath,
    ['apps/cli/run.js', 'core', '--shard', `${shard}/${SHARD_PLAN.cli}`, '--list'],
    { cwd: ROOT, encoding: 'utf8' },
  );
  assert.equal(listed.status, 0, listed.stderr);
  const owned = JSON.parse(listed.stdout).filter((file) => subjects.includes(path.basename(file)));
  assert.ok(owned.length <= 1, `CLI shard ${shard} nests pools: ${owned.join(', ')}`);
}
const shardWorkflow = readFileSync(path.join(ROOT, '.github/workflows/ci-tests.yml'), 'utf8');
assert.match(shardWorkflow, /ciTimings\.mjs budget/);
assert.match(shardWorkflow, /name: ci-timing-manifest/);
assert.match(shardWorkflow, /name: timings-\$\{\{ matrix\.slot \}\}/);
assert.match(workflow, /^ {2}ci-timings:$/m);

// Capture groups map each shard to exactly one discovered capture file and cover every file.
const captureAll = spawnSync(process.execPath, ['apps/cli/run.js', 'capture', '--list'], {
  cwd: ROOT,
  env: { ...process.env, ASHFOX_CAPTURE_GROUP: '' },
  encoding: 'utf8',
});
assert.equal(captureAll.status, 0, captureAll.stderr);
const captureFiles = JSON.parse(captureAll.stdout);
assert.equal(captureFiles.length, 3);
const captureCounts = new Map(captureFiles.map((file) => [file, 0]));
for (const group of groups) {
  const res = spawnSync(process.execPath, ['apps/cli/run.js', 'capture', '--list'], {
    cwd: ROOT,
    env: { ...process.env, ASHFOX_CAPTURE_GROUP: group },
    encoding: 'utf8',
  });
  assert.equal(res.status, 0, res.stderr);
  const selected = JSON.parse(res.stdout);
  assert.equal(selected.length, 1, `capture group ${group} must select 1 file`);
  assert.ok(
    captureCounts.has(selected[0]),
    `capture group ${group} selected unknown ${selected[0]}`,
  );
  captureCounts.set(selected[0], captureCounts.get(selected[0]) + 1);
}
for (const [file, count] of captureCounts) {
  assert.ok(count >= 1, `capture file ${file} must be covered by at least one group`);
  if (path.basename(file) !== 'capture.test.ts') {
    assert.equal(count, 1, `standalone capture file ${file} must run in exactly one group`);
  }
}
const badGroup = spawnSync(process.execPath, ['apps/cli/run.js', 'capture', '--list'], {
  cwd: ROOT,
  env: { ...process.env, ASHFOX_CAPTURE_GROUP: 'nonexistent-group' },
  encoding: 'utf8',
});
assert.notEqual(badGroup.status, 0, 'unknown ASHFOX_CAPTURE_GROUP must fail closed');

console.log('ci shard plan tests ok');
