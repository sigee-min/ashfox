import assert from 'node:assert/strict';
import { getEventListeners } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { mock } from 'node:test';
import workerThreads, { Worker } from 'node:worker_threads';
import { BuildFailure } from '../../../../packages/asset-build/src/bundle/contract';
import { createWorkerPool } from '../../../../packages/asset-build/src/node/workerPool';

type FixtureTask =
  | { readonly kind: 'ok'; readonly value: string; readonly delayMs?: number }
  | { readonly kind: 'fail'; readonly message: string; readonly delayMs?: number }
  | { readonly kind: 'hang' }
  | { readonly kind: 'throw'; readonly message: string }
  | { readonly kind: 'exit'; readonly code: number };

const WORKER_FIXTURE_SOURCE = `'use strict';
const fs = require('node:fs');
const { parentPort } = require('node:worker_threads');

const spawnLog = process.env.ASHFOX_TEST_SPAWN_LOG;
if (spawnLog) fs.appendFileSync(spawnLog, 'spawn\\n');

parentPort.on('message', ({ id, payload }) => {
  const send = (reply) => parentPort.postMessage(reply);
  if (payload.kind === 'ok') {
    setTimeout(() => send({ id, ok: true, value: payload.value }), payload.delayMs ?? 0);
    return;
  }
  if (payload.kind === 'fail') {
    setTimeout(
      () => send({ id, ok: false, code: 'build.fixture', message: payload.message, exitCode: 1 }),
      payload.delayMs ?? 0,
    );
    return;
  }
  if (payload.kind === 'throw') {
    setImmediate(() => {
      throw new Error(payload.message);
    });
    return;
  }
  if (payload.kind === 'exit') {
    setImmediate(() => process.exit(payload.code));
  }
});
`;

const unexpectedLocal = (): never => {
  throw new Error('Expected worker pool execution, not runLocal fallback');
};

const withTimeout = async <T>(promise: Promise<T>, label: string, ms = 5_000): Promise<T> => {
  let timer: NodeJS.Timeout | undefined;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error(`Timed out waiting for ${label}`)), ms);
  });
  try {
    return await Promise.race([promise, timeout]);
  } finally {
    if (timer) clearTimeout(timer);
  }
};

const settleAll = <T>(
  promises: readonly Promise<T>[],
  label: string,
): Promise<PromiseSettledResult<T>[]> => withTimeout(Promise.allSettled(promises), label);

const assertRejectedFailure = (
  result: PromiseSettledResult<unknown>,
  expectedCode: string,
  expectedMessagePart?: string,
): void => {
  assert.equal(result.status, 'rejected', `expected rejected promise (${expectedCode})`);
  assert.ok(result.reason instanceof BuildFailure, `expected BuildFailure, got ${result.reason}`);
  assert.equal(result.reason.code, expectedCode);
  if (expectedMessagePart) {
    assert.ok(
      result.reason.message.includes(expectedMessagePart),
      `expected message "${result.reason.message}" to include "${expectedMessagePart}"`,
    );
  }
};

const testStartupFailure = async (
  workerPath: string,
  failAt: number,
  phase: 'construction' | 'listener',
): Promise<void> => {
  const startupError = new Error(`fixture worker ${phase} failure`);
  const OriginalWorker = workerThreads.Worker;
  const created: Worker[] = [];
  let attempts = 0;
  workerThreads.Worker = class extends OriginalWorker {
    constructor(...args: ConstructorParameters<typeof Worker>) {
      attempts += 1;
      if (attempts === failAt && phase === 'construction') throw startupError;
      super(...args);
      created.push(this);
      if (attempts === failAt && phase === 'listener') {
        mock.method(
          this,
          'on',
          () => {
            throw startupError;
          },
          { times: 1 },
        );
      }
    }
  };
  const pool = createWorkerPool(workerPath, 3, undefined, 3, true);
  const ctrlA = new AbortController();
  const ctrlB = new AbortController();
  try {
    const results = await settleAll(
      [
        pool.run<FixtureTask, string>([{ kind: 'hang' }], unexpectedLocal, ctrlA.signal),
        pool.run<FixtureTask, string>([{ kind: 'hang' }], unexpectedLocal, ctrlB.signal),
      ],
      'startup failure sibling settlement',
    );
    for (const result of results) {
      assert.equal(result.status, 'rejected');
      assert.equal(result.reason, startupError, 'must retain the original startup error');
    }
    assert.equal(attempts, failAt, 'startup failure must not retry worker creation');
    assert.equal(created.length, phase === 'construction' ? failAt - 1 : failAt);
    for (const worker of created) {
      assert.equal(worker.threadId, -1, 'worker must terminate before startup rejection');
      for (const event of ['message', 'error', 'exit']) {
        assert.equal(getEventListeners(worker, event).length, 0);
      }
    }
    assert.equal(getEventListeners(ctrlA.signal, 'abort').length, 0);
    assert.equal(getEventListeners(ctrlB.signal, 'abort').length, 0);
    const close = pool.close();
    assert.equal(pool.close(), close, 'failed startup must reuse canonical closure');
    await withTimeout(close, 'close after startup failure');
  } finally {
    workerThreads.Worker = OriginalWorker;
    await pool.close();
    // Keep the test bounded even if the pool regresses and leaks a worker.
    await Promise.allSettled(created.map((worker) => worker.terminate()));
  }
};

