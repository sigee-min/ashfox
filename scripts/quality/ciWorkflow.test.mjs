import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { CI_PLAN, formatPlanOutput, packTestJobs } from './ciShardPlan.mjs';
import { assertWorkflowGuards, cacheFamily, jobBlocks } from './ciWorkflow.mjs';
import { classifyChangedFiles } from './classifyCiChanges.mjs';
import { assertStaticChecks } from './ciStaticAssertions.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const workflow = readFileSync(path.join(ROOT, '.github/workflows/ci.yml'), 'utf8');
const action = readFileSync(path.join(ROOT, '.github/actions/setup-workspace/action.yml'), 'utf8');

const ORACLE_DOMAINS = Object.freeze([
  'models',
  'packs',
  'sounds',
  'sprites',
  'structures',
  'vfx',
  'worlds',
]);
const families = assertWorkflowGuards(workflow, action);
assert.deepEqual(Object.keys(families).sort(), [
  'ci-test-timings-v2',
  'node-docs-delivery',
  'node-landing-dist',
  'node-nm',
  ...ORACLE_DOMAINS.map((domain) => `node-oracle-${domain}`),
  'node-tsbuildinfo',
]);
assert.equal(families['node-oracle'], undefined, 'aggregate node-oracle family must be retired');
assert.equal(
  cacheFamily('${{ runner.os }}-node-${{ env.X }}-oracle-sounds-${{ steps.k.outputs.sounds }}'),
  'node-oracle-sounds',
);

const swap = (text, from, to) => {
  assert.ok(text.includes(from), 'fixture anchor missing: ' + from);
  return text.replace(from, to);
};
const rejects = (mutated, pattern, mutatedAction = action) =>
  assert.throws(() => assertWorkflowGuards(mutated, mutatedAction), pattern);

// A write-capable job cannot check out anything, use a local action or run repository scripts,
// even when its steps are conditional, and read-only jobs cannot acquire write permission.
for (const job of ['review-reset', 'quality']) {
  const from = workflow.indexOf('    steps:\n', workflow.indexOf('  ' + job + ':'));
  const inject = (step) =>
    workflow.slice(0, from) + '    steps:\n' + step + workflow.slice(from + 11);
  rejects(
    inject("      - uses: actions/checkout@v7.0.1\n        if: env.CI_ON_MAIN_PUSH == 'true'\n"),
    /privileged job cannot use actions\/checkout/,
  );
  rejects(inject('      - uses: ./.github/actions/setup-workspace\n'), /privileged job cannot use/);
  rejects(
    inject(
      "      - run: node scripts/quality/ciWorkflow.mjs\n        if: env.CI_ON_MAIN_PUSH == 'true'\n",
    ),
    /privileged job cannot execute repo scripts/,
  );
}
const staticAnchor = '  static:\n    needs: prepare\n';
rejects(
  swap(
    workflow,
    '      contents: read\n    outputs:',
    '      contents: read\n      pull-requests: write\n    outputs:',
  ),
  /prepare must hold no write permission/,
);
rejects(
  swap(workflow, staticAnchor, `${staticAnchor}    permissions:\n      issues: write\n`),
  /static must hold no write permission/,
);
rejects(
  swap(workflow, staticAnchor, `${staticAnchor}    permissions: write-all\n`),
  /static must hold no write permission/,
);
rejects(
  swap(workflow, 'permissions:\n  contents: read\n', 'permissions:\n  contents: write\n'),
  /workflow-level write/,
);
rejects(
  swap(workflow, 'timeout-minutes: 30\n', 'timeout-minutes: 30\n    continue-on-error: true\n'),
  /continue-on-error/,
);

