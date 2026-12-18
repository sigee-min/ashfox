import assert from 'node:assert/strict';
import { getEventListeners } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { mock } from 'node:test';
import workerThreads, { Worker } from 'node:worker_threads';
import { compileSoundRecipe } from '@ashfox/audio-core';
import { BuildFailure } from '../../../../packages/asset-build/src/bundle/contract';
import { loadDomainBuildExecutor } from '../../../../packages/asset-build/src/node/domainEntries';
import type { PlannedEntry } from '../../../../packages/asset-build/src/node/entryPlan';
import { entrySelectorKey } from '../../../../packages/asset-build/src/node/planLayout';
import { compileUncachedSounds } from '../../../../packages/asset-build/src/node/soundCompile';
import { prepareNodeSound } from '../../../../packages/asset-build/src/node/soundPlan';
import {
  createWorkerPool,
  type WorkerPoolHandle,
} from '../../../../packages/asset-build/src/node/workerPool';

type FixtureTask =
  | { readonly kind: 'ok'; readonly value: string; readonly delayMs?: number }
  | { readonly kind: 'fail'; readonly message: string; readonly delayMs?: number }
  | { readonly kind: 'hang' }
  | { readonly kind: 'throw'; readonly message: string }
  | { readonly kind: 'exit'; readonly code: number };

const WORKER_FIXTURE_SOURCE = `'use strict';
const fs = require('node:fs');
const { parentPort } = require('node:worker_threads');
if (process.env.ASHFOX_TEST_SPAWN_LOG) fs.appendFileSync(process.env.ASHFOX_TEST_SPAWN_LOG, 'spawn\\n');
parentPort.on('message', ({ id, payload }) => {
  if (payload.kind === 'ok') setTimeout(() => parentPort.postMessage({ id, ok: true, value: payload.value }), payload.delayMs ?? 0);
  else if (payload.kind === 'fail') {
    const d = { code: 'build.fixture', file: '.ashfoxworkspace', message: payload.message };
    setTimeout(() => parentPort.postMessage({ id, ok: false, ...d, exitCode: 1, diagnostics: [d] }), payload.delayMs ?? 0);
  } else if (payload.kind === 'throw') setImmediate(() => { throw new Error(payload.message); });
  else if (payload.kind === 'exit') setImmediate(() => process.exit(payload.code));
});
`;

const unexpectedLocal = (): never => {
  throw new Error('Expected worker pool execution, not runLocal fallback');
};
const withTimeout = async <T>(promise: Promise<T>, label: string, ms = 5_000): Promise<T> => {
  let timer: NodeJS.Timeout | undefined;
  try {
    return await Promise.race([
      promise,
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error(`Timed out waiting for ${label}`)), ms);
      }),
    ]);
  } finally {
    if (timer) clearTimeout(timer);
  }
};
const settleAll = <T>(promises: readonly Promise<T>[], label: string) =>
  withTimeout(Promise.allSettled(promises), label);
const assertRejected = (result: PromiseSettledResult<unknown>, code: string, part?: string) => {
  assert.equal(result.status, 'rejected', `expected rejected (${code})`);
  assert.ok(result.reason instanceof BuildFailure);
  assert.equal(result.reason.code, code);
  if (part) assert.ok(result.reason.message.includes(part), result.reason.message);
};
const HANG_PAIR: readonly FixtureTask[] = [{ kind: 'hang' }, { kind: 'hang' }];
const runBatch = (pool: WorkerPoolHandle, tasks: readonly FixtureTask[], signal?: AbortSignal) =>
  pool.run<FixtureTask, string>(tasks, unexpectedLocal, signal);
const withPool = async <T>(workerPath: string, fn: (pool: WorkerPoolHandle) => Promise<T>) => {
  const pool = createWorkerPool(workerPath, 4, undefined, 2, true);
  try {
    return await fn(pool);
  } finally {
    await pool.close();
  }
};

