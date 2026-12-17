'use strict';
const { supervise, terminate, detached } = require('./deadline');
const { repoRelative } = require('./poolSize');

const serve = (execute, onExit) => {
  let last = 0;
  let busy = false;
  process.on('message', async (msg) => {
    if (busy) return;
    if (msg?.type === 'exit') {
      try {
        await onExit?.();
      } finally {
        process.disconnect();
      }
      return;
    }
    if (msg?.type !== 'run' || msg.seq !== last + 1) return;
    busy = true;
    const { file, seq } = msg;
    last = seq;
    const start = performance.now();
    process.send({ type: 'start', seq, file });
    let result;
    try {
      const fixture = await execute(file);
      result = { ok: true, fixture };
    } catch (error) {
      process.exitCode = 1;
      result = { ok: false, error: error?.stack || String(error) };
    }
    const elapsed = performance.now() - start;
    busy = false;
    process.send({
      type: 'done',
      seq,
      file,
      ...result,
      elapsed,
    });
  });
  process.send({ type: 'ready' });
};

const caseLimit = (file, budgets) => {
  const id = process.env.ASHFOX_CAPTURE_GROUP
    ? '#' + process.env.ASHFOX_CAPTURE_GROUP
    : repoRelative(file);
  const ms = budgets ? budgets[id] : process.env.ASHFOX_TEST_TIER === 'standard' ? 120000 : 900000;
  if (!Number.isSafeInteger(ms) || ms <= 0) throw new Error('Missing deadline for ' + id);
  return { id, ms };
};

const lifecycle = (child, state) => {
  let cancel;
  let phase;
  let budget;
  const arm = (name, file, ms, id = file && repoRelative(file)) => {
    cancel?.();
    phase = name;
    const label = [name, 'pid=' + child.pid, id].filter(Boolean).join(' ');
    cancel = supervise(child, label, ms, (error) => state.fail(error, child));
  };
  const dispatch = (file, seq, previous) => {
    if (!file) {
      arm('drain', previous, state.drainMs);
      child.send({ type: 'exit' });
      return;
    }
    budget = caseLimit(file, state.budgets);
    arm('await-start', file, state.startupMs);
    child.send({ type: 'run', seq, file });
  };

  arm('startup', undefined, state.startupMs);
  return {
    dispatch,
    idle() {
      cancel();
      phase = 'idle';
    },
    get phase() {
      return phase;
    },
    start(file) {
      const { id, ms } = budget;
      arm('execution', file, ms, id);
    },
    done(msg) {
      cancel();
      const { elapsed } = msg;
      if (!Number.isFinite(elapsed) || elapsed < 0) throw new Error('Invalid worker timing');
      if (elapsed > budget.ms)
        throw new Error(`execution pid=${child.pid} ${msg.file} exceeded ${budget.ms} ms`);
      return budget;
    },
  };
};

const complete = (state, msg, flush, budget) => {
  flush();
  if (msg.ok !== true) throw new Error(`Test failed (${msg.file}):\n${msg.error}`);
  if (process.env.ASHFOX_TEST_TIER === 'standard')
    console.log(
      'Standard timing',
      JSON.stringify({
        id: budget.id,
        elapsedMs: msg.elapsed,
        limitMs: budget.ms,
        fixture: msg.fixture,
      }),
    );
  state.completed += 1;
};

const monitor = (child, state, flush) => {
  const watch = lifecycle(child, state);
  const ran = [];
  let current;
  const dispatchNext = () => {
    current = state.queue.shift();
    if (current) ran.push(current);
    watch.dispatch(current, ran.length, ran.at(-1));
  };
  const receive = (msg) => {
    if (watch.phase === 'startup' && msg?.type === 'ready') {
      watch.idle();
      return dispatchNext();
    }
    if (!current || msg?.seq !== ran.length || msg.file !== current) return;
    if (watch.phase === 'await-start' && msg.type === 'start') {
      return watch.start(current);
    }
    if (watch.phase !== 'execution' || msg.type !== 'done') return;
    const budget = watch.done(msg);
    complete(state, msg, flush, budget);
    watch.idle();

    current = undefined;
    dispatchNext();
  };
  child.on('error', state.fail);
  child.on('message', (msg) => {
    if (state.failed) return;
    try {
      receive(msg);
    } catch (error) {
      state.fail(error);
    }
  });
  child.on('close', (code, signal) => {
    flush();
    if (state.failed) return;
    if (watch.phase !== 'drain' || code !== 0) {
      const reason =
        watch.phase === 'drain'
          ? 'a late async failure escaped the promise registry in one of:\n' + ran.join('\n')
          : 'during ' + watch.phase + ' ' + (current ?? '');
      state.fail(new Error(`Test worker exited with ${code ?? signal} ${reason}`));
    } else state.workerClosed();
  });
  return { child };
};

/**
 * Drives one persistent forked test-worker pool for a suite runner.
 *
 * Workers wait for capacity and drain only when no files remain queued.
 * `createWorker(state)` forks one worker and returns `{ child }`; the worker
 * reports through `state.completed`, `state.fail(error)` and
 * `state.workerClosed()`. Success needs every file done AND every worker drained cleanly;
 * the first failure kills every worker and rejects.
 */
const runParallelPool = ({
  tests,
  workerCount,
  unitLabel,
  createWorker,
  startupMs = 30000,
  drainMs = 10000,
}) =>
  new Promise((resolve, reject) => {
    const queue = [...tests];
    const workers = [];

    let closed = 0;
    const state = {
      startupMs,
      drainMs,
      queue,
      total: tests.length,
      completed: 0,
      failed: false,
      workerClosed: () => {
        closed += 1;
        if (closed < workers.length) return;
        if (state.completed === state.total) resolve();
        else
          state.fail(new Error(`Only ${state.completed}/${state.total} ${unitLabel} completed.`));
      },
      fail: (error, terminated) => {
        if (state.failed) return;
        state.failed = true;
        for (const { child } of workers) {
          if (child !== terminated && child.exitCode === null && child.signalCode === null)
            terminate(child);
        }
        reject(error);
      },
    };
    const count = Math.min(workerCount, tests.length);
    for (let i = 0; i < count; i += 1) workers.push(createWorker(state));
  });

module.exports = { runParallelPool, monitor, serve, detached };
