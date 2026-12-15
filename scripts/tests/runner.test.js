'use strict';

// Self-test for packages/engine-core/run.js: async test failures must fail the
// run in both pool and in-process modes, and escaped async work must be caught.
const assert = require('node:assert/strict');
const { spawnSync } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const runner = path.resolve(__dirname, '../../packages/engine-core/run.js');

const runSuite = (files, jobs, extra = {}) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ashfox-runner-'));
  try {
    for (const [name, source] of Object.entries(files)) {
      fs.mkdirSync(path.dirname(path.join(dir, name)), { recursive: true });
      fs.writeFileSync(path.join(dir, name), source);
    }
    const { ASHFOX_TEST_SHARD: _shard, ...env } = process.env;
    return spawnSync(process.execPath, [runner], {
      cwd: path.dirname(runner),
      encoding: 'utf8',
      env: { ...env, ASHFOX_ENGINE_TEST_DIR: dir, ASHFOX_TEST_JOBS: String(jobs), ...extra },
    });
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
};

const passing = { 'a.test.ts': "console.log('sync ok');\n" };
const registeredFailure = {
  ...passing,
  'b.test.ts': [
    'const pending = (async () => {',
    '  await new Promise((resolve) => setTimeout(resolve, 50));',
    "  throw new Error('registered async boom');",
    '})();',
    '(globalThis as { __ashfoxEngineTestPromises?: Promise<unknown>[] }).__ashfoxEngineTestPromises?.push(pending);',
    '',
  ].join('\n'),
};
const escapedFailure = {
  ...passing,
  'b.test.ts': 'setTimeout(() => {\n  process.exitCode = 1;\n}, 200);\n',
};
const bareCatch = {
  ...passing,
  'b.test.ts': 'const run = async () => {};\nrun().catch(() => {});\n',
};

for (const jobs of [1, 2]) {
  const ok = runSuite(passing, jobs);
  assert.equal(ok.status, 0, `passing suite succeeds (jobs=${jobs}):\n${ok.stderr}`);
  const registered = runSuite(registeredFailure, jobs);
  assert.notEqual(registered.status, 0, `registered async failure fails the run (jobs=${jobs})`);
  assert.match(registered.stderr, /registered async boom/, 'failure detail is reported');
  const escaped = runSuite(escapedFailure, jobs);
  assert.notEqual(escaped.status, 0, `late async exitCode fails the run (jobs=${jobs})`);
  const bare = runSuite(bareCatch, jobs);
  assert.notEqual(bare.status, 0, `bare run().catch is rejected (jobs=${jobs})`);
  assert.match(bare.stderr, /outside globalThis\.__ashfoxEngineTestPromises/);
}

// Each file's synchronously registered roots must finish before the next require.
for (const [mutation, restore, observation] of [
  [
    "process.env.ASHFOX_RUNNER_STATE = 'pending';",
    'delete process.env.ASHFOX_RUNNER_STATE;',
    'process.env.ASHFOX_RUNNER_STATE === undefined',
  ],
  ['const original = Date.now; Date.now = () => -1;', 'Date.now = original;', 'Date.now() > 0'],
]) {
  const ordered = runSuite(
    {
      'a.test.ts': [
        mutation,
        'const pending = new Promise<void>((resolve) => setTimeout(() => {',
        `  ${restore}`,
        "  console.log('first finished'); resolve();",
        '}, 30));',
        '(globalThis as { __ashfoxEngineTestPromises?: Promise<unknown>[] }).__ashfoxEngineTestPromises?.push(pending);',
      ].join('\n'),
      'b.test.ts': `require('node:assert/strict').ok(${observation}); console.log('second started');`,
    },
    1,
  );
  assert.equal(ordered.status, 0, `registered work finishes before next file:\n${ordered.stderr}`);
  assert.match(ordered.stdout, /first finished[\s\S]*second started/);
}

// Browser-global shims left behind by one test file must be restored before the
// next file runs in the same worker (e.g. `globalThis.self` breaks Three.js
// WebGLRenderer.dispose() when `cancelAnimationFrame` is absent).
for (const jobs of [1, 2]) {
  const isolated = runSuite(
    {
      'a.test.ts':
        '(globalThis as { self?: unknown }).self = globalThis;\n' +
        '(globalThis as { requestAnimationFrame?: unknown }).requestAnimationFrame = () => 1;\n',
      'b.test.ts':
        "const assert = require('node:assert/strict');\n" +
        "assert.equal(typeof (globalThis as { self?: unknown }).self, 'undefined');\n" +
        "assert.equal(typeof (globalThis as { requestAnimationFrame?: unknown }).requestAnimationFrame, 'undefined');\n",
    },
    jobs,
  );
  assert.equal(
    isolated.status,
    0,
    `browser global shims are isolated between test files (jobs=${jobs}):\n${isolated.stderr}`,
  );
}

