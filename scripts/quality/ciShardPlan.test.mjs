import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  CI_PLAN,
  REVIEW_RESET_LABELS,
  VERDICT_DECISION,
  VERDICT_LABELS,
  assertBalanced,
  assertExactPartition,
  assertJobCap,
  assertReviewLabels,
  buildTestUnits,
  countWorkflowJobs,
  evaluateSpareSlot,
  formatPlanOutput,
  packTestJobs,
  parseFlags,
  qualitySkippableJobs,
  readCaptureGroups,
  verdictDecision,
  readPoolSubjects,
  spreadPercent,
} from './ciShardPlan.mjs';
import { jobPhases } from './ciTestJob.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const ALL = { engine: true, cli: true, products: true, site: true, sound: true };
const NONE = { engine: false, cli: false, products: false, site: false, sound: false };

// The owner hard cut: four plain tests jobs on 4-vCPU runners, 12 jobs per run at most.
assert.deepEqual(CI_PLAN, { testJobs: 4, runnerCpus: 4, jobCap: 12, maxSpreadPercent: 15 });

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
    ['cli', 'c/build.test.ts', 1000, true],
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
const packed = packTestJobs(units, ALL);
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
  [3000, 2000, 2000, 1500],
);
assert.ok(packTestJobs(units, { ...NONE, engine: true }).every((job) => !job.cli.length));
assert.ok(packTestJobs(units, NONE).every((job) => job.load === 0));
// At most one parallel-pool subject per job.
const exclusive = units.map((unit) => ({ ...unit, exclusive: true }));
assert.throws(() => packTestJobs([...exclusive, { ...exclusive[0], id: 'z' }], ALL), /exclusive/);

// Spread rule and the spare slot record.
assert.equal(spreadPercent([100, 85]), 15);
assert.equal(assertBalanced([{ load: 100 }, { load: 85 }]), 15);
assert.throws(() => assertBalanced([{ load: 100 }, { load: 84 }]), /exceeds 15%/);
assert.deepEqual(evaluateSpareSlot(units, packed), {
  used: false,
  gains: true,
  criticalPathMs: 3000,
  largestUnit: 'capture:knight',
  largestUnitMs: 3000,
});

// Skippable quality jobs follow the classifier; outputs publish whether each job runs.
assert.deepEqual(qualitySkippableJobs(ALL), []);
assert.deepEqual(qualitySkippableJobs(NONE), ['products', 'site']);
const output = formatPlanOutput(NONE, packTestJobs(units, NONE));
assert.match(output, /^test_1_run=false$/m);
assert.match(output, /^quality_skippable=\["products","site"\]$/m);
assert.match(formatPlanOutput(ALL, packed), /^test_4_run=true$/m);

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

// The job-count guard expands matrices and counts event-gated jobs as skipped check records.
const sample = [
  'jobs:',
  '  prepare:',
  '    runs-on: x',
  '  only-pr:',
  "    if: github.event_name == 'pull_request'",
  '    runs-on: x',
  '  only-push:',
  '    if: >-',
  "      always() && github.event_name == 'push'",
  '    runs-on: x',
  '  tests:',
  '    strategy:',
  '      matrix:',
  '        shard: [1, 2, 3, 4]',
  '    runs-on: x',
  '',
].join('\n');
assert.deepEqual(countWorkflowJobs(sample).counts, { pull_request: 7, push: 7 });
assert.deepEqual(assertJobCap(sample), { pull_request: 7, push: 7 });
assert.throws(
  () => assertJobCap(sample.replace('[1, 2, 3, 4]', '[1, 2, 3, 4, 5, 6, 7, 8, 9]')),
  /tests must expand to 4/,
);
assert.throws(
  () =>
    assertJobCap(
      `${sample}  extra:\n    strategy:\n      matrix:\n        n: [1, 2, 3, 4, 5, 6, 7]\n`,
    ),
  /14 jobs on pull_request exceed the cap 12/,
);
assert.throws(
  () => assertJobCap(`${sample}  q:\n    uses: ./.github/workflows/ci-tests.yml\n`),
  /reusable-workflow test jobs are retired/,
);

