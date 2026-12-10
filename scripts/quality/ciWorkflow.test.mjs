import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import unitTimings from '../tests/unitTimings.js';
import { assertWorkflowGuards, cacheFamily, planCachePrune } from './ciWorkflow.mjs';
import parallelChecks from './runParallelChecks.js';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const workflow = readFileSync(path.join(ROOT, '.github/workflows/ci.yml'), 'utf8');
const action = readFileSync(path.join(ROOT, '.github/actions/setup-workspace/action.yml'), 'utf8');

// The real workflow passes every guard; each live family has exactly one main-push saver.
const families = assertWorkflowGuards(workflow, action);
assert.deepEqual(Object.keys(families).sort(), [
  'ci-test-timings-v2',
  'node-docs-delivery',
  'node-landing-dist',
  'node-nm',
  'node-oracle',
]);
assert.equal(
  cacheFamily('${{ runner.os }}-node-${{ env.X }}-oracle-${{ hashFiles(a) }}'),
  'node-oracle',
);

const swap = (text, from, to) => {
  assert.ok(text.includes(from), `fixture anchor missing: ${from}`);
  return text.replace(from, to);
};
const rejects = (mutated, pattern, mutatedAction = action) =>
  assert.throws(() => assertWorkflowGuards(mutated, mutatedAction), pattern);

// Token reach: prepare's token stays in its first, pre-checkout step; checkout keeps no creds.
rejects(
  swap(workflow, '          persist-credentials: false\n      - id: detect', '      - id: detect'),
  /persist-credentials: false/,
);
const resetAt = workflow.indexOf('      - name: Reset review labels for the new head');
const checkoutAt = workflow.indexOf('      - uses: actions/checkout@v7.0.1', resetAt);
const resetStep = workflow.slice(resetAt, checkoutAt);
assert.match(resetStep, /for label in ready-for-review lgtm-ready changes-requested;/);
const checkoutStep =
  '      - uses: actions/checkout@v7.0.1\n        with:\n          fetch-depth: 0\n          persist-credentials: false\n';
rejects(swap(workflow, resetStep + checkoutStep, checkoutStep + resetStep), /first run step/);
rejects(
  swap(
    workflow,
    '      - id: detect\n',
    '      - id: detect\n        env:\n          T: ${{ github.token }}\n',
  ),
  /first run step/,
);

// Write permissions and tokens belong to prepare and quality only; no workflow-level write.
rejects(
  swap(
    workflow,
    '  static:\n    needs: prepare\n',
    '  static:\n    needs: prepare\n    permissions:\n      contents: write\n',
  ),
  /static must hold no write permission or token/,
);
rejects(
  swap(workflow, 'permissions:\n  contents: read\n', 'permissions:\n  contents: write\n'),
  /workflow-level write/,
);
rejects(
  swap(workflow, 'timeout-minutes: 15\n', 'timeout-minutes: 15\n    continue-on-error: true\n'),
  /continue-on-error/,
);

// quality never checks out code off a main push.
const qualityCheckout =
  "      - uses: actions/checkout@v7.0.1\n        if: env.CI_ON_MAIN_PUSH == 'true'";
rejects(
  swap(workflow, qualityCheckout, '      - uses: actions/checkout@v7.0.1\n        if: always()'),
  /quality checks out code off a main push/,
);

// Cache writes: CI_ON_MAIN_PUSH is the single switch, with one saver per family.
rejects(
  swap(
    workflow,
    "if: steps.oracle-cache.outputs.cache-hit != 'true' && env.CI_ON_MAIN_PUSH == 'true'",
    "if: steps.oracle-cache.outputs.cache-hit != 'true'",
  ),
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
const landingSave = workflow.slice(
  workflow.indexOf('      - name: Save landing build outputs'),
  workflow.indexOf('  # Gates `tests (1)`'),
);
rejects(swap(workflow, landingSave, landingSave + landingSave), /node-landing-dist has 2 savers/);
rejects(swap(workflow, landingSave, ''), /node-landing-dist has 0 savers/);

// Pruning on a main push: pull-request refs, retired families and superseded live entries go;
// the most recently used entry of each live family and unknown keys stay.
const entry = (id, key, ref, at) => ({ id, key, ref, last_accessed_at: at, size_in_bytes: 1 });
const main = 'refs/heads/main';
const entries = [
  entry(1, 'Linux-node-v24.22.3-oracle-aaa', main, '2026-12-01T00:00:00Z'),
  entry(2, 'Linux-node-v24.22.3-oracle-bbb', main, '2026-12-02T00:00:00Z'),
  entry(3, 'Linux-node-24.22.3-docs-delivery-ccc', 'refs/pull/7/merge', '2026-12-03T00:00:00Z'),
  entry(4, 'Linux-node-24.22.3-showcase-test-ddd', main, '2026-12-03T00:00:00Z'),
  entry(5, 'ci-test-timings-123', main, '2026-12-03T00:00:00Z'),
  entry(6, 'ci-test-timings-v2-124', main, '2026-12-03T00:00:00Z'),
  entry(7, 'ci-test-timings-v2-125', main, '2026-12-04T00:00:00Z'),
  entry(8, 'node-cache-Linux-x64-npm-eee', main, '2026-11-01T00:00:00Z'),
  entry(9, 'Linux-node-24.22.3-nm-fff', main, '2026-12-01T00:00:00Z'),
];
assert.deepEqual(
  planCachePrune(entries, families)
    .map((doomed) => doomed.id)
    .sort(),
  [1, 3, 4, 5, 6],
);
assert.deepEqual(planCachePrune([], families), []);

// Static scoping: the classifier's tracks gate workspace-scoped gates; repo-wide gates always run.
const whenOf = (name) => parallelChecks.GROUPS.static.find((task) => task.name === name).when;
const tracks = 'engine=false,cli=false,docs=false,sound=false';
const env = { ASHFOX_CI_TRACKS: tracks };
for (const name of ['sdkParity', 'test:skill', 'docs:build', 'docs:test', 'audio-core:test']) {
  assert.equal(whenOf(name)(env), false, `${name} skips when its track is unaffected`);
  assert.equal(whenOf(name)({}), true, `${name} runs locally without tracks`);
}
assert.equal(
  whenOf('sdkParity')({ ASHFOX_CI_TRACKS: tracks.replace('engine=false', 'engine=true') }),
  true,
);
assert.throws(() => whenOf('sdkParity')({ ASHFOX_CI_TRACKS: 'cli=true' }), /no engine track/);
for (const name of ['prettier', 'tsc:main', 'deadcode', 'architecture', 'complexity']) {
  assert.equal(whenOf(name), undefined, `${name} is repo-wide`);
}

// One pool size for every runner: all CPUs, capped by measured worker RSS against memory.
const cpus = os.availableParallelism();
assert.equal(unitTimings.poolSize('', 64 * 1024 ** 3), cpus);
assert.equal(unitTimings.poolSize('', 16 * 1024 ** 3), Math.min(cpus, 6));
assert.equal(unitTimings.poolSize('', 1024 ** 3), 1);
assert.equal(unitTimings.poolSize('3', 1024 ** 3), 3);

console.log('ciWorkflow tests ok');