// Cache writes: CI_ON_MAIN_PUSH is the single switch, with one saver per family.
const cacheHitGuard = "if: steps.oracle-models.outputs.cache-hit != 'true'";
rejects(
  swap(workflow, `${cacheHitGuard} && env.CI_ON_MAIN_PUSH == 'true'`, cacheHitGuard),
  /products saves a cache off CI_ON_MAIN_PUSH/,
);
rejects(
  swap(
    workflow,
    'oracle-models-${{ steps.oracle-keys.outputs.models }}',
    'oracle-${{ steps.oracle-keys.outputs.models }}',
  ),
  /aggregate node-oracle family is retired/,
);
const soundsSave = workflow.slice(
  workflow.indexOf('      - name: Save sounds oracle cache'),
  workflow.indexOf('      - name: Save structures oracle cache'),
);
rejects(swap(workflow, soundsSave, ''), /node-oracle-sounds has 0 savers/);
rejects(
  swap(workflow, 'save-cache: ${{ env.CI_ON_MAIN_PUSH }}', "save-cache: 'true'"),
  /save-cache other than CI_ON_MAIN_PUSH/,
);
rejects(
  workflow,
  /save must be gated by the save-cache input alone/,
  swap(
    action,
    "inputs.save-cache == 'true' && steps",
    "inputs.save-cache == 'true' && github.ref == 'refs/heads/main' && steps",
  ),
);
rejects(
  swap(
    workflow,
    "          NM_KEY: ${{ runner.os }}-node-${{ env.NODE_VERSION }}-nm-${{ hashFiles('package-lock.json') }}",
    '          NM_KEY: stale',
  ),
  /nm_key must match/,
);
const landingSave = workflow.slice(
  workflow.indexOf('      - name: Save landing build outputs'),
  workflow.indexOf('  # Required aggregate gate'),
);
rejects(swap(workflow, landingSave, landingSave + landingSave), /node-landing-dist has 2 savers/);
rejects(swap(workflow, landingSave, ''), /node-landing-dist has 0 savers/);

// Prepare cache keys stay identical to the restore templates used in parallel test shards,
// and tsbuildinfo restore-keys match its primary key prefix so PRs hit main's saved cache.
for (const [envName, stepName] of [
  ['DOCS_KEY', 'Restore docs delivery outputs'],
  ['LANDING_KEY', 'Restore landing build outputs'],
]) {
  const envLine = new RegExp(`^ {10}${envName}: (.+)$`, 'm').exec(workflow);
  const restoreBlock = workflow.slice(workflow.indexOf(`      - name: ${stepName}`));
  const keyLine = /^ {10}key: (.+)$/m.exec(restoreBlock);
  assert.ok(envLine && keyLine, `${envName} and ${stepName} key must exist`);
  assert.equal(envLine[1], keyLine[1], `${envName} must match ${stepName} cache key`);
}
const tsbiBlock = workflow.slice(workflow.indexOf('      - name: Restore TypeScript build info'));
const tsbiKey = /^ {10}key: (.+)$/m.exec(tsbiBlock)?.[1];
const tsbiRestore = /^ {10}restore-keys: \|\n {12}(.+)$/m.exec(tsbiBlock)?.[1];
assert.ok(tsbiKey && tsbiRestore && tsbiKey.startsWith(tsbiRestore), 'tsbuildinfo restore prefix');
assert.match(workflow, /run: node scripts\/quality\/runParallelChecks\.js site/);
assert.match(workflow, /run: node scripts\/quality\/runParallelChecks\.js docs/);

// Docs and site changes can require delivery even when no engine, CLI, or capture units run.
const units = ['engine', 'cli', 'capture'].map((kind) => ({
  kind,
  id: kind + '-fixture',
  cost: 1,
  exclusive: false,
}));
for (const [file, docs] of [
  ['docs/guides/workspace.md', true],
  ['apps/site/src/landing.js', false],
]) {
  const flags = classifyChangedFiles([file]);
  assert.deepEqual([flags.site, flags.docs, flags.engine, flags.cli], [true, docs, false, false]);
  const jobs = packTestJobs(units, flags, new Set());
  const output = formatPlanOutput(flags, jobs).trim().split('\n');
  assert.deepEqual(
    output.filter((line) => /^test_\d+_run=/.test(line)),
    Array.from({ length: CI_PLAN.testJobs }, (_, index) => `test_${index + 1}_run=false`),
  );
}