// The real workflow: 12 check records on a PR and on a main push (skipped event-gated jobs
// included), no reusable test quarters.
const workflow = readFileSync(path.join(ROOT, '.github/workflows/ci.yml'), 'utf8');
assert.deepEqual(assertJobCap(workflow), { pull_request: 12, push: 12 });
assert.deepEqual(
  countWorkflowJobs(workflow).jobs.map((job) => job.id),
  [
    'prepare',
    'review-reset',
    'static',
    'products',
    'site',
    'tests',
    'ci-timings',
    'quality',
    'review-signal',
  ],
);
assert.equal(existsSync(path.join(ROOT, '.github/workflows/ci-tests.yml')), false);
const qualityNeeds = /^ {2}quality:\n(?: {4}.*\n)*? {4}needs:\n((?: {6}- .*\n)+)/m.exec(workflow);
assert.ok(qualityNeeds, 'ci.yml quality gate must list needs');
const needed = qualityNeeds[1].split('\n').map((line) => line.replace(/^ *- /, '').trim());
assert.deepEqual(needed.filter(Boolean), ['prepare', 'static', 'products', 'site']);
for (const k of [1, 2, 3, 4]) {
  assert.match(
    workflow,
    new RegExp(`^ {6}test_${k}_run: \\$\\{\\{ steps\\.plan\\.outputs\\.test_${k}_run \\}\\}$`, 'm'),
  );
}
assert.match(workflow, /ciTestJob\.mjs --plan ci-plan\/test-plan\.json/);
// The budget reads the whole timings directory so no record hides behind another (#522).
assert.match(workflow, /ciTimings\.mjs budget "\$RUNNER_TEMP\/ashfox-timings"/);
assert.doesNotMatch(workflow, /for record in .*ashfox-timings/);
assert.match(workflow, /name: timings-tests-\$\{\{ matrix\.shard \}\}/);
assert.match(workflow, /runParallelChecks\.js static/);
assert.match(workflow, /runParallelChecks\.js site/);
assert.match(workflow, /^ {2}ci-timings:$/m);
// Tracked config/ci-test-timings.json is never a cache restore or save target.
assert.doesNotMatch(workflow, /path:\s*config\/ci-test-timings\.json/);
assert.match(workflow, /path:\s*\$\{\{\s*runner\.temp\s*\}\}\/ashfox-ci-timings\/telemetry\.json/);
// Publish gate: ci-timings runs only on main push when prepare and every tests shard succeeded.
const ciTimingsBlock = workflow.slice(
  workflow.indexOf('  ci-timings:'),
  workflow.indexOf('  quality:'),
);
assert.match(ciTimingsBlock, /needs\.prepare\.result == 'success'/);
assert.match(ciTimingsBlock, /needs\.tests\.result == 'success'/);
assert.doesNotMatch(ciTimingsBlock, /always\(\)/);
// Every work job reports its /proc/stat utilization.
for (const job of ['prepare', 'static', 'products', 'site', '"tests (${{ matrix.shard }})"']) {
  assert.ok(workflow.includes(`ciCpuMeter.mjs report ${job}`), `${job} reports CPU utilization`);
}
// The review signal keeps its stale-head guard and the red re-run revoke.
assert.match(workflow, /Live head \$live differs from run head \$RUN_HEAD; no signal\./);
assert.match(workflow, /Removed ready-for-review after red re-run of \$RUN_HEAD/);

