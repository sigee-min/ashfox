import assert from 'node:assert/strict';
import { fork } from 'node:child_process';
import { setTimeout as delay } from 'node:timers/promises';
import packing from './packing.js';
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

const exercisePacking = () => {
  const weights = { a: 40000, b: 70000, c: 60000, d: 40000, x: 1, y: 39999, z: 200 };
  const files = Object.keys(weights);
  const queue = packing.workQueue(
    files,
    4,
    (file) => weights[file],
    (file) => file,
  );
  const first = Array.from({ length: 4 }, () => queue.take());
  assert.deepEqual(first, ['b', 'y', 'c', undefined]);
  assert.equal(queue.pending, true);
  queue.release('y');
  assert.equal(queue.take(), 'z');
  assert.equal(queue.take(), 'x');
  assert.equal(queue.take(), undefined);
  queue.release('b');
  assert.equal(queue.take(), 'a');
  queue.release('c');
  assert.equal(queue.take(), 'd');
  assert.equal(queue.pending, false);
  const serial = packing.workQueue(
    files,
    1,
    (file) => weights[file],
    (file) => file,
  );
  const order = [];
  while (order.length < files.length) {
    serial.release(order.at(-1));
    order.push(serial.take());
  }
  assert.deepEqual(order, ['b', 'c', 'a', 'd', 'y', 'z', 'x']);
};

if (process.send) {
  await worker(process.argv[2]);
} else {
  exercisePacking();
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
