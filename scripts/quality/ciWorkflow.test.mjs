import { commands } from './ciUnit.mjs';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { assertCheckRecords } from './ciWorkflow.mjs';
import { assertWorkflowGuards, expandWorkSteps, cacheFamily, jobBlocks } from './ciWorkflow.mjs';

const ROOT = path.resolve(import.meta.dirname, '..', '..');
const workflow = expandWorkSteps(readFileSync(path.join(ROOT, '.github/workflows/ci.yml'), 'utf8'));
const action = readFileSync(path.join(ROOT, '.github/actions/setup-workspace/action.yml'), 'utf8');

const expanded = assertCheckRecords(workflow);
const required = [
  'prepare',
  'static',
  'products',
  'tests (1)',
  'tests (2)',
  'tests (3)',
  'tests (4)',
  'quality',
];
assert.deepEqual(expanded, required);
assert.throws(
  () => assertCheckRecords(workflow.replace('  tests2:', '  unexpected:')),
  /Unexpected check/,
);
assert.throws(
  () => assertCheckRecords(workflow.replace('SHARD: 1', 'SHARD: 2')),
  /Invalid test shard/,
);
assert.equal(workflow.match(/ref: \$\{\{ env\.ASHFOX_CI_HEAD_SHA \}\}/g)?.length, 4);
const jobsById = new Map(jobBlocks(workflow).map((job) => [job.id, job.text]));
assert.equal(expanded.length, 8);
assert.doesNotMatch(jobsById.get('prepare'), /runParallelChecks\.js static/);
assert.equal(workflow.match(/node scripts\/quality\/ciInventory\.mjs/g).length, 2);
for (const id of ['tests1', 'tests2', 'tests3', 'tests4', 'products', 'static'])
  assert.match(jobsById.get(id), /^    needs: prepare$/m);
assert.doesNotMatch(jobsById.get('products'), /runParallelChecks\.js static/);
for (const job of ['static', 'products']) {
  assert.match(jobsById.get(job), /name: cli-dist/);
  assert.doesNotMatch(jobsById.get(job), /^    if:/m);
}
assert.match(jobsById.get('products'), /oracle_keys: .*steps.oracle-key-set.outputs.keys/);
assert.match(jobsById.get('quality'), /needs.products.outputs.oracle_keys/);
assert.match(jobsById.get('static'), /runParallelChecks\.js static/);
const terminal = jobsById.get('quality');
assert.match(
  terminal,
  /needs:\n      - prepare\n      - static\n      - products\n      - tests1\n      - tests2\n      - tests3\n      - tests4\n/,
);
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
assert.doesNotMatch(testsJob, /actions\/cache\/restore/);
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
  const gate = 'Require static, products and all four shards';
  const pass = Object.fromEntries(
    ['prepare', 'static', 'products', 'tests1', 'tests2', 'tests3', 'tests4'].map((id) => [
      id,
      { result: 'success' },
    ]),
  );
  const check = (needs, status) => execute(gate, { NEEDS: JSON.stringify(needs) }, status);
  check(pass, 0);
  for (const job of Object.keys(pass)) {
    for (const result of ['skipped', 'failure', 'cancelled'])
      check({ ...pass, [job]: { result } }, 1);
    check({ ...pass, [job]: undefined }, 1);
  }
});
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
  ORACLE_KEYS: JSON.stringify(oracleKeys),
};
const currentEntries = [keys.NM_KEY, ...oracleKeys].map((key, index) => entry(index + 1, key));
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
    [1, 2, 3, 4, 5, 6, 7, 8, 29],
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