const testStartupFailures = async (workerPath: string): Promise<void> => {
  const cpu = os.cpus()[0]!;
  const cpuMock = mock.method(os, 'cpus', () => [cpu, cpu, cpu]);
  const previousJobs = process.env.ASHFOX_JOBS;
  process.env.ASHFOX_JOBS = '3';
  try {
    for (const failAt of [1, 2, 3]) await testStartupFailure(workerPath, failAt, 'construction');
    await testStartupFailure(workerPath, 2, 'listener');
  } finally {
    cpuMock.mock.restore();
    if (previousJobs === undefined) delete process.env.ASHFOX_JOBS;
    else process.env.ASHFOX_JOBS = previousJobs;
  }
};

const testConcurrentSuccessOrdering = async (workerPath: string): Promise<void> => {
  const pool = createWorkerPool(workerPath, 4, undefined, 2, true);
  const ctrlA = new AbortController();
  const ctrlB = new AbortController();
  try {
    const [resA, resB] = await withTimeout(
      Promise.all([
        pool.run<FixtureTask, string>(
          [
            { kind: 'ok', value: 'a0', delayMs: 25 },
            { kind: 'ok', value: 'a1', delayMs: 0 },
          ],
          unexpectedLocal,
          ctrlA.signal,
        ),
        pool.run<FixtureTask, string>(
          [
            { kind: 'ok', value: 'b0', delayMs: 15 },
            { kind: 'ok', value: 'b1', delayMs: 0 },
          ],
          unexpectedLocal,
          ctrlB.signal,
        ),
      ]),
      'concurrent success ordering',
    );
    assert.deepEqual(resA, ['a0', 'a1']);
    assert.deepEqual(resB, ['b0', 'b1']);
    assert.equal(getEventListeners(ctrlA.signal, 'abort').length, 0);
    assert.equal(getEventListeners(ctrlB.signal, 'abort').length, 0);
  } finally {
    await pool.close();
  }
};

const testTaskFailureSettlesSibling = async (workerPath: string): Promise<void> => {
  const pool = createWorkerPool(workerPath, 4, undefined, 2, true);
  const ctrlA = new AbortController();
  const ctrlB = new AbortController();
  try {
    const batchA = pool.run<FixtureTask, string>(
      [{ kind: 'fail', message: 'fixture failure', delayMs: 20 }, { kind: 'hang' }],
      unexpectedLocal,
      ctrlA.signal,
    );
    const batchB = pool.run<FixtureTask, string>(
      [{ kind: 'hang' }, { kind: 'hang' }],
      unexpectedLocal,
      ctrlB.signal,
    );
    const [resA, resB] = await settleAll([batchA, batchB], 'task failure sibling settlement');
    assertRejectedFailure(resA!, 'build.fixture', 'fixture failure');
    assertRejectedFailure(resB!, 'build.fixture', 'fixture failure');
    assert.equal(getEventListeners(ctrlA.signal, 'abort').length, 0);
    assert.equal(getEventListeners(ctrlB.signal, 'abort').length, 0);
  } finally {
    await pool.close();
  }
};

const testPerBatchAbortSettlesSibling = async (workerPath: string): Promise<void> => {
  const pool = createWorkerPool(workerPath, 4, undefined, 2, true);
  const ctrlA = new AbortController();
  const ctrlB = new AbortController();
  try {
    const batchA = pool.run<FixtureTask, string>(
      [{ kind: 'hang' }, { kind: 'hang' }],
      unexpectedLocal,
      ctrlA.signal,
    );
    const batchB = pool.run<FixtureTask, string>(
      [{ kind: 'hang' }, { kind: 'hang' }],
      unexpectedLocal,
      ctrlB.signal,
    );
    assert.equal(getEventListeners(ctrlA.signal, 'abort').length, 1);
    assert.equal(getEventListeners(ctrlB.signal, 'abort').length, 1);
    ctrlA.abort();
    const [resA, resB] = await settleAll([batchA, batchB], 'per-batch abort sibling settlement');
    assertRejectedFailure(resA!, 'build.cancelled');
    assertRejectedFailure(resB!, 'build.cancelled');
    assert.equal(getEventListeners(ctrlA.signal, 'abort').length, 0);
    assert.equal(getEventListeners(ctrlB.signal, 'abort').length, 0);
  } finally {
    await pool.close();
  }
};