// Lock in the workflow's actual delivery-only path: either delivery flag activates PLANNED,
// and that broader condition downloads the same CLI bytes used in prepare's docs cache key.
const testsJob = jobBlocks(workflow).find(({ id }) => id === 'tests').text;
for (const envLine of [
  "TEST_PLANNED: ${{ needs.prepare.outputs[format('test_{0}_run', matrix.shard)] }}",
  "SITE_PLANNED: ${{ matrix.shard == 1 && needs.prepare.outputs.site == 'true' }}",
  "DOCS_PLANNED: ${{ matrix.shard == 2 && needs.prepare.outputs.docs == 'true' }}",
  "PLANNED: ${{ needs.prepare.outputs[format('test_{0}_run', matrix.shard)] == 'true' || (matrix.shard == 1 && needs.prepare.outputs.site == 'true') || (matrix.shard == 2 && needs.prepare.outputs.docs == 'true') }}",
]) {
  assert.ok(testsJob.includes(`      ${envLine}\n`), envLine);
}
const testSteps = testsJob.split(/^ {6}- /m).slice(1);
const cliDownload = testSteps.findIndex(
  (step) => /^uses: actions\/download-artifact@/.test(step) && /^ {10}name: cli-dist$/m.test(step),
);
const docsRestore = testSteps.findIndex((step) =>
  /^name: Restore docs delivery outputs$/m.test(step),
);
assert.ok(cliDownload >= 0 && cliDownload < docsRestore, 'download CLI before docs cache restore');
assert.match(testSteps[cliDownload], /^ {8}if: env\.PLANNED == 'true'$/m);
assert.match(testSteps[cliDownload], /^ {10}path: apps\/cli\/dist$/m);
assert.match(
  testSteps[docsRestore],
  /^ {8}if: env\.SITE_PLANNED == 'true' \|\| env\.DOCS_PLANNED == 'true'$/m,
);
for (const domain of ORACLE_DOMAINS) {
  assert.match(testsJob, new RegExp(`Restore ${domain} oracle cache for site`));
  assert.doesNotMatch(testsJob, new RegExp(`uses: actions/cache/save@[\\s\\S]*oracle-${domain}`));
}

// Exercise the actual inline workflow control steps, not a parallel test-only implementation.
// Only GitHub API calls are replaced by a stateful local process with explicit supported calls.
const workflowStep = (name) => {
  const start = workflow.indexOf('      - name: ' + name + '\n');
  assert.notEqual(start, -1, name);
  return workflow.slice(start).split(/\n {6}- /)[0];
};

const runStep = (name, env) => {
  const step = workflowStep(name);
  const run = /^ {8}run: \|\n((?: {10}.*\n)+)/m.exec(step + '\n');
  assert.ok(run, name + ' must have an inline run block');
  return spawnSync('bash', ['-e', '-o', 'pipefail', '-c', run[1].replace(/^ {10}/gm, '')], {
    cwd: env.RUNNER_TEMP,
    env: { ...process.env, ...env },
    encoding: 'utf8',
  });
};