// #654: the review-reset step clears ready-for-review and both reviewer verdicts, named once,
// and the verdict relay uses the same names under its trigger, privilege and injection rules.
assert.deepEqual(REVIEW_RESET_LABELS, ['ready-for-review', 'lgtm-ready', 'changes-requested']);
assert.deepEqual(VERDICT_LABELS, {
  lgtm: 'lgtm-ready',
  changesRequested: 'changes-requested',
});
const verdictWorkflow = readFileSync(
  path.join(ROOT, '.github/workflows/review-verdict-label.yml'),
  'utf8',
);
assert.deepEqual(assertReviewLabels(workflow, verdictWorkflow), {
  reset: [...REVIEW_RESET_LABELS],
  verdict: { ...VERDICT_LABELS },
});
const resetLoop = 'for label in ready-for-review lgtm-ready changes-requested; do';
assert.ok(workflow.includes(resetLoop));
const ciDrift = (from, to, pattern) =>
  assert.throws(() => assertReviewLabels(workflow.replace(from, to), verdictWorkflow), pattern);
ciDrift(
  resetLoop,
  'for label in ready-for-review lgtm-ready; do',
  /resets \[ready-for-review, lgtm-ready\]/,
);
ciDrift(resetLoop, 'for label in ready-for-review changes-requested lgtm-ready; do', /expected \[/);
ciDrift(resetLoop, `${resetLoop}\n          for label in x; do`, /expected one/);
ciDrift(
  'echo "Removed $label"',
  'echo "Removed lgtm-ready"',
  /lgtm-ready must be named exactly once/,
);
ciDrift('  review-reset:\n', '  review-clear:\n', /review-reset job is missing/);
const verdictDrift = (from, to, pattern) => {
  assert.ok(verdictWorkflow.includes(from), `fixture anchor present: ${from}`);
  assert.throws(() => assertReviewLabels(workflow, verdictWorkflow.replace(from, to)), pattern);
};
verdictDrift("lgtm: 'lgtm-ready'", "lgtm: 'lgtm'", /must declare/);
verdictDrift(
  'const remove = changesRequested',
  "const extra = 'changes-requested';\n            const remove = changesRequested",
  /changes-requested must be named only in VERDICT_LABELS/,
);
verdictDrift(
  'types: [submitted]',
  'types: [submitted, edited]',
  /pull_request_review submitted only/,
);
verdictDrift('permissions: {}', 'permissions:\n  contents: read', /top-level permissions/);
verdictDrift(
  '      pull-requests: write\n',
  '      pull-requests: write\n      issues: write\n',
  /only pull-requests: write/,
);
verdictDrift(
  "github.event.review.user.login == 'nAhYUN22'",
  "github.event.review.user.login != ''",
  /user\.login/,
);
verdictDrift(
  'github.event.pull_request.head.repo.full_name == github.repository',
  'true',
  /full_name/,
);
verdictDrift(
  'github.event.review.commit_id == github.event.pull_request.head.sha',
  'true',
  /commit_id/,
);
verdictDrift('cancel-in-progress: false', 'cancel-in-progress: true', /serialize per PR/);
verdictDrift(/@[0-9a-f]{40} #/.exec(verdictWorkflow)[0], '@v9 #', /pinned to a full commit SHA/);
verdictDrift(
  '      - name: Relay reviewer verdict to labels\n',
  '      - run: echo "${{ github.event.review.body }}"\n      - name: Relay reviewer verdict to labels\n',
  /exactly one step/,
);
verdictDrift(
  "context.payload.review.body ?? ''",
  "'${{ github.event.review.body }}'",
  /read only from context\.payload/,
);
// The same verdict label is removed and added again so a repeat verdict re-fires `labeled`; only
// the opposite-label removal may swallow a 404.
const refire = 'if (current.some((label) => label.name === add)) {';
verdictDrift(refire, 'if (false) {', /re-firing a present verdict/);
verdictDrift(
  '              await github.rest.issues.removeLabel({ owner, repo, issue_number, name: add });\n',
  '',
  /re-firing a present verdict/,
);
verdictDrift(
  '              await github.rest.issues.removeLabel({ owner, repo, issue_number, name: add });\n',
  '              await github.rest.issues.removeLabel({ owner, repo, issue_number, name: add }).catch(() => {});\n',
  /re-firing a present verdict/,
);
verdictDrift(
  'const { owner, repo } = context.repo;',
  'const { owner, repo } = context.repo;\n            try { await github.rest.issues.removeLabel({ owner, repo, issue_number: 0, name: add }); } catch (error) {}',
  /removeLabel\( may appear only in the relay tail/,
);
verdictDrift(
  'await github.rest.issues.addLabels({ owner, repo, issue_number, labels: [add] });\n',
  'await github.rest.issues.addLabels({ owner, repo, issue_number, labels: [add] });\n            await github.rest.issues.removeLabel({ owner, repo, issue_number, name: add });\n',
  /re-firing a present verdict/,
);

// #654 amendment 2: evaluate the relay's real verdict decision block on review bodies.
// Changes Requested matches with a space or underscore in any letter case and wins over LGTM;
// LGTM is the exact literal; a body without a marker relays nothing.
const decide = new Function(
  'context',
  'core',
  'VERDICT_LABELS',
  `${verdictDecision(verdictWorkflow)}\nreturn { add, remove };`,
);
const verdictFor = (body) =>
  decide({ payload: { review: { body } } }, { info: () => {} }, VERDICT_LABELS);
const CHANGES = { add: 'changes-requested', remove: 'lgtm-ready' };
const LGTM = { add: 'lgtm-ready', remove: 'changes-requested' };
for (const [body, expected] of [
  ['[Reviewer: Changes Requested]', CHANGES],
  ['[Reviewer: CHANGES_REQUESTED]', CHANGES],
  ['[reviewer: changes_requested]', CHANGES],
  ['Needs work.\n[REVIEWER:changes  requested] see threads', CHANGES],
  ['[Reviewer: LGTM]\n[Reviewer: CHANGES_REQUESTED]', CHANGES],
  ['[Reviewer: LGTM] then [Reviewer: Changes Requested]', CHANGES],
  ['Ship it. [Reviewer: LGTM]', LGTM],
  ['[Reviewer: Changes]', undefined],
  ['[Reviewer: ChangesRequested]', undefined],
  ['[Reviewer: Changes-Requested]', undefined],
  ['[Reviewer: LGTM!]', undefined],
  ['[reviewer: lgtm]', undefined],
  ['', undefined],
  [null, undefined],
]) {
  assert.deepEqual(verdictFor(body), expected, `verdict for ${JSON.stringify(body)}`);
}
assert.equal(
  VERDICT_DECISION[1],
  'const changesRequested = /\\[Reviewer:\\s*Changes[\\s_]+Requested\\]/i.test(body);',
);
verdictDrift(
  '/\\[Reviewer:\\s*Changes[\\s_]+Requested\\]/i',
  '/\\[Reviewer:\\s*Changes[\\s_]+Requested\\]/',
  /verdict marker decision must appear verbatim/,
);
verdictDrift(
  "body.includes('[Reviewer: LGTM]')",
  '/\\[Reviewer:\\s*LGTM\\]/i.test(body)',
  /verdict marker decision must appear verbatim/,
);
verdictDrift(
  'const add = changesRequested ?',
  'const add = lgtm ?',
  /verdict marker decision must appear verbatim/,
);
verdictDrift(
  'const { owner, repo } = context.repo;',
  "const { owner, repo } = context.repo;\n            if (body.includes('[Reviewer: Approve]')) return;",
  /verdict markers may appear only in the verdict decision/,
);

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
for (const subject of readPoolSubjects()) {
  const test = readFileSync(path.join(ROOT, 'apps/cli/tests/integration', subject), 'utf8');
  assert.match(test, /ASHFOX_JOBS = [A-Za-z_]+;?/, `${subject} sets ASHFOX_JOBS explicitly`);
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
console.log('ciShardPlan tests ok');