const testExplicitCloseSettlesPending = async (workerPath: string): Promise<void> => {
  const pool = createWorkerPool(workerPath, 4, undefined, 2, true);
  const ctrlA = new AbortController();
  const ctrlB = new AbortController();
  const batchA = pool.run<FixtureTask, string>(
    [{ kind: 'hang' }, { kind: 'hang' }],
    unexpectedLocal,
    ctrlA.signal,
  );
  const batchB = pool.run<FixtureTask, string>(
    [{ kind: 'hang' }, { kind: 'hang' }],
    unexpectedLocal,
    ctrlB.signal,
  );
  const settled = settleAll([batchA, batchB], 'explicit close sibling settlement');
  await withTimeout(pool.close(), 'explicit pool.close()');
  assert.equal(getEventListeners(ctrlA.signal, 'abort').length, 0);
  assert.equal(getEventListeners(ctrlB.signal, 'abort').length, 0);
  const [resA, resB] = await settled;
  assertRejectedFailure(resA!, 'build.worker', 'closed');
  assertRejectedFailure(resB!, 'build.worker', 'closed');
};

const testSubmitAfterCloseRejects = async (
  workerPath: string,
  spawnLogPath: string,
): Promise<void> => {
  const pool = createWorkerPool(workerPath, 4, undefined, 2, true);
  await withTimeout(pool.close(), 'empty pool.close()');
  const [nonEmpty, empty] = await settleAll(
    [
      pool.run<FixtureTask, string>(
        [
          { kind: 'ok', value: 'x' },
          { kind: 'ok', value: 'y' },
        ],
        unexpectedLocal,
      ),
      pool.run<FixtureTask, string>([], unexpectedLocal),
    ],
    'submit after close',
  );
  assertRejectedFailure(nonEmpty!, 'build.worker', 'closed');
  assertRejectedFailure(empty!, 'build.worker', 'closed');
  assert.equal(fs.existsSync(spawnLogPath), false, 'closed pool must not spawn workers');
};

const testWorkerErrorAndExitSettleSiblings = async (workerPath: string): Promise<void> => {
  const errPool = createWorkerPool(workerPath, 4, undefined, 2, true);
  const errCtrl = new AbortController();
  try {
    const batchA = errPool.run<FixtureTask, string>(
      [{ kind: 'throw', message: 'worker boom' }, { kind: 'hang' }],
      unexpectedLocal,
    );
    const batchB = errPool.run<FixtureTask, string>(
      [{ kind: 'hang' }, { kind: 'hang' }],
      unexpectedLocal,
      errCtrl.signal,
    );
    const [resA, resB] = await settleAll([batchA, batchB], 'worker error settlement');
    assert.equal(resA!.status, 'rejected');
    assert.equal(resB!.status, 'rejected');
    assert.ok(String(resA!.reason).includes('worker boom'));
    assert.ok(String(resB!.reason).includes('worker boom'));
    assert.equal(getEventListeners(errCtrl.signal, 'abort').length, 0);
  } finally {
    await errPool.close();
  }

  const exitPool = createWorkerPool(workerPath, 4, undefined, 2, true);
  const exitCtrl = new AbortController();
  try {
    const batchA = exitPool.run<FixtureTask, string>(
      [{ kind: 'exit', code: 7 }, { kind: 'hang' }],
      unexpectedLocal,
    );
    const batchB = exitPool.run<FixtureTask, string>(
      [{ kind: 'hang' }, { kind: 'hang' }],
      unexpectedLocal,
      exitCtrl.signal,
    );
    const [resA, resB] = await settleAll([batchA, batchB], 'worker exit settlement');
    assertRejectedFailure(resA!, 'build.worker', '(7)');
    assertRejectedFailure(resB!, 'build.worker', '(7)');
    assert.equal(getEventListeners(exitCtrl.signal, 'abort').length, 0);
  } finally {
    await exitPool.close();
  }
};

const runTests = async (): Promise<void> => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ashfox-workerpool-'));
  const workerPath = path.join(tmpDir, 'fixture-worker.cjs');
  const spawnLogPath = path.join(tmpDir, 'spawns.log');
  fs.writeFileSync(workerPath, WORKER_FIXTURE_SOURCE, 'utf8');
  const prevJobs = process.env.ASHFOX_JOBS;
  const prevSpawnLog = process.env.ASHFOX_TEST_SPAWN_LOG;
  process.env.ASHFOX_JOBS = '2';
  try {
    await testStartupFailures(workerPath);
    await testConcurrentSuccessOrdering(workerPath);
    await testTaskFailureSettlesSibling(workerPath);
    await testPerBatchAbortSettlesSibling(workerPath);
    await testExplicitCloseSettlesPending(workerPath);
    process.env.ASHFOX_TEST_SPAWN_LOG = spawnLogPath;
    await testSubmitAfterCloseRejects(workerPath, spawnLogPath);
    delete process.env.ASHFOX_TEST_SPAWN_LOG;
    await testWorkerErrorAndExitSettleSiblings(workerPath);
  } finally {
    if (prevJobs === undefined) delete process.env.ASHFOX_JOBS;
    else process.env.ASHFOX_JOBS = prevJobs;
    if (prevSpawnLog === undefined) delete process.env.ASHFOX_TEST_SPAWN_LOG;
    else process.env.ASHFOX_TEST_SPAWN_LOG = prevSpawnLog;
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
};

runTests()
  .then(() => {
    console.log('workerpool lifecycle tests ok');
  })
  .catch((error) => {
    console.error(error);
    process.exitCode = 1;
  });