const fakeGithub = String.raw`#!/usr/bin/env node
const fs = require('node:fs');
const assert = require('node:assert/strict');
const args = process.argv.slice(2);
const file = process.env.FAKE_GITHUB;
const state = JSON.parse(fs.readFileSync(file, 'utf8'));
const write = () => fs.writeFileSync(file, JSON.stringify(state));
const endpoint = args.find(arg => arg.startsWith('repos/')) || '';
const method = args[args.indexOf('-X') + 1];
const jq = args[args.indexOf('--jq') + 1];
if (args[0] === 'pr' && args[1] === 'ready') {
  state.draft = false;
  state.mutations.push('ready');
  write();
} else if (endpoint.endsWith('/git/ref/heads/main')) {
  console.log(state.live);
} else if (endpoint.includes('/actions/caches?')) {
  for (const cache of state.caches) console.log(JSON.stringify(cache));
} else if (endpoint.includes('/actions/caches/') && method === 'DELETE') {
  const id = Number(endpoint.split('/').at(-1));
  state.mutations.push(id);
  state.caches = state.caches.filter(cache => cache.id !== id);
  write();
} else if (endpoint.includes('/pulls/')) {
  console.log([state.state, state.live, ...(jq.includes('.draft') ? [state.draft] : [])].join('\t'));
} else if (endpoint.endsWith('/events')) {
  const label = /label.name == "([^"]+)"/.exec(jq)[1];
  if (state.granted[label]) console.log(state.granted[label]);
} else if (endpoint.endsWith('/labels') && method === 'POST') {
  assert.ok(args.includes('labels[]=ready-for-review'));
  state.labels.push('ready-for-review');
  state.mutations.push('add:ready-for-review');
  write();
} else if (endpoint.endsWith('/labels')) {
  console.log(state.labels.join('\n'));
} else if (endpoint.includes('/labels/') && method === 'DELETE') {
  const label = endpoint.split('/').at(-1);
  assert.ok(state.labels.includes(label));
  state.labels = state.labels.filter(value => value !== label);
  state.mutations.push('remove:' + label);
  write();
} else {
  throw new Error('Unexpected gh call: ' + args.join(' '));
}
`;

const withController = (run) => {
  const temp = mkdtempSync(path.join(os.tmpdir(), 'ci-control-'));
  try {
    const fake = path.join(temp, 'gh');
    const statePath = path.join(temp, 'state.json');
    writeFileSync(fake, fakeGithub, { mode: 0o755 });
    const env = {
      PATH:
        temp + path.delimiter + path.dirname(process.execPath) + path.delimiter + process.env.PATH,
      RUNNER_TEMP: temp,
      GITHUB_STEP_SUMMARY: path.join(temp, 'summary'),
      FAKE_GITHUB: statePath,
      REPO: 'owner/repo',
      PR: '12',
      RUN_HEAD: 'current',
      RUN_ATTEMPT: '1',
      EVENT_ACTION: 'synchronize',
      EVENT_AT: '2026-12-10T01:00:00Z',
    };
    const setState = (state) => writeFileSync(statePath, JSON.stringify(state));
    const getState = () => JSON.parse(readFileSync(statePath, 'utf8'));
    const execute = (name, extra = {}, expected = 0) => {
      const result = runStep(name, { ...env, ...extra });
      assert.equal(result.status, expected, result.stderr || result.stdout);
      return result.status;
    };
    run({ setState, getState, execute, temp });
  } finally {
    rmSync(temp, { recursive: true, force: true });
  }
};

const reviewLabels = ['ready-for-review', 'lgtm-ready', 'changes-requested'];
const reviewState = (patch = {}) => ({
  state: 'open',
  live: 'current',
  draft: true,
  labels: [...reviewLabels],
  granted: {},
  mutations: [],
  ...patch,
});
const RESET = 'Reset review labels for the new head';
const COMPLETE = 'Complete review signal';
const AGGREGATE = 'Aggregate quality jobs and every test shard';
assert.match(
  workflowStep(AGGREGATE),
  /^ {8}env:\n(?: {10}.+\n)* {10}TRACE_ARCHIVE: \$\{\{ steps\.trace-archive\.outcome \}\}$/m,
);
assert.match(workflow, /GATE: \$\{\{ steps\.aggregate\.outcome \}\}/);
const successfulNeeds = Object.fromEntries(
  ['review-reset', 'prepare', 'static', 'products', 'tests'].map((job) => [
    job,
    { result: 'success' },
  ]),
);
const gate = (execute, needs, skippable = [], expected = 0, traceArchive = 'skipped') =>
  execute(
    AGGREGATE,
    {
      NEEDS: JSON.stringify(needs),
      SKIPPABLE: JSON.stringify(skippable),
      TRACE_ARCHIVE: traceArchive,
    },
    expected,
  );

