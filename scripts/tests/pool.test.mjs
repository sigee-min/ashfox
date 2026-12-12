import assert from 'node:assert/strict';
import { fork } from 'node:child_process';
import { setTimeout as delay } from 'node:timers/promises';
import pool from './pool.js';
import timing from './unitTimings.js';
import path from 'node:path';

const slow = path.resolve('slow');
const fast = path.resolve('fast');

const worker = async (mode) => {
  if (mode === 'startup') return setInterval(() => {}, 1000);
  if (mode === 'missing') {
    process.on('message', (msg) => process.send({ ...msg, type: 'done', ok: true }));
    return process.send({ type: 'ready' });
  }
  if (mode === 'queued') await delay(350);
  pool.serve(async (file) => {
    if (mode === 'hang') {
      // A synchronous block cannot be interrupted by a timer inside this worker.
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0);
    }
    if (mode === 'drain') setInterval(() => {}, 1000);
    if (mode === 'late')
      setTimeout(() => {
        process.exitCode = 7;
      }, 50);
    if (file === slow) await delay(350);
    if (mode === 'queued' && file === fast) {
      process.send({ type: 'done', file, seq: 1, ok: false });
      process.send({ type: 'done', file: slow, seq: 2, ok: false });
      setTimeout(() => {}, 350);
    }
  });
};

const run = async (mode, tests = [fast]) => {
  const recorded = [];
  await pool.runParallelPool({
    tests,
    workerCount: 1,
    weight: () => 1,
    recorder: { unit: (file, ms) => recorded.push({ file, ms }) },
    startupMs: mode === 'startup' || mode === 'missing' ? 500 : 5000,
    drainMs: mode === 'drain' ? 250 : 5000,
    createWorker(state) {
      state.budgets = { [timing.repoRelative(slow)]: 5000, [timing.repoRelative(fast)]: 200 };
      const child = fork(import.meta.filename, [mode], { detached: pool.detached });
      return pool.monitor(child, state, () => {});
    },
  });
  return recorded;
};

if (process.send) {
  await worker(process.argv[2]);
} else {
  // Startup, time queued behind slow, and final drain each exceed fast's deadline.
  const recorded = await run('queued', [slow, fast]);
  assert.deepEqual(
    recorded.map(({ file }) => file),
    [slow, fast],
  );
  assert.ok(recorded[1].ms < 200);
  await assert.rejects(run('startup'), /startup pid=\d+ timed out/);
  await assert.rejects(run('missing'), /await-start pid=\d+ .*fast timed out/);
  await assert.rejects(run('hang'), /execution pid=\d+ .*fast timed out/);
  await assert.rejects(run('drain'), /drain pid=\d+ .*fast timed out/);
  await assert.rejects(run('late'), /exited with 7/);
}