for (const [source, detail] of [
  ["throw new Error('sync boom');", /sync boom/],
  ["Promise.reject(new Error('first async boom'))", /first async boom/],
  ['Promise.resolve().then(() => { process.exitCode = 7; })', /process.exitCode=7/],
]) {
  const first = source.startsWith('Promise')
    ? `const pending = ${source};\n(globalThis as { __ashfoxEngineTestPromises?: Promise<unknown>[] }).__ashfoxEngineTestPromises?.push(pending);`
    : source;
  const files = {
    'a.test.ts': first,
    'b.test.ts': "console.log('must not start after failure');",
  };
  const stopped = runSuite(files, 1);
  assert.notEqual(stopped.status, 0, 'first-file failure fails the run');
  assert.match(stopped.stderr, detail);
  assert.doesNotMatch(stopped.stdout, /must not start after failure|engine-core tests ok/);
  const pooled = runSuite(files, 2);
  assert.notEqual(pooled.status, 0, 'pool still reports failure');
  assert.match(pooled.stderr, detail);
}

console.log('engine-core runner async contract ok');

const isolatedBuild = runSuite(
  {
    'program/first.test.ts': "// @exclusive-cpu\nconsole.log('build', process.pid);",
    'program/other.test.ts':
      "import 'node:path';\n// @exclusive-cpu\nconsole.log('other', process.pid);",
    'a.test.ts': "console.log('first', process.pid);",
    'b.test.ts': "console.log('second', process.pid);",
  },
  2,
  { ASHFOX_TEST_TIER: 'standard' },
);
assert.equal(isolatedBuild.status, 0, isolatedBuild.stderr);
const results = [...isolatedBuild.stdout.matchAll(/^(build|other|first|second) (\d+)$/gm)];
assert.deepEqual(results.map((match) => match[1]).sort(), ['build', 'first', 'other', 'second']);
assert.equal(results[0][1], 'build');
assert.equal(results[1][1], 'other');
assert.notEqual(results[0][2], results[1][2]);
assert.ok(
  results.slice(2).every((match) => match[2] !== results[0][2] && match[2] !== results[1][2]),
);
const failedBuild = runSuite(
  {
    'program/first.test.ts': "// @exclusive-cpu\nthrow new Error('build failed');",
    'a.test.ts': "console.log('unexpected dispatch');",
  },
  2,
  { ASHFOX_TEST_TIER: 'standard' },
);
assert.notEqual(failedBuild.status, 0);
assert.match(failedBuild.stderr, /build failed/);
assert.doesNotMatch(failedBuild.stdout, /unexpected dispatch/);

// Drive the real pool protocol with measured worker durations, without waiting for the deadline.
const { monitor } = require('./pool');
const { EventEmitter } = require('node:events');
const checkDuration = (tier, elapsed, budgets) => {
  const child = new EventEmitter();
  child.send = () => {};
  const file = path.resolve('example.test.ts');
  let failure;
  const state = {
    queue: [file],
    startupMs: 1000,
    drainMs: 1000,
    completed: 0,
    budgets,
    fail(error) {
      failure = error;
      this.failed = true;
    },
    workerClosed() {},
  };
  const prev = process.env.ASHFOX_TEST_TIER;
  try {
    process.env.ASHFOX_TEST_TIER = tier;
    monitor(child, state, () => {});
    child.emit('message', { type: 'ready' });
    child.emit('message', { type: 'start', file, seq: 1 });
    child.emit('message', { type: 'done', file, seq: 1, elapsed, ok: true });
    child.emit('close', 0);
    assert.equal(state.completed, failure ? 0 : 1);
    return failure?.message;
  } finally {
    if (prev === undefined) delete process.env.ASHFOX_TEST_TIER;
    else process.env.ASHFOX_TEST_TIER = prev;
  }
};
assert.equal(checkDuration('standard', 120000), undefined);
assert.match(checkDuration('standard', 120001), /exceeded 120000 ms/);
assert.equal(checkDuration('nightly', 900000), undefined);
assert.match(checkDuration('nightly', 900001), /exceeded 900000 ms/);
assert.equal(checkDuration('standard', 120001, { 'example.test.ts': 121000 }), undefined);
assert.match(checkDuration('standard', 101, { 'example.test.ts': 100 }), /exceeded 100 ms/);