withController(({ setState, getState, execute }) => {
  // Attempt one resets prior-head verdicts, then green aggregate hands off this exact live head.
  setState(reviewState());
  execute(RESET);
  assert.deepEqual(getState().labels, []);
  assert.deepEqual(
    getState().mutations,
    reviewLabels.map((label) => 'remove:' + label),
  );
  const green = gate(execute, successfulNeeds, [], 0, 'success');
  execute(COMPLETE, { GATE: green === 0 ? 'success' : 'failure' });
  assert.equal(getState().draft, false);
  assert.deepEqual(getState().labels, ['ready-for-review']);
  assert.deepEqual(getState().mutations.slice(-2), ['ready', 'add:ready-for-review']);

  // A rerun preserves labels granted for this event and never re-adds an existing signal.
  const granted = Object.fromEntries(reviewLabels.map((label) => [label, '2026-12-10T01:01:00Z']));
  setState(reviewState({ draft: false, granted }));
  execute(RESET, { RUN_ATTEMPT: '2' });
  gate(execute, successfulNeeds);
  execute(COMPLETE, { RUN_ATTEMPT: '2', GATE: 'success' });
  assert.deepEqual(getState().labels, reviewLabels);
  assert.deepEqual(getState().mutations, []);

  // Red rerun revokes readiness only, including failure of the aggregated seven-shard gate.
  const red = gate(execute, { ...successfulNeeds, tests: { result: 'failure' } }, [], 5);
  execute(COMPLETE, { RUN_ATTEMPT: '2', GATE: red === 0 ? 'success' : 'failure' });
  assert.deepEqual(getState().labels, ['lgtm-ready', 'changes-requested']);
  assert.deepEqual(getState().mutations, ['remove:ready-for-review']);

  // A verdict granted before the rerun event is stale, and metadata-only events don't reset.
  setState(reviewState({ granted: { 'lgtm-ready': '2026-12-10T00:59:00Z' } }));
  execute(RESET, { RUN_ATTEMPT: '3' });
  assert.deepEqual(getState().labels, []);
  setState(reviewState());
  execute(RESET, { EVENT_ACTION: 'edited' });
  execute(COMPLETE, { EVENT_ACTION: 'edited', RUN_ATTEMPT: '2', GATE: 'failure' });
  assert.deepEqual(getState().mutations, []);

  for (const patch of [{ live: 'newer' }, { state: 'closed' }]) {
    setState(reviewState(patch));
    execute(RESET);
    execute(COMPLETE, { GATE: 'success' });
    execute(COMPLETE, { RUN_ATTEMPT: '2', GATE: 'failure' });
    assert.deepEqual(getState().mutations, []);
  }

  gate(execute, { ...successfulNeeds, products: { result: 'skipped' } }, ['products']);
  for (const result of ['skipped', 'cancelled', 'failure']) {
    gate(execute, { ...successfulNeeds, static: { result } }, ['products'], 5);
  }
  gate(execute, successfulNeeds, ['tests'], 5);
  gate(execute, successfulNeeds, [], 5, 'failure');
});

