'use strict';

// Self-test for packages/engine-core/run.js: async test failures must fail the
// run in both pool and in-process modes, and escaped async work must be caught.
const assert = require('node:assert/strict');
const { spawnSync } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const runner = path.resolve(__dirname, '../../packages/engine-core/run.js');

const runSuite = (files, jobs) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ashfox-runner-'));
  try {
    for (const [name, source] of Object.entries(files)) {
      fs.writeFileSync(path.join(dir, name), source);
    }
    const { ASHFOX_TEST_SHARD: _shard, ...env } = process.env;
    return spawnSync(process.execPath, [runner], {
      cwd: path.dirname(runner),
      encoding: 'utf8',
      env: { ...env, ASHFOX_ENGINE_TEST_DIR: dir, ASHFOX_TEST_JOBS: String(jobs) },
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

console.log('engine-core runner async contract ok');
