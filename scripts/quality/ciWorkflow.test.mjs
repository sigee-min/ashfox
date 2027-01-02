import { commands } from './ciUnit.mjs';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import * as cw from './ciWorkflow.mjs';
const { assertCheckRecords, assertWorkflowGuards, cacheFamily, expandWorkSteps, jobBlocks } = cw;

const ROOT = path.resolve(import.meta.dirname, '..', '..');
const workflow = expandWorkSteps(readFileSync(path.join(ROOT, '.github/workflows/ci.yml'), 'utf8'));
const action = readFileSync(path.join(ROOT, '.github/actions/setup-workspace/action.yml'), 'utf8');

const expanded = assertCheckRecords(workflow);
assert.deepEqual(expanded, [
  'prepare',
  'static',
  'products',
  'products-nocache',
  'tests (1)',
  'tests (2)',
  'tests (3)',
  'tests (4)',
  'quality',
]);
const raw = readFileSync(path.join(ROOT, '.github/workflows/ci.yml'), 'utf8');
const needs = cw.jobNeedsGraph(raw);
assert.equal(cw.peakConcurrency(workflow), 4);
assert.ok(
  !needs.get('products-nocache').includes('products') &&
    !needs.get('products').includes('products-nocache'),
);
assert.throws(
  () => assertCheckRecords(workflow.replace('  tests2:', '  unexpected:')),
  /Unexpected check/,
);
assert.throws(
  () => assertCheckRecords(workflow.replace('SHARD: 1', 'SHARD: 2')),
  /Invalid test shard/,
);
assert.equal(workflow.match(/ref: \$\{\{ env\.ASHFOX_CI_HEAD_SHA \}\}/g)?.length, 5);
const jobsById = new Map(jobBlocks(workflow).map((job) => [job.id, job.text]));
assert.doesNotMatch(jobsById.get('prepare'), /runParallelChecks\.js static/);
assert.equal(workflow.match(/node scripts\/quality\/ciInventory\.mjs/g).length, 2);
for (const id of ['static', 'products', 'products-nocache'])
  assert.match(jobsById.get(id), /^    needs: prepare$/m);
for (const id of ['tests1', 'tests2', 'tests3', 'tests4'])
  assert.deepEqual(needs.get(id), ['prepare', 'static', 'products', 'products-nocache']);
assert.doesNotMatch(jobsById.get('products'), /runParallelChecks\.js static/);
for (const job of ['static', 'products', 'products-nocache']) {
  assert.match(jobsById.get(job), /name: cli-dist/);
  assert.doesNotMatch(jobsById.get(job), /^    if:/m);
  assert.match(jobsById.get(job), /timeout-minutes: 20/);
}
assert.match(jobsById.get('products'), /oracle_keys: .*steps.oracle-key-set.outputs.keys/);
assert.match(jobsById.get('products'), /digest: .*steps.oracle-key-set.outputs.digest/);
assert.match(jobsById.get('products'), /ASHFOX_ORACLE_ROLE: cached/);
assert.match(jobsById.get('products-nocache'), /digest: .*steps.oracle-run.outputs.digest/);
assert.match(jobsById.get('products-nocache'), /ASHFOX_ORACLE_ROLE: nocache/);
assert.match(jobsById.get('quality'), /needs.products.outputs.oracle_keys/);
assert.match(jobsById.get('quality'), /needs.products.outputs.digest/);
assert.match(jobsById.get('quality'), /needs.products-nocache.outputs.digest/);
assert.match(jobsById.get('static'), /runParallelChecks\.js static/);
const terminal = jobsById.get('quality');
assert.deepEqual(needs.get('quality'), [
  'prepare',
  'static',
  'products',
  'products-nocache',
  'tests1',
  'tests2',
  'tests3',
  'tests4',
]);
assert.match(terminal, /if: \$\{\{ always\(\) \}\}/);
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
  'node-nm',
  ...ORACLE_DOMAINS.map((domain) => `node-oracle-${domain}`),
  'rust-dbg0-native',
]);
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
  rejects(inject('      - run: echo ${{ needs.products.outputs.digest }}\n'), /interpolate/);
}
const waveAnchor =
  'needs: &test-needs\n      - prepare\n      - static\n      - products\n      - products-nocache';
