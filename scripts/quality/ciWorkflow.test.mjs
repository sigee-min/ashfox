import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { assertCheckRecords, CI_PLAN, formatPlanOutput, packTestJobs } from './ciShardPlan.mjs';
import { assertWorkflowGuards, expandWorkSteps, cacheFamily, jobBlocks } from './ciWorkflow.mjs';
import { detectCiChanges, classifyChangedFiles, ALL_CI_FLAGS } from './classifyCiChanges.mjs';
import { assertStaticChecks } from './ciStaticAssertions.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const workflow = expandWorkSteps(readFileSync(path.join(ROOT, '.github/workflows/ci.yml'), 'utf8'));
const action = readFileSync(path.join(ROOT, '.github/actions/setup-workspace/action.yml'), 'utf8');

// Expand the real matrix, then prove the only possible parallel wave.
const expanded = assertCheckRecords(workflow);
const jobsById = new Map(jobBlocks(workflow).map((job) => [job.id, job.text]));
assert.equal(expanded.length, 6);
assert.match(jobsById.get('prepare'), /runParallelChecks\.js static/);
for (const id of ['tests', 'products']) assert.match(jobsById.get(id), /^    needs: prepare$/m);
assert.match(jobsById.get('products'), /^    if: needs.prepare.outputs.products == 'true'$/m);
const terminal = jobsById.get('quality');
assert.match(terminal, /needs:\n      - prepare\n      - products\n      - tests\n/);
assert.match(terminal, /!cancelled\(\).*github.event_name == 'push'.*runtime_trace/);
for (const id of ['prepare', 'products', 'tests'])
  assert.ok(terminal.includes('needs.' + id + ".result != 'success'"));
assert.match(terminal, /needs.products.result != 'skipped'/);
assert.throws(
  () =>
    assertCheckRecords(
      workflow.replace('shard: [1, 2, 3]', 'shard: [1, 2, 3]\n        os: [linux, mac]'),
    ),
  /inline matrices/,
);
const pull = { eventName: 'pull_request', baseSha: 'base', files: null };
const classify = (files, graph) => detectCiChanges(pull, () => files, graph);
const wave = (result) =>
  expanded.filter(
    (name) => name.startsWith('tests (') || (name === 'products' && result.flags.products),
  );
const unrelated = classify(['scripts/preview/prPreviewGate.mjs']);
assert.equal(wave(unrelated).length, 3);
assert.ok(unrelated.staticTasks.includes('previewGate:test'));
const custom = 'docs/showcase/assets/models/sundial_493.ashfox';
for (const paths of [
  [custom],
  ['README.md', custom],
  [custom, 'README.md'],
  ['apps/site/src/page.js'],
  ['apps/cli/build.js'],
  ['packages/render-core/src/devViewer.ts'],
  ['scripts/quality/products.js'],
  ['tsconfig.json'],
  ['unknown.xyz'],
  [],
]) {
  assert.equal(wave(classify(paths)).length, 4, paths.join(','));
}
const helper = ['scripts/quality/taskTelemetry.js'];
assert.equal(classify(helper).flags.products, true);
assert.deepEqual(classify(helper, () => ({ full: true, domains: [] })).flags, ALL_CI_FLAGS);
assert.equal(classify(helper, () => ({ full: false, domains: ['models'] })).flags.products, true);
assert.deepEqual(detectCiChanges({ ...pull, eventName: 'push' }).flags, ALL_CI_FLAGS);
assert.ok(jobsById.get('prepare').includes('--base "${{ github.event.pull_request.base.sha }}"'));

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
for (const job of ['quality']) {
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
const productAnchor = '  products:\n    needs: prepare\n';
rejects(
  swap(
    workflow,
    '      contents: read\n    outputs:',
    '      contents: read\n      pull-requests: write\n    outputs:',
  ),
  /prepare must hold no write permission/,
);
rejects(
  swap(workflow, productAnchor, `${productAnchor}    permissions:\n      issues: write\n`),
  /products must hold no write permission/,
);
rejects(
  swap(workflow, productAnchor, `${productAnchor}    permissions: write-all\n`),
  /products must hold no write permission/,
);
rejects(
  swap(workflow, 'permissions:\n  contents: read\n', 'permissions:\n  contents: write\n'),
  /workflow-level write/,
);
rejects(
  swap(workflow, 'timeout-minutes: 40\n', 'timeout-minutes: 40\n    continue-on-error: true\n'),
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
if (endpoint.endsWith('/git/ref/heads/main')) {
  console.log(state.live);
} else if (endpoint.includes('/actions/caches?')) {
  for (const cache of state.caches) console.log(JSON.stringify(cache));
} else if (endpoint.includes('/actions/caches/') && method === 'DELETE') {
  const id = Number(endpoint.split('/').at(-1));
  state.mutations.push(id);
  state.caches = state.caches.filter(cache => cache.id !== id);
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
      RUN_HEAD: 'current',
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

assert.doesNotMatch(
  workflow,
  /review-reset|ready-for-review|gh pr ready|issues: write|pull-requests: write|contents: write/,
);
assert.match(
  workflow,
  /group: ci-\$\{\{ github.event.pull_request.number \|\| github.ref \}\}\n  cancel-in-progress: true/,
);
const AGGREGATE = 'Aggregate quality jobs and every test shard';
assert.match(
  workflowStep(AGGREGATE),
  /^ {8}env:\n(?: {10}.+\n)* {10}TRACE_ARCHIVE: \$\{\{ steps\.trace-archive\.outcome \}\}$/m,
);
const successfulNeeds = Object.fromEntries(
  ['prepare', 'products', 'tests'].map((job) => [job, { result: 'success' }]),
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

withController(({ execute }) => {
  gate(execute, successfulNeeds);
  gate(execute, { ...successfulNeeds, products: { result: 'skipped' } }, ['products']);
  for (const result of ['skipped', 'cancelled', 'failure']) {
    for (const job of Object.keys(successfulNeeds))
      gate(execute, { ...successfulNeeds, [job]: { result } }, [], 5);
  }
  gate(execute, successfulNeeds, ['tests'], 5);
  gate(execute, successfulNeeds, [], 5, 'failure');
});

// Exercise the same live-head check used by each read-only cache publisher.
withController(({ setState, temp }) => {
  const actionText = readFileSync(path.join(ROOT, '.github/actions/live-main/action.yml'), 'utf8');
  const script = actionText.split('      run: |\n')[1];
  for (const [event, sha, expected] of [
    ['push', 'current', true],
    ['push', 'stale', false],
    ['pull_request', 'current', false],
  ]) {
    setState({ live: 'current' });
    const output = path.join(temp, 'output');
    writeFileSync(output, '');
    const check = spawnSync('bash', ['-e', '-c', script], {
      env: {
        ...process.env,
        PATH: temp + path.delimiter + process.env.PATH,
        FAKE_GITHUB: path.join(temp, 'state.json'),
        GITHUB_EVENT_NAME: event,
        GITHUB_REF: 'refs/heads/main',
        GITHUB_SHA: sha,
        GITHUB_REPOSITORY: 'owner/repo',
        GITHUB_OUTPUT: output,
      },
    });
    assert.equal(check.status, 0, check.stderr.toString());
    assert.equal(readFileSync(output, 'utf8').trim(), expected ? 'current=true' : '');
  }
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
