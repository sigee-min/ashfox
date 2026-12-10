'use strict';

/**
 * Drives one persistent forked test-worker pool for a suite runner.
 *
 * Files run longest-measured first (LPT), so the pool's tail is the shortest files.
 * `createWorker(state)` forks one worker and returns `{ child, dispatchNext }`; the worker
 * reports through `state.completed`, `state.recorder`, `state.fail(error)` and
 * `state.workerClosed()`. Success needs every file done AND every worker drained cleanly;
 * the first failure kills every worker and rejects.
 */
const runParallelPool = ({ tests, workerCount, weight, recorder, unitLabel, createWorker }) =>
  new Promise((resolve, reject) => {
    const queue = [...tests].sort((left, right) => weight(right) - weight(left));
    const workers = [];
    let closed = 0;
    const state = {
      queue,
      recorder,
      total: queue.length,
      completed: 0,
      failed: false,
      workerClosed: () => {
        closed += 1;
        if (closed < workers.length) return;
        if (state.completed === state.total) resolve();
        else
          state.fail(new Error(`Only ${state.completed}/${state.total} ${unitLabel} completed.`));
      },
      fail: (error) => {
        if (state.failed) return;
        state.failed = true;
        for (const w of workers) w.child.kill();
        reject(error);
      },
    };
    const count = Math.min(workerCount, queue.length);
    for (let i = 0; i < count; i += 1) workers.push(createWorker(state));
    for (const worker of workers) worker.dispatchNext();
  });

module.exports = { runParallelPool };