rejects(swap(raw, waveAnchor, 'needs: &test-needs\n      - prepare'), /peak concurrency 7/);
rejects(
  swap(raw, 'package-manager-cache: false', 'package-manager-cache: true'),
  /isolated and uncached/,
);
rejects(
  swap(workflow, 'ci-prune.mjs?ref=$GITHUB_SHA', 'ci-prune.mjs?ref=main'),
  /Invalid main controller/,
);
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

const typeSteps = jobsById
  .get('static')
  .split(/^ {6}- /m)
  .filter((step) => step.startsWith('uses: ./.github/actions/type-cache'));
assert.equal(typeSteps.length, 2);
assert.match(typeSteps[0], /operation: restore/);
assert.match(typeSteps[1], /operation: save/);
assert.match(
  typeSteps[1],
  /if: env\.CI_ON_MAIN_PUSH == 'true' && steps\.live\.outputs\.current == 'true'/,
);
const cacheHitGuard = "if: steps.oracle-models.outputs.cache-hit != 'true'";
rejects(
  swap(workflow, `${cacheHitGuard} && env.CI_ON_MAIN_PUSH == 'true'`, cacheHitGuard),
  /products saves a cache off CI_ON_MAIN_PUSH/,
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
const nightly = readFileSync(path.join(ROOT, '.github/workflows/nightly.yml'), 'utf8');
for (const text of [action, workflow, nightly])
  for (const [, ref] of text.matchAll(/uses: (?!\.\/)(\S+)/g)) assert.match(ref, /@[a-f0-9]{40}$/);
const siteBrowser = jobBlocks(nightly).find(({ id }) => id === 'site-browser');
assert.match(siteBrowser.text, /runParallelChecks\.js site/);
assert.doesNotMatch(
  workflow,
  /runParallelChecks\.js site|build:site|apps\/site\/scripts\/build\.mjs/,
);
assert.match(workflow, /ciUnit\.mjs site/);
assert.equal(commands.site, 'apps/site/scripts/docsRender.test.mjs');
assert.match(workflow, /ciUnit\.mjs docs/);
const testsJob = jobsById.get('tests1');
for (const job of [testsJob, nightly]) {
  assert.match(job, /ciTestJob\.mjs --shard/);
  for (const tool of ['native', 'chrome', 'cli'])
    assert.ok(job.includes('steps.tools.outputs.' + tool + " == 'true'"));
}
assert.match(nightly, /shard: \[1, 2, 3\]/);
assert.equal(testsJob.match(/--shard "\$SHARD\/4"/g)?.length, 2);
assert.match(testsJob, /name: cli-dist/);
assert.match(
  testsJob,
  /id: native-cache\n        if: steps\.tools\.outputs\.native == 'true'\n        uses: actions\/cache\/restore@/,
);
assert.match(
  testsJob,
  /name: Save native Cargo foreign-crate cache\n        if: steps\.tools\.outputs\.native == 'true' && steps\.native-cache\.outputs\.cache-hit != 'true' && env\.CI_ON_MAIN_PUSH == 'true' && steps\.live\.outputs\.current == 'true'\n        uses: actions\/cache\/save@/,
);
assert.doesNotMatch(testsJob, /actions\/cache\/restore@[\s\S]*actions\/cache\/restore@/);
for (const domain of ORACLE_DOMAINS) {
  assert.ok(
    jobsById.get('products').includes('if: steps.oracle-keys.outputs.' + domain + " != ''"),
  );
  assert.doesNotMatch(testsJob, new RegExp(`uses: actions/cache/save@[\\s\\S]*oracle-${domain}`));
}

const workflowStep = (name) => {
  const start = workflow.indexOf('      - name: ' + name + '\n');
  assert.notEqual(start, -1, name);
  return workflow.slice(start).split(/\n {6}- /)[0];
};

const runStep = (name, env) => {
  const step = workflowStep(name);
  const adapter = /^ {8}run: (node "\$RUNNER_TEMP\/(ci-prune\.mjs)".*)$/m.exec(step);
  if (adapter) {
    writeFileSync(
      path.join(env.RUNNER_TEMP, adapter[2]),
      readFileSync(path.join(ROOT, '.github/scripts', adapter[2])),
    );
    return spawnSync('bash', ['-ec', adapter[1]], {
      cwd: env.RUNNER_TEMP,
      env: { ...process.env, ...env },
      encoding: 'utf8',
    });
  }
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
withController(({ execute }) => {
  const gate = 'Require static, both product oracles and all four shards';
  const h = (c) => c.repeat(64);
  const bad = ['', h('a').slice(1), h('a') + 'a', h('g'), h('A'), h('a') + '\n', '\n' + h('a')];
  const ids = [
    'prepare',
    'static',
    'products',
    'products-nocache',
    'tests1',
    'tests2',
    'tests3',
    'tests4',
  ];
  const pass = Object.fromEntries(ids.map((id) => [id, { result: 'success' }]));
  const check = (n, s, a = h('a'), b = h('a')) =>
    execute(
      gate,
      { NEEDS: JSON.stringify(n), ORACLE_DIGEST_CACHED: a, ORACLE_DIGEST_NOCACHE: b },
      s,
    );
  check(pass, 0);
  for (const job of ids) {
    for (const r of ['skipped', 'failure', 'cancelled'])
      check({ ...pass, [job]: { result: r } }, 1);
    check({ ...pass, [job]: undefined }, 1);
  }
  for (const v of bad) (check(pass, 1, v, v), check(pass, 1, h('a'), v));
  check(pass, 1, h('a'), h('b'));
});
const main = 'refs/heads/main';
const branch = 'refs/heads/other';
const old = '2026-12-01T00:00:00Z';
const fresh = '2026-12-02T00:00:00Z';
const lateAccess = '2026-12-11T00:00:00Z';
const justNow = new Date().toISOString();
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
  NATIVE_KEY: 'Linux-X64-ubuntu24-rust-1.97.1-dbg0-native-current',
  SUITES: 'true',
  ORACLE_KEYS: JSON.stringify(oracleKeys),
};
const currentEntries = [keys.NM_KEY, keys.NATIVE_KEY, ...oracleKeys].map((key, index) =>
  entry(index + 1, key),
);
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
  entry(31, 'Linux-X64-ubuntu24-rust-1.97.1-dbg0-native-old', main, old, lateAccess),
  entry(32, `types-packages-engine-core-src-${'a'.repeat(64)}`, main, old, justNow),
  entry(33, `types-packages-engine-core-src-${'b'.repeat(64)}`, main, fresh, fresh),
  entry(34, `types-packages-engine-core-src-${'c'.repeat(64)}`, main, old, old),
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
    [1, 2, 3, 4, 5, 6, 7, 8, 9, 29, 32, 33],
  );
  // A backlog ends at the limit; type entries wait, everything else goes first.
  setState({ live: 'current', caches: cacheEntries.toReversed(), mutations: [] });
  execute(prune, { ...env, PRUNE_LIMIT: '11' });
  assert.equal(getState().mutations.length, 11);
  assert.deepEqual(
    getState()
      .caches.filter((cache) => cache.id > 9)
      .map((cache) => cache.id),
    [34, 33, 32, 29],
  );
  setState({ live: 'newer', caches: cacheEntries, mutations: [] });
  execute(prune, env);
  assert.deepEqual(getState().mutations, []);
  setState({
    live: 'current',
    caches: cacheEntries.filter((cache) => cache.id !== 2),
    mutations: [],
  });
  execute(prune, { ...env, SUITES: 'false' });
  assert.ok(getState().caches.some((cache) => cache.id === 31));
  setState({
    live: 'current',
    caches: cacheEntries.filter((cache) => cache.id !== 8),
    mutations: [],
  });
  execute(prune, env, 1);
  assert.deepEqual(getState().mutations, [], 'missing current main key aborts before deleting');
});