const testStartupFailure = async (workerPath: string, phase: 'construction' | 'listener') => {
  const startupError = new Error(`fixture worker ${phase} failure`);
  const OriginalWorker = workerThreads.Worker;
  const created: Worker[] = [];
  let attempts = 0;
  workerThreads.Worker = class extends OriginalWorker {
    constructor(...args: ConstructorParameters<typeof Worker>) {
      attempts += 1;
      if (attempts === 2 && phase === 'construction') throw startupError;
      super(...args);
      created.push(this);
      if (attempts === 2 && phase === 'listener')
        mock.method(
          this,
          'on',
          () => {
            throw startupError;
          },
          { times: 1 },
        );
    }
  };
  const cpu = os.cpus()[0]!;
  const cpuMock = mock.method(os, 'cpus', () => [cpu, cpu, cpu]);
  const prevJobs = process.env.ASHFOX_JOBS;
  process.env.ASHFOX_JOBS = '3';
  const pool = createWorkerPool(workerPath, 3, undefined, 3, true);
  const ctrl = new AbortController();
  try {
    const results = await settleAll(
      [runBatch(pool, [{ kind: 'hang' }], ctrl.signal), runBatch(pool, [{ kind: 'hang' }])],
      'startup failure',
    );
    for (const r of results) assert.ok(r.status === 'rejected' && r.reason === startupError);
    assert.equal(attempts, 2);
    for (const w of created) {
      assert.equal(w.threadId, -1);
      for (const ev of ['message', 'error', 'exit'])
        assert.equal(getEventListeners(w, ev).length, 0);
    }
    assert.equal(getEventListeners(ctrl.signal, 'abort').length, 0);
    const close = pool.close();
    assert.equal(pool.close(), close);
    await withTimeout(close, 'close after startup failure');
  } finally {
    workerThreads.Worker = OriginalWorker;
    cpuMock.mock.restore();
    process.env.ASHFOX_JOBS = prevJobs ?? '2';
    await pool.close();
    await Promise.allSettled(created.map((w) => w.terminate()));
  }
};

const plannedSound = (shared: boolean): PlannedEntry => {
  const sourcePath = 'tone.ashfox';
  const source = `ashfox 1
sound tone {
  profile = ui; duration = 0.5s; seed = 123;
  voice tone : osc { waveform = sine; pitch = 440hz; gain { env = ad; attack = 10ms; peak = 0.5; } }
  seq s { step n { voice = tone; at = 0s; duration = 480ms; vary_gain = 70%..100%; } }
  variants { base = 42; alternate = 43; }
  master { ${shared ? 'target = -20lufs;' : 'gain = -6db;'} peak = -3db; limit = true; }
}`;
  const file = { path: sourcePath, source };
  const entry = { packageName: 'demo', entryName: 'tone' };
  return {
    key: entrySelectorKey(entry),
    kind: 'sound',
    entry,
    sourcePath,
    closurePaths: [sourcePath],
    files: [file],
    subConfigJson: '',
    closureHash: '',
    targets: [],
    preparedSound: prepareNodeSound(new Map([[sourcePath, file]]), sourcePath, 'tone'),
  };
};

