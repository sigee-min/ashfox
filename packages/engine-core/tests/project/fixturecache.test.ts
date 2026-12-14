import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  FIXTURE_CACHE_DIR_ENV,
  fixtureCompilerHash,
  fixtureKey,
  sharedFixture,
  type FixtureCodec,
  type FixtureStats,
} from '../support/fixturecache';

const REPO_ROOT = path.resolve(__dirname, '..', '..', '..', '..');
const MODULE = path.join(REPO_ROOT, 'packages/engine-core/tests/support/fixturecache.ts');
const REGISTER = path.join(REPO_ROOT, 'scripts/tests/tsRegister.js');
const JSON_CODEC: FixtureCodec<{ readonly n: number }> = {
  encode: (value) => Buffer.from(JSON.stringify(value)),
  decode: (bytes) => JSON.parse(bytes.toString('utf8')) as { readonly n: number },
};

// Both pooled workers and in-process runs inherit the runner's toolchain identity.
if (process.env[FIXTURE_CACHE_DIR_ENV]) {
  assert.match(fixtureCompilerHash(), /^[a-f0-9]{64}$/);
} else {
  assert.equal(fixtureCompilerHash(), 'process-local');
}

// Key scope: content, compiler and flags each change the key; flag order does not.
const base = { content: 'c', compiler: 't', flags: { a: 1, b: [2] } } as const;
const key = fixtureKey(base);
assert.match(key, /^[0-9a-f]{64}$/);
assert.equal(fixtureKey({ ...base, flags: { b: [2], a: 1 } }), key);
assert.notEqual(fixtureKey({ ...base, content: 'c2' }), key);
assert.notEqual(fixtureKey({ ...base, compiler: 't2' }), key);
assert.notEqual(fixtureKey({ ...base, flags: { a: 2, b: [2] } }), key);
assert.notEqual(fixtureKey({ ...base, flags: { a: 1, b: [2], extra: null } }), key);

// The child is one test unit: it asks for the shared fixture and reports what it saw.
const CHILD = `
require(${JSON.stringify(REGISTER)}).register();
const fs = require('node:fs');
const { sharedFixture } = require(${JSON.stringify(MODULE)});
const [key, mode, log, participants] = process.argv.slice(1);
const codec = { encode: (v) => Buffer.from(JSON.stringify(v)), decode: (b) => JSON.parse(String(b)) };
globalThis.__ashfoxFixtureStats = { compileMs: 0, compileCpuMs: 0, waitMs: 0, loadMs: 0 };
// Complete module loading in every contender before measuring lock contention.
const ready = log + '.ready';
fs.appendFileSync(ready, '.');
const deadline = performance.now() + 30000;
const sleep = new Int32Array(new SharedArrayBuffer(4));
while (fs.statSync(ready).size < Number(participants)) {
  if (performance.now() >= deadline) throw new Error('Fixture contenders did not start');
  Atomics.wait(sleep, 0, 0, 10);
}
const value = sharedFixture(key, () => {
  fs.appendFileSync(log, process.pid + '\\n');
  Atomics.wait(sleep, 0, 0, 600);
  if (mode === 'fail') throw new Error('fixture exploded');
  return { n: 42 };
}, codec);
process.stdout.write(JSON.stringify({ value, stats: globalThis.__ashfoxFixtureStats }));
`;

type ChildResult = { readonly code: number | null; readonly out: string; readonly err: string };

const runChild = (
  dir: string,
  unitKey: string,
  mode: string,
  log: string,
  participants = 1,
): Promise<ChildResult> =>
  new Promise((resolve) => {
    const child = spawn(process.execPath, ['-e', CHILD, unitKey, mode, log, String(participants)], {
      cwd: REPO_ROOT,
      env: { ...process.env, [FIXTURE_CACHE_DIR_ENV]: dir },
    });
    let out = '';
    let err = '';
    child.stdout.on('data', (chunk) => (out += String(chunk)));
    child.stderr.on('data', (chunk) => (err += String(chunk)));
    child.on('close', (code) => resolve({ code, out, err }));
  });

