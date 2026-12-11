import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import unitTimings from '../tests/unitTimings.js';
import { assertWorkflowGuards, cacheFamily } from './ciWorkflow.mjs';
import { classifyStaticTasks } from './classifyCiChanges.mjs';
import parallelChecks from './runParallelChecks.js';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const workflow = readFileSync(path.join(ROOT, '.github/workflows/ci.yml'), 'utf8');
const action = readFileSync(path.join(ROOT, '.github/actions/setup-workspace/action.yml'), 'utf8');

const families = assertWorkflowGuards(workflow, action);
assert.deepEqual(
  Object.keys(families).sort(),
  'ci-test-timings-v2 node-docs-delivery node-landing-dist node-nm node-oracle node-tsbuildinfo'.split(
    ' ',
  ),
);
assert.equal(
  cacheFamily('${{ runner.os }}-node-${{ env.X }}-oracle-${{ hashFiles(a) }}'),
  'node-oracle',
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
const cacheHitGuard = "if: steps.oracle-cache.outputs.cache-hit != 'true'";
rejects(
  swap(workflow, `${cacheHitGuard} && env.CI_ON_MAIN_PUSH == 'true'`, cacheHitGuard),
  /products saves a cache off CI_ON_MAIN_PUSH/,
);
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
  workflow.indexOf('  # Determinism'),
);
rejects(swap(workflow, landingSave, landingSave + landingSave), /node-landing-dist has 2 savers/);
rejects(swap(workflow, landingSave, ''), /node-landing-dist has 0 savers/);