// Exact current main keys win even when older keys and competing refs were accessed later.
const main = 'refs/heads/main';
const branch = 'refs/heads/other';
const old = '2026-12-01T00:00:00Z';
const fresh = '2026-12-02T00:00:00Z';
const lateAccess = '2026-12-11T00:00:00Z';
const entry = (id, key, ref = main, created_at = fresh, last_accessed_at = created_at) => ({
  id,
  key,
  ref,
  created_at,
  last_accessed_at,
  size_in_bytes: 1,
});
const oracleKeys = ORACLE_DOMAINS.map((domain) => `Linux-node-v24.22.3-oracle-${domain}-current`);
const keys = {
  NM_KEY: 'Linux-node-24.22.3-nm-current',
  DOCS_KEY: 'Linux-node-24.22.3-docs-delivery-current',
  LANDING_KEY: 'Linux-node-24.22.3-landing-dist-current',
  TSBUILDINFO_KEY: 'Linux-node-24.22.3-tsbuildinfo-current',
  ORACLE_KEYS: JSON.stringify(oracleKeys),
};
const currentEntries = [
  keys.NM_KEY,
  keys.DOCS_KEY,
  keys.LANDING_KEY,
  keys.TSBUILDINFO_KEY,
  ...oracleKeys,
].map((key, index) => entry(index + 1, key));
const cacheEntries = [
  ...currentEntries,
  entry(20, 'Linux-node-v24.22.3-oracle-sounds-old', main, old, lateAccess),
  entry(21, oracleKeys[0], branch, fresh, lateAccess),
  entry(22, `Linux-node-v24.22.3-oracle-${'a'.repeat(64)}`, main, old, lateAccess),
  entry(23, 'Linux-node-24.22.3-docs-delivery-old', 'refs/pull/7/merge'),
  entry(24, 'Linux-node-24.22.3-showcase-test-retired'),
  entry(25, 'ci-test-timings-123'),
  entry(26, 'ci-test-timings-v2-124', main, old, lateAccess),
  entry(27, 'ci-test-timings-v2-125'),
  entry(28, 'ci-test-timings-v2-126', branch, fresh, lateAccess),
  entry(29, 'node-cache-Linux-x64-npm-unrelated'),
  entry(30, 'unrelated-pr-cache', 'refs/pull/9/merge'),
];
withController(({ setState, getState, execute }) => {
  const env = {
    ...keys,
    FAMILIES: JSON.stringify(
      Object.fromEntries(Object.entries(families).map(([key, value]) => [key, value.source])),
    ),
  };
  const prune = 'Prune superseded, retired and pull-request caches';
  setState({ live: 'current', caches: cacheEntries, mutations: [] });
  execute(prune, env);
  assert.deepEqual(
    getState().caches.map((cache) => cache.id),
    [1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 27, 29],
  );
  setState({ live: 'newer', caches: cacheEntries, mutations: [] });
  execute(prune, env);
  assert.deepEqual(getState().mutations, []);
  setState({
    live: 'current',
    caches: cacheEntries.filter((cache) => cache.id !== 7),
    mutations: [],
  });
  execute(prune, env, 1);
  assert.deepEqual(getState().mutations, [], 'missing current main key aborts before deleting');
});

// Data-only telemetry handoff combines disjoint per-shard deltas using the latest attempt.
withController(({ execute, temp }) => {
  const out = path.join(temp, 'ashfox-ci-timings');
  const dir = path.join(temp, 'telemetry');
  mkdirSync(out);
  const manifest = (a, b) => ({ version: 1, suites: { engine: { a, b } } });
  writeFileSync(path.join(out, 'ci-test-timings.json'), JSON.stringify(manifest(10, 20)));
  const artifact = (shard, attempt, data) => {
    const folder = path.join(dir, 'telemetry-tests-' + shard + '-a' + attempt);
    mkdirSync(folder, { recursive: true });
    writeFileSync(path.join(folder, 'telemetry.json'), JSON.stringify(data));
  };
  artifact(1, 1, manifest(15, 20));
  artifact(1, 2, manifest(17, 20));
  artifact(2, 1, manifest(10, 23));
  const merge = 'Merge unit timings into telemetry';
  execute(merge, { SHARD_COUNT: '2' });
  assert.deepEqual(
    JSON.parse(readFileSync(path.join(out, 'telemetry.json'), 'utf8')),
    manifest(17, 23),
  );
  artifact(2, 2, manifest(18, 23));
  execute(merge, { SHARD_COUNT: '2' }, 1);
});

await assertStaticChecks(ROOT);
console.log('ciWorkflow tests ok');
