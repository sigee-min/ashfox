'use strict';
const { supervise, terminate, detached } = require('./deadline');
const { workQueue } = require('./packing');
const { repoRelative } = require('./unitTimings');
const { readFileSync } = require('node:fs');

const serve = (execute) => {
  let last = 0;
  let busy = false;
  process.on('message', async (msg) => {
    if (busy) return;
    if (msg?.type === 'exit') return process.disconnect();
    if (msg?.type !== 'run' || msg.seq !== last + 1) return;
    busy = true;
    const { file, seq } = msg;
    last = seq;
    const cpu = process.cpuUsage();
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
    const { user, system } = process.cpuUsage(cpu);
    busy = false;
    process.send({
      type: 'done',
      seq,
      file,
      ...result,
      elapsed,
      cpuMs: Math.round((user + system) / 1000),
      peakKiB: process.resourceUsage().maxRSS,
    });
  });
  process.send({ type: 'ready' });
};

const caseLimit = (file, budgets) => {
  const id = process.env.ASHFOX_CAPTURE_GROUP
    ? '#' + process.env.ASHFOX_CAPTURE_GROUP
    : repoRelative(file);
  const ms = budgets ? budgets[id] : 900000;
  if (!Number.isSafeInteger(ms) || ms <= 0) throw new Error('Missing planned deadline for ' + id);
  return { id, ms };
};

const trace = (child, event, file, detail = {}) => {
  if (!process.env.ASHFOX_CASE_LIMITS && !process.env.ASHFOX_TEST_TRACE) return;
  console.error(
    '[pool]',
    JSON.stringify({
      at: Date.now(),
      pid: child.pid,
      event,
      file: file && repoRelative(file),
      ...detail,
    }),
  );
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
      trace(child, 'drain', previous);
      arm('drain', previous, state.drainMs);
      child.send({ type: 'exit' });
      return;
    }
    budget = caseLimit(file, state.budgets);
    arm('await-start', file, state.startupMs);
    trace(child, 'dispatch', file, { seq });
    child.send({ type: 'run', seq, file });
  };

  trace(child, 'fork');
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
    start(file, seq) {
      const { id, ms } = budget;
      arm('execution', file, ms, id);
      trace(child, 'start', file, { seq, ms });
    },
    done(msg) {
      cancel();
      const { seq, elapsed, cpuMs, peakKiB, fixture, ok } = msg;
      trace(child, 'done', msg.file, { seq, elapsed, cpuMs, peakKiB, fixture, ok });
      if (!Number.isFinite(elapsed) || elapsed < 0) throw new Error('Invalid worker timing');
      if (elapsed > budget.ms)
        throw new Error(`execution pid=${child.pid} ${msg.file} exceeded ${budget.ms} ms`);
    },
  };
};

const complete = (state, msg, flush) => {
  flush();
  if (msg.ok !== true) throw new Error(`Test failed (${msg.file}):\n${msg.error}`);
  state.recorder.unit(msg.file, msg.elapsed, msg.fixture);
  state.completed += 1;
};

const monitor = (child, state, flush) => {
  const watch = lifecycle(child, state);
  const ran = [];
  let current;
  const dispatchNext = () => {
    current = state.queue.take();
    if (current) ran.push(current);
    watch.dispatch(current, ran.length, ran.at(-1));
  };
  const receive = (msg) => {
    if (watch.phase === 'startup' && msg?.type === 'ready') {
      trace(child, 'ready', state.queue.peek());
      watch.idle();
      return state.ready(dispatchNext);
    }
    if (!current || msg?.seq !== ran.length || msg.file !== current) return;
    if (watch.phase === 'await-start' && msg.type === 'start') {
      return watch.start(current, ran.length);
    }
    if (watch.phase !== 'execution' || msg.type !== 'done') return;
    watch.done(msg);
    complete(state, msg, flush);
    watch.idle();
    state.queue.release(current);
    current = undefined;
    state.ready(dispatchNext);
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
    trace(child, 'close', ran.at(-1), { code, signal, phase: watch.phase });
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
 * reports through `state.completed`, `state.recorder`, `state.fail(error)` and
 * `state.workerClosed()`. Success needs every file done AND every worker drained cleanly;
 * the first failure kills every worker and rejects.
 */
const runParallelPool = ({
  tests,
  workerCount,
  weight,
  recorder,
  unitLabel,
  createWorker,
  startupMs = 30000,
  drainMs = 10000,
}) =>
  new Promise((resolve, reject) => {
    const queue = workQueue(tests, workerCount, weight, repoRelative);
    const workers = [];
    const idle = [];
    let closed = 0;
    const state = {
      startupMs,
      drainMs,
      budgets:
        process.env.ASHFOX_CASE_LIMITS &&
        JSON.parse(readFileSync(process.env.ASHFOX_CASE_LIMITS, 'utf8')),
      queue,
      ready(dispatch) {
        idle.push(dispatch);
        while (idle.length && (!queue.pending || queue.peek())) idle.shift()();
      },
      recorder,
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