const runTests = async (): Promise<void> => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ashfox-workerpool-'));
  const workerPath = path.join(tmpDir, 'fixture-worker.cjs');
  const spawnLogPath = path.join(tmpDir, 'spawns.log');
  fs.writeFileSync(workerPath, WORKER_FIXTURE_SOURCE, 'utf8');
  const prevJobs = process.env.ASHFOX_JOBS;
  process.env.ASHFOX_JOBS = '2';
  try {
    await testStartupFailure(workerPath, 'construction');
    await testStartupFailure(workerPath, 'listener');

    // Concurrent ordering
    await withPool(workerPath, async (pool) => {
      const ctrl = new AbortController();
      const [a, b] = await withTimeout(
        Promise.all([
          runBatch(
            pool,
            [
              { kind: 'ok', value: 'a0', delayMs: 25 },
              { kind: 'ok', value: 'a1' },
            ],
            ctrl.signal,
          ),
          runBatch(pool, [
            { kind: 'ok', value: 'b0', delayMs: 15 },
            { kind: 'ok', value: 'b1' },
          ]),
        ]),
        'concurrent ordering',
      );
      assert.deepEqual(a, ['a0', 'a1']);
      assert.deepEqual(b, ['b0', 'b1']);
      assert.equal(getEventListeners(ctrl.signal, 'abort').length, 0);
    });

    // Sibling settlement on task failure, throw, and exit
    for (const [task, code, part] of [
      [
        { kind: 'fail', message: 'fixture failure', delayMs: 15 },
        'build.fixture',
        'fixture failure',
      ],
      [{ kind: 'exit', code: 7 }, 'build.worker', '(7)'],
    ] as const) {
      await withPool(workerPath, async (pool) => {
        const ctrl = new AbortController();
        const [a, b] = await settleAll(
          [runBatch(pool, [task, { kind: 'hang' }], ctrl.signal), runBatch(pool, HANG_PAIR)],
          code,
        );
        assertRejected(a!, code, part);
        assertRejected(b!, code, part);
        assert.equal(getEventListeners(ctrl.signal, 'abort').length, 0);
      });
    }
    await withPool(workerPath, async (pool) => {
      const [a, b] = await settleAll(
        [
          runBatch(pool, [{ kind: 'throw', message: 'worker boom' }, { kind: 'hang' }]),
          runBatch(pool, HANG_PAIR),
        ],
        'worker throw',
      );
      assert.ok(a!.status === 'rejected' && String(a!.reason).includes('worker boom'));
      assert.ok(b!.status === 'rejected' && String(b!.reason).includes('worker boom'));
    });

    // Per-batch abort settles siblings
    await withPool(workerPath, async (pool) => {
      const ctrlA = new AbortController();
      const ctrlB = new AbortController();
      const pending = settleAll(
        [runBatch(pool, HANG_PAIR, ctrlA.signal), runBatch(pool, HANG_PAIR, ctrlB.signal)],
        'abort',
      );
      assert.equal(getEventListeners(ctrlA.signal, 'abort').length, 1);
      ctrlA.abort();
      const [a, b] = await pending;
      assertRejected(a!, 'build.cancelled');
      assertRejected(b!, 'build.cancelled');
      assert.equal(getEventListeners(ctrlA.signal, 'abort').length, 0);
      assert.equal(getEventListeners(ctrlB.signal, 'abort').length, 0);
    });

    // Explicit close settles pending; submit after close rejects without spawning
    const closing = createWorkerPool(workerPath, 4, undefined, 2, true);
    const pendingClose = settleAll(
      [runBatch(closing, HANG_PAIR), runBatch(closing, HANG_PAIR)],
      'close',
    );
    await withTimeout(closing.close(), 'close');
    for (const r of await pendingClose) assertRejected(r, 'build.worker', 'closed');

    process.env.ASHFOX_TEST_SPAWN_LOG = spawnLogPath;
    const closed = createWorkerPool(workerPath, 4, undefined, 2, true);
    await withTimeout(closed.close(), 'empty close');
    for (const r of await settleAll(
      [runBatch(closed, [{ kind: 'ok', value: 'x' }]), runBatch(closed, [])],
      'after close',
    )) {
      assertRejected(r, 'build.worker', 'closed');
    }
    assert.equal(fs.existsSync(spawnLogPath), false);
    delete process.env.ASHFOX_TEST_SPAWN_LOG;

    // Sound worker offload parity + cancellation
    const soundPool = createWorkerPool(
      loadDomainBuildExecutor('sound').workerModulePath,
      2,
      undefined,
      undefined,
      true,
    );
    try {
      for (const entry of [plannedSound(false), plannedSound(true)]) {
        const expected = compileSoundRecipe(entry.preparedSound!.resolvedRecipe, entry.sourcePath);
        const sounds = [...(await compileUncachedSounds([entry], soundPool)).values()][0]!;
        assert.deepEqual(
          sounds.map((s) => [
            s.variant,
            Buffer.compare(s.wav, expected.find((e) => e.variant === s.variant)!.wav),
          ]),
          expected.map((e) => [e.variant, 0]),
        );
      }
    } finally {
      await soundPool.close();
    }
    const cancelPool = createWorkerPool(workerPath, 1, undefined, undefined, true);
    const ctrl = new AbortController();
    try {
      const p = compileUncachedSounds([plannedSound(true)], cancelPool, ctrl.signal);
      setImmediate(() => ctrl.abort());
      await assert.rejects(withTimeout(p, 'sound cancel'), {
        code: 'build.cancelled',
        exitCode: 130,
      });
      assert.equal(getEventListeners(ctrl.signal, 'abort').length, 0);
    } finally {
      await cancelPool.close();
    }
  } finally {
    if (prevJobs === undefined) delete process.env.ASHFOX_JOBS;
    else process.env.ASHFOX_JOBS = prevJobs;
    delete process.env.ASHFOX_TEST_SPAWN_LOG;
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
};

runTests()
  .then(() => console.log('workerpool lifecycle tests ok'))
  .catch((error) => {
    console.error(error);
    process.exitCode = 1;
  });
