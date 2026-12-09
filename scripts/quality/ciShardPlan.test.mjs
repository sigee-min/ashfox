import assert from 'node:assert/strict';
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
const ALL = { engine: true, cli: true, products: true, site: true, sound: true };
const NONE = { engine: false, cli: false, products: false, site: false, sound: false };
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
assert.ok(groups.length >= 2 && groups.length <= 4);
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
const shardWorkflow = readFileSync(path.join(ROOT, '.github/workflows/ci-tests.yml'), 'utf8');
assert.match(shardWorkflow, /ciTimings\.mjs budget/);
assert.match(shardWorkflow, /name: ci-timing-manifest/);
assert.match(shardWorkflow, /name: timings-\$\{\{ matrix\.slot \}\}/);
assert.match(workflow, /^ {2}ci-timings:$/m);

console.log('ci shard plan tests ok');