// Exercise the actual inline workflow control steps, not a parallel test-only implementation.
// Only GitHub API calls are replaced by a stateful local process with explicit supported calls.
const runStep = (name, env) => {
  const start = workflow.indexOf('      - name: ' + name + '\n');
  assert.notEqual(start, -1, name);
  const step = workflow.slice(start).split(/\n {6}- /)[0];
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
assert.match(workflow, /GATE: \$\{\{ steps\.aggregate\.outcome \}\}/);
const successfulNeeds = Object.fromEntries(
  ['review-reset', 'prepare', 'static', 'products', 'tests'].map((job) => [
    job,
    { result: 'success' },
  ]),
);
const gate = (execute, needs, skippable = [], expected = 0) =>
  execute(
    AGGREGATE,
    { NEEDS: JSON.stringify(needs), SKIPPABLE: JSON.stringify(skippable) },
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
  const green = gate(execute, successfulNeeds);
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
const keys = {
  NM_KEY: 'Linux-node-24.22.3-nm-current',
  DOCS_KEY: 'Linux-node-24.22.3-docs-delivery-current',
  LANDING_KEY: 'Linux-node-24.22.3-landing-dist-current',
  TSBUILDINFO_KEY: 'Linux-node-24.22.3-tsbuildinfo-current',
  ORACLE_KEY: 'Linux-node-v24.22.3-oracle-current',
};
const currentEntries = Object.values(keys).map((key, index) => entry(index + 1, key));
const cacheEntries = [
  ...currentEntries,
  entry(6, 'Linux-node-v24.22.3-oracle-old', main, old, lateAccess),
  entry(7, keys.ORACLE_KEY, branch, fresh, lateAccess),
  entry(8, 'Linux-node-24.22.3-docs-delivery-old', 'refs/pull/7/merge'),
  entry(9, 'Linux-node-24.22.3-showcase-test-retired'),
  entry(10, 'ci-test-timings-123'),
  entry(11, 'ci-test-timings-v2-124', main, old, lateAccess),
  entry(12, 'ci-test-timings-v2-125'),
  entry(13, 'ci-test-timings-v2-126', branch, fresh, lateAccess),
  entry(14, 'node-cache-Linux-x64-npm-unrelated'),
  entry(15, 'unrelated-pr-cache', 'refs/pull/9/merge'),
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
    [1, 2, 3, 4, 5, 12, 14],
  );
  setState({ live: 'newer', caches: cacheEntries, mutations: [] });
  execute(prune, env);
  assert.deepEqual(getState().mutations, []);
  setState({
    live: 'current',
    caches: cacheEntries.filter((cache) => cache.id !== 5),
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

// Static task selection is driven solely by classifier `static_tasks`, with fail-closed validation.
const staticTasks = parallelChecks.GROUPS.static;
parallelChecks.assertStaticTaskInputs(staticTasks);
const runnerSource = readFileSync(path.join(ROOT, 'scripts/quality/runParallelChecks.js'), 'utf8');
assert.ok(
  classifyStaticTasks(['scripts/quality/runParallelChecks.js']).staticTasks.includes('deadcode'),
);
for (const task of staticTasks.filter((task) => !task.bin)) {
  assert.ok(runnerSource.includes(`'${task.args[0]}'`), `${task.name} literal path for deadcode`);
}
assert.throws(
  () => parallelChecks.assertStaticTaskInputs([...staticTasks, { name: 'orphan', inputs: {} }]),
  /missing declared inputs: orphan/,
);
assert.throws(
  () =>
    parallelChecks.parseSelectedTasks(
      '["prettier","nonexistent-task"]',
      new Set(staticTasks.map((t) => t.name)),
    ),
  /unknown task\(s\): nonexistent-task/,
);
const byStatic = (name) => staticTasks.find((task) => task.name === name);
const docsBuild = byStatic('docs:build');
const prCheckTask = byStatic('pr-check');
assert.equal(docsBuild.skipReason({ ASHFOX_DOCS_DELIVERY_HIT: 'true' }), 'cache-hit');
assert.equal(docsBuild.skipReason({}), null);
assert.equal(prCheckTask.skipReason({ GITHUB_EVENT_NAME: 'pull_request' }), null);
assert.equal(prCheckTask.skipReason({ GITHUB_EVENT_NAME: 'push' }), 'event-not-applicable');

// The merged work record keeps one pool and a real site artifact dependency graph.
const build = byStatic('site:build');
assert.deepEqual(build.needs, ['docs:build']);
for (const task of staticTasks.filter((t) => /^(?:site|public):/.test(t.name) && t !== build)) {
  assert.ok(task.needs.includes('site:build'));
}
assert.deepEqual(byStatic('public:test').needs, ['site:build', 'public:build']);

// Prettier narrows to changed files, explicitly skips deleted-only inputs, and fails closed on empty.
const prettierTask = byStatic('prettier');
const pEnv = (files, all = 'false') => ({
  ASHFOX_CI_STATIC_TASKS: '["prettier"]',
  ASHFOX_CI_PRETTIER_ALL: all,
  ASHFOX_CI_CHANGED_FILES: JSON.stringify(files),
});
const pRun = (files, all) => prettierTask.resolveArgs(pEnv(files, all));
const nonFormatting = [
  'config/development-manifest.schema.json',
  'scripts/release/project/assets.mjs',
];
assert.deepEqual(
  pRun(['scripts/quality/runParallelChecks.js', 'README.md', ...nonFormatting]).slice(5),
  ['scripts/quality/runParallelChecks.js'],
);
for (const file of nonFormatting) {
  const scope = classifyStaticTasks([file]);
  const env = {
    ...pEnv([file], String(scope.prettierAll)),
    ASHFOX_CI_STATIC_TASKS: JSON.stringify(scope.staticTasks.filter((name) => name === 'prettier')),
  };
  assert.deepEqual(await parallelChecks.runTasks([prettierTask], env), [], file);
}
assert.deepEqual(pRun(['scripts/quality/deleted-file.js']), { skip: 'deleted-only-inputs' });
assert.equal(pRun(['README.md']), null);
assert.equal(
  pRun(['config/prettier.config.js'], 'true').at(-1),
  '{apps,packages,scripts,config}/**/*.{ts,tsx,js,mjs,cjs}',
);
const tempTs = mkdtempSync(path.join(os.tmpdir(), 'ashfox-tsbi-'));
try {
  const tscArgs = byStatic('tsc:main').resolveArgs({ ASHFOX_TSBUILDINFO_DIR: tempTs });
  assert.ok(
    tscArgs.includes('--incremental') && tscArgs.includes(path.join(tempTs, 'main.tsbuildinfo')),
  );
} finally {
  rmSync(tempTs, { recursive: true, force: true });
}

// Fail-closed execution: distinguish explicit skips from runs, validate prerequisites, reject omissions.
const run = parallelChecks.runTasks;
const okTask = (name, extra = {}) => ({
  name,
  cmd: process.execPath,
  args: ['-e', 'process.exit(0)'],
  ...extra,
});
const skippedRuns = await run(
  [
    okTask('docs:build', { skipReason: docsBuild.skipReason }),
    okTask('site:build', { needs: ['docs:build'] }),
    okTask('pr-check', { skipReason: prCheckTask.skipReason }),
    { ...prettierTask, args: ['-e', 'process.exit(0)'] },
  ],
  {
    ASHFOX_CI_STATIC_TASKS: '["docs:build","site:build","pr-check","prettier"]',
    ASHFOX_DOCS_DELIVERY_HIT: 'true',
    GITHUB_EVENT_NAME: 'push',
    ASHFOX_CI_PRETTIER_ALL: 'false',
    ASHFOX_CI_CHANGED_FILES: '["scripts/quality/deleted-file.js"]',
  },
);
const byName = Object.fromEntries(skippedRuns.map((e) => [e.name, e]));
assert.deepEqual(
  ['docs:build', 'pr-check', 'prettier'].map((n) => byName[n].skipReason),
  ['cache-hit', 'event-not-applicable', 'deleted-only-inputs'],
);
assert.equal(byName['site:build'].status, 'passed');
await assert.rejects(
  run([okTask('docs:build'), okTask('site:build', { needs: ['docs:build'] })], {
    ASHFOX_CI_STATIC_TASKS: '["site:build"]',
  }),
  /missing prerequisite docs:build/,
);
const [badRes] = await run([okTask('bad', { resolveArgs: () => null })], {});
assert.deepEqual([badRes.status, badRes.code], ['failed', 1]);
const [missingPrettier] = await run([prettierTask], pEnv(['README.md']));
assert.deepEqual([missingPrettier.status, missingPrettier.code], ['failed', 1]);
const [ghostRes] = await run([okTask('ghost')], {}, async () => null);
assert.equal(ghostRes.status, 'failed');
assert.match(ghostRes.stderr, /selected task never ran/);

// Per-task telemetry table sorts slowest first, shows explicit status, and includes totals.
const summary = parallelChecks.formatTaskSummary([
  { name: 'fast', status: 'passed', durationMs: 250, code: 0 },
  { name: 'slow', status: 'passed', durationMs: 4200, code: 0 },
  { name: 'docs:build', status: 'skipped', skipReason: 'cache-hit', durationMs: 0, code: 0 },
]);
assert.ok(
  summary.indexOf('| slow | passed | 4.20 | 0 |') < summary.indexOf('| fast | passed | 0.25 | 0 |'),
);
assert.ok(summary.includes('| docs:build | skipped (cache-hit) | 0.00 | 0 |'));
assert.match(summary, /\*\*Total task wall time:\*\* 4\.45 s \(3 tasks\)/);
assert.equal(classifyStaticTasks(['docs/index.md'], { eventName: 'push' }).staticTasks, 'all');
const cpus = os.availableParallelism();
assert.equal(unitTimings.poolSize('', 64 * 1024 ** 3), cpus);
assert.equal(unitTimings.poolSize('', 16 * 1024 ** 3), Math.min(cpus, 6));
assert.equal(unitTimings.poolSize('', 1024 ** 3), 1);
assert.equal(unitTimings.poolSize('3', 1024 ** 3), 3);
console.log('ciWorkflow tests ok');