const contenders = (count: number, dir: string, key: string, mode: string, log: string) =>
  Promise.all(Array.from({ length: count }, () => runChild(dir, key, mode, log, count)));

const compileLog = (log: string): string[] =>
  fs.existsSync(log) ? fs.readFileSync(log, 'utf8').trim().split('\n') : [];

const run = async (): Promise<void> => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ashfox-fixture-test-'));
  const previous = process.env[FIXTURE_CACHE_DIR_ENV];
  try {
    // Concurrency: four units, one compile; the rest wait and load the published copy.
    const okKey = fixtureKey({ ...base, content: 'ok' });
    const okLog = path.join(dir, 'ok.log');
    const ok = await contenders(4, dir, okKey, 'ok', okLog);
    for (const result of ok) assert.equal(result.code, 0, result.err);
    assert.equal(compileLog(okLog).length, 1, 'exactly one unit compiles the shared fixture');
    const reports = ok.map(
      (result) => JSON.parse(result.out) as { value: unknown; stats: FixtureStats },
    );
    for (const report of reports) assert.deepEqual(report.value, { n: 42 });
    assert.equal(reports.filter((r) => r.stats.compileMs >= 500).length, 1);
    assert.ok(reports.filter((r) => r.stats.loadMs > 0).length >= 1, 'waiters load, not compile');
    assert.ok(
      reports.some((r) => r.stats.waitMs >= 300),
      'a concurrent unit reports its wait',
    );
    assert.deepEqual(
      fs.readdirSync(dir).filter((name) => name.startsWith(okKey)),
      [`${okKey}.bin`],
      'only the finished fixture is published: no lock, temp or failure file remains',
    );

    // Failure: one unit compiles and fails; every waiter fails with it and none recompiles.
    const failKey = fixtureKey({ ...base, content: 'fail' });
    const failLog = path.join(dir, 'fail.log');
    const failed = await contenders(3, dir, failKey, 'fail', failLog);
    for (const result of failed) {
      assert.notEqual(result.code, 0);
      assert.match(result.err, /fixture exploded/);
    }
    assert.equal(compileLog(failLog).length, 1, 'a failed compile is not repeated by waiters');
    assert.equal(fs.existsSync(path.join(dir, `${failKey}.bin`)), false, 'no partial fixture');
    const late = await runChild(dir, failKey, 'ok', failLog);
    assert.notEqual(late.code, 0, 'a later unit in the job sees the published failure');
    assert.equal(compileLog(failLog).length, 1);

    // A holder that died before publishing leaves a lock; the next unit reaps it and compiles.
    const deadPid = spawnSync(process.execPath, [
      '-e',
      'process.stdout.write(String(process.pid))',
    ]).stdout.toString();
    const deadKey = fixtureKey({ ...base, content: 'dead' });
    fs.writeFileSync(path.join(dir, `${deadKey}.lock`), deadPid);
    const deadLog = path.join(dir, 'dead.log');
    const revived = await runChild(dir, deadKey, 'ok', deadLog);
    assert.equal(revived.code, 0, revived.err);
    assert.equal(compileLog(deadLog).length, 1);

    // Scope: without the job directory nothing is shared or written; each call compiles.
    delete process.env[FIXTURE_CACHE_DIR_ENV];
    const before = fs.readdirSync(dir).length;
    let compiles = 0;
    const produce = () => ({ n: (compiles += 1) });
    assert.deepEqual(sharedFixture(okKey, produce, JSON_CODEC), { n: 1 });
    assert.deepEqual(sharedFixture(okKey, produce, JSON_CODEC), { n: 2 });
    assert.equal(fs.readdirSync(dir).length, before);
  } finally {
    if (previous === undefined) delete process.env[FIXTURE_CACHE_DIR_ENV];
    else process.env[FIXTURE_CACHE_DIR_ENV] = previous;
    fs.rmSync(dir, { recursive: true, force: true });
  }
  console.log('fixturecache: single-flight, failure, dead-holder and key-scope checks ok');
};

const pending = run();
(
  globalThis as { __ashfoxEngineTestPromises?: Promise<unknown>[] }
).__ashfoxEngineTestPromises?.push(pending);
