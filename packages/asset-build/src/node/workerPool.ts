import { createRequire } from 'node:module';
import * as os from 'node:os';
import * as path from 'node:path';
import { setImmediate as yieldToEventLoop } from 'node:timers/promises';
import {
  Worker,
  isMainThread,
  isMarkedAsUntransferable,
  workerData,
  type Transferable,
} from 'node:worker_threads';
import { BuildFailure } from '../bundle/contract';
import { fromFailureMessage, type FailureMessage } from '../bundle/failure';

export type WorkerEventEmitter = (event: string, value: unknown) => void;

interface PoolReply<O> extends Partial<FailureMessage> {
  readonly id: number;
  readonly ok?: boolean;
  readonly value?: O;
  readonly event?: string;
}

interface PoolMessage<I> {
  readonly id: number;
  readonly payload: I;
}

export interface WorkerPoolHandle {
  readonly run: <I, O>(
    tasks: readonly I[],
    runLocal: (task: I) => Promise<O> | O,
    signal?: AbortSignal,
    getTransferables?: (task: I) => readonly Transferable[],
    onEvent?: WorkerEventEmitter,
  ) => Promise<O[]>;
  readonly close: () => Promise<void>;
  readonly readPeakWorkers: () => number;
  readonly resetPeakWorkers: () => void;
}

/**
 * Collect handoffs from disposable reply views; producers mark retained buffers as untransferable.
 * Repeated whole views share one handoff, and a partial view vetoes the entire backing store.
 */
export const collectOwnedTransfers = (views: Iterable<Uint8Array>): ArrayBuffer[] => {
  const candidates = new Set<ArrayBuffer>();
  const borrowed = new Set<ArrayBuffer>();
  for (const view of views) {
    const buffer = view.buffer;
    if (
      !(buffer instanceof ArrayBuffer) ||
      buffer.byteLength === 0 ||
      isMarkedAsUntransferable(buffer)
    )
      continue;
    if (view.byteOffset !== 0 || view.byteLength !== buffer.byteLength) {
      candidates.delete(buffer);
      borrowed.add(buffer);
    } else if (!borrowed.has(buffer)) {
      candidates.add(buffer);
    }
  }
  return [...candidates];
};

const tsBundleCache = new Map<string, string>();
let registeredWorkerPath: string | null = null;

// Shared cross-thread slot budget: [activeWorkers, maxWorkers, peakActiveWorkers].
const SLOT_ACTIVE = 0;
const SLOT_LIMIT = 1;
const SLOT_PEAK = 2;

const isNestedPoolWorker = (): boolean =>
  !isMainThread &&
  typeof workerData === 'object' &&
  workerData !== null &&
  (workerData as { ashfoxPoolWorker?: unknown }).ashfoxPoolWorker === true;

const createInitialSlotBuffer = (): SharedArrayBuffer => {
  if (
    !isMainThread &&
    typeof workerData === 'object' &&
    workerData !== null &&
    (workerData as { slotBuffer?: unknown }).slotBuffer instanceof SharedArrayBuffer
  ) {
    return (workerData as { slotBuffer: SharedArrayBuffer }).slotBuffer;
  }
  const buffer = new SharedArrayBuffer(Int32Array.BYTES_PER_ELEMENT * 3);
  const view = new Int32Array(buffer);
  Atomics.store(view, SLOT_LIMIT, Math.max(1, os.cpus().length));
  return buffer;
};

const slotBuffer = createInitialSlotBuffer();
const slotView = new Int32Array(slotBuffer);

const recordPeakSlots = (value: number): void => {
  let prev = Atomics.load(slotView, SLOT_PEAK);
  while (value > prev) {
    const observed = Atomics.compareExchange(slotView, SLOT_PEAK, prev, value);
    if (observed === prev) break;
    prev = observed;
  }
};

const acquireWorkerSlots = (desired: number, limit: number): number => {
  if (desired <= 0) return 0;
  const nested = isNestedPoolWorker();
  if (!nested) Atomics.store(slotView, SLOT_LIMIT, Math.max(1, limit));
  const sharedLimit = Atomics.load(slotView, SLOT_LIMIT);
  const effectiveLimit = Math.max(1, nested ? Math.min(limit, sharedLimit) : limit);
  while (true) {
    const current = Atomics.load(slotView, SLOT_ACTIVE);
    const free = effectiveLimit - current;
    if (free <= 0) return 0;
    const grant = Math.min(desired, free);
    const next = current + grant;
    if (Atomics.compareExchange(slotView, SLOT_ACTIVE, current, next) === current) {
      recordPeakSlots(next);
      return grant;
    }
  }
};

const releaseWorkerSlots = (count: number): void => {
  if (count > 0) Atomics.sub(slotView, SLOT_ACTIVE, count);
};

const readPeakWorkerCount = (): number => Atomics.load(slotView, SLOT_PEAK);

const resetPeakWorkerCount = (): void => {
  Atomics.store(slotView, SLOT_PEAK, Atomics.load(slotView, SLOT_ACTIVE));
};

export const registerPoolWorkerPath = (workerPath: string): void => {
  if (workerPath === '[worker eval]') return;
  registeredWorkerPath = workerPath;
};

export const getPoolWorkerPath = (): string => {
  if (registeredWorkerPath) return registeredWorkerPath;
  if (
    !isMainThread &&
    typeof workerData === 'object' &&
    workerData !== null &&
    typeof (workerData as { workerModulePath?: unknown }).workerModulePath === 'string'
  ) {
    return (workerData as { workerModulePath: string }).workerModulePath;
  }
  return path.join(
    __dirname,
    path.extname(__filename) === '.ts' ? 'workerTask.ts' : 'workerTask.js',
  );
};

export const resolveWorkerCount = (taskCount: number): number => {
  if (taskCount <= 1) return 1;
  const cpuLimit = Math.max(1, os.cpus().length);
  const rawJobs = process.env.ASHFOX_JOBS;
  if (rawJobs === '1') return 1;
  const parsed = rawJobs ? Number.parseInt(rawJobs, 10) : Number.NaN;
  const maxWorkers = Number.isInteger(parsed) && parsed > 0 ? Math.min(parsed, cpuLimit) : cpuLimit;
  return Math.max(1, Math.min(taskCount, maxWorkers));
};

const tryCompileTsWorkerBundle = (workerModulePath: string): string | null => {
  const cached = tsBundleCache.get(workerModulePath);
  if (cached !== undefined) return cached;
  try {
    const esbuild = createRequire(__filename)('esbuild') as {
      buildSync: (opts: {
        entryPoints: string[];
        bundle: boolean;
        platform: string;
        target: string;
        format: string;
        packages?: string;
        write: boolean;
        loader?: Readonly<Record<string, string>>;
        define?: Readonly<Record<string, string>>;
      }) => { outputFiles: { text: string }[] };
    };
    const sdkLib = (globalThis as { ASHFOX_SDK_LIBRARY?: unknown }).ASHFOX_SDK_LIBRARY;
    const result = esbuild.buildSync({
      entryPoints: [workerModulePath],
      bundle: true,
      platform: 'node',
      target: 'node24',
      format: 'cjs',
      packages: 'external',
      write: false,
      loader: {
        '.glsl': 'text',
        '.shader': 'text',
        '.gdshader': 'text',
        '.cs': 'text',
        '.gd': 'text',
      },
      ...(sdkLib ? { define: { ASHFOX_SDK_LIBRARY: JSON.stringify(sdkLib) } } : {}),
    });
    const code = result.outputFiles[0]?.text ?? null;
    if (code) tsBundleCache.set(workerModulePath, code);
    return code;
  } catch {
    return null;
  }
};

const createPoolWorker = (workerModulePath: string): Worker => {
  if (!workerModulePath.endsWith('.ts')) {
    return new Worker(workerModulePath, {
      workerData: { ashfoxPoolWorker: true, slotBuffer },
      resourceLimits: { maxOldGenerationSizeMb: 512 },
    });
  }
  const compiled = tryCompileTsWorkerBundle(workerModulePath);
  if (compiled) {
    // Keep generated CommonJS variables out of the eval worker's global scope,
    // and resolve external packages relative to workerModulePath instead of cwd.
    const bootstrap = `(function (require) {\n${compiled}\nmodule.exports.startPoolWorker();\n})(require('node:module').createRequire(${JSON.stringify(workerModulePath)}));`;
    return new Worker(bootstrap, {
      eval: true,
      workerData: { ashfoxPoolWorker: true, workerModulePath, slotBuffer },
      resourceLimits: { maxOldGenerationSizeMb: 512 },
    });
  }
  const bootstrap = [
    "const nodeFs = require('node:fs');",
    "for (const ext of ['.glsl', '.shader', '.gdshader', '.cs', '.gd']) {",
    "  if (!require.extensions[ext]) require.extensions[ext] = (m, f) => { m.exports = nodeFs.readFileSync(f, 'utf8').replace(/\\r\\n/g, '\\n'); };",
    '}',
    "require('ts-node').register({",
    '  transpileOnly: true,',
    '  skipProject: true,',
    "  compilerOptions: { module: 'CommonJS', moduleResolution: 'Node', esModuleInterop: true, target: 'ES2022' },",
    '});',
    "require(require('node:worker_threads').workerData.workerModulePath).startPoolWorker();",
  ].join('\n');
  return new Worker(bootstrap, {
    eval: true,
    workerData: { ashfoxPoolWorker: true, workerModulePath, slotBuffer },
    resourceLimits: { maxOldGenerationSizeMb: 512 },
  });
};

export const assertNotAborted = (
  signal?: AbortSignal,
  message = 'Compilation cancelled; previous output retained',
): void => {
  if (signal?.aborted) {
    throw new BuildFailure('build.cancelled', message, 130);
  }
};

const runSequential = async <I, O>(
  tasks: readonly I[],
  runLocal: (task: I) => Promise<O> | O,
  signal?: AbortSignal,
): Promise<O[]> => {
  // In-thread tasks never yield to the event loop, so a pending SIGINT/SIGTERM
  // cannot run its abort listener; yield before each check so it is observed.
  const checkpoint = async (): Promise<void> => {
    if (signal) await yieldToEventLoop();
    assertNotAborted(signal);
  };
  const results: O[] = [];
  for (const task of tasks) {
    await checkpoint();
    results.push(await runLocal(task));
  }
  await checkpoint();
  return results;
};

interface BatchState {
  readonly tasks: readonly unknown[];
  readonly results: unknown[];
  readonly offset: number;
  readonly getTransferables?: (task: unknown) => readonly Transferable[];
  readonly onEvent?: WorkerEventEmitter;
  nextIndex: number;
  completed: number;
  settled: boolean;
  readonly resolve: () => void;
  readonly reject: (error: unknown) => void;
  readonly cleanup: () => void;
}

interface InFlightSlot {
  readonly batch: BatchState;
  readonly index: number;
}

interface PoolContext {
  readonly workerModulePath: string;
  workers: Worker[] | null;
  idleWorkers: Worker[];
  acquiredSlots: number;
  readonly pendingBatches: BatchState[];
  readonly inFlight: Map<number, InFlightSlot>;
  closure: {
    readonly reason: unknown;
    readonly completion: Promise<void>;
  } | null;
  nextBatchOffset: number;
}

const createPoolClosedError = (): BuildFailure =>
  new BuildFailure('build.worker', 'Worker pool closed', 3);

const postTaskToWorker = (
  worker: Worker,
  id: number,
  payload: unknown,
  getTransferables?: (task: unknown) => readonly Transferable[],
): void => {
  const msg: PoolMessage<unknown> = { id, payload };
  const transfers = getTransferables ? getTransferables(payload) : undefined;
  if (transfers && transfers.length > 0) worker.postMessage(msg, [...transfers]);
  else worker.postMessage(msg);
};

const nextReadyBatch = (ctx: PoolContext): BatchState | null => {
  for (const batch of ctx.pendingBatches) {
    if (!batch.settled && batch.nextIndex < batch.tasks.length) return batch;
  }
  return null;
};

const drainPoolQueue = (ctx: PoolContext): void => {
  while (!ctx.closure && ctx.idleWorkers.length > 0) {
    const batch = nextReadyBatch(ctx);
    if (!batch) break;
    const worker = ctx.idleWorkers.pop()!;
    const idx = batch.nextIndex++;
    const id = batch.offset + idx;
    ctx.inFlight.set(id, { batch, index: idx });
    postTaskToWorker(worker, id, batch.tasks[idx], batch.getTransferables);
  }
};

const detachBatch = (ctx: PoolContext, batch: BatchState): boolean => {
  if (batch.settled) return false;
  batch.settled = true;
  const pos = ctx.pendingBatches.indexOf(batch);
  if (pos >= 0) ctx.pendingBatches.splice(pos, 1);
  batch.cleanup();
  return true;
};

const closePoolContext = (ctx: PoolContext, reason: unknown): Promise<void> => {
  if (ctx.closure) return ctx.closure.completion;
  ctx.idleWorkers = [];
  ctx.inFlight.clear();
  const batches = ctx.pendingBatches.splice(0, ctx.pendingBatches.length);
  const toReject: BatchState[] = [];
  for (const batch of batches) {
    if (!batch.settled) {
      batch.settled = true;
      batch.cleanup();
      toReject.push(batch);
    }
  }
  const list = ctx.workers;
  ctx.workers = null;
  const releasedSlots = ctx.acquiredSlots;
  ctx.acquiredSlots = 0;
  // Publish the closure and its reason before termination can emit worker events.
  const completion = Promise.resolve().then(async () => {
    try {
      if (list) await Promise.allSettled(list.map(async (worker) => worker.terminate()));
    } finally {
      releaseWorkerSlots(releasedSlots);
    }
    for (const batch of toReject) batch.reject(reason);
  });
  ctx.closure = { reason, completion };
  return completion;
};

const handlePoolReply = (ctx: PoolContext, worker: Worker, reply: PoolReply<unknown>): void => {
  const slot = ctx.inFlight.get(reply.id);
  if (reply.event !== undefined) {
    if (slot && !slot.batch.settled && slot.batch.onEvent) {
      try {
        slot.batch.onEvent(reply.event, reply.value);
      } catch (error) {
        void closePoolContext(ctx, error);
      }
    }
    return;
  }
  ctx.inFlight.delete(reply.id);
  if (!ctx.closure) ctx.idleWorkers.push(worker);
  if (!slot || slot.batch.settled) {
    drainPoolQueue(ctx);
    return;
  }
  const { batch, index } = slot;
  if (!reply.ok) {
    void closePoolContext(ctx, fromFailureMessage(reply, 'Worker task failed'));
    return;
  }
  batch.results[index] = reply.value;
  batch.completed += 1;
  if (batch.completed === batch.tasks.length && detachBatch(ctx, batch)) batch.resolve();
  drainPoolQueue(ctx);
};

const ensurePoolWorkers = (ctx: PoolContext, targetCount: number, globalLimit: number): number => {
  const currentCount = ctx.workers?.length ?? 0;
  const needed = targetCount - currentCount;
  if (needed <= 0) return currentCount;
  const granted = acquireWorkerSlots(needed, globalLimit);
  if (granted <= 0) return currentCount;
  ctx.acquiredSlots += granted;
  const list = ctx.workers ?? (ctx.workers = []);
  for (let index = 0; index < granted; index += 1) {
    const worker = createPoolWorker(ctx.workerModulePath);
    list.push(worker);
    worker.on('message', (reply: PoolReply<unknown>) => handlePoolReply(ctx, worker, reply));
    worker.once('error', (error) => {
      void closePoolContext(ctx, error);
    });
    worker.once('exit', (code) => {
      if (!ctx.closure) {
        void closePoolContext(
          ctx,
          new BuildFailure('build.worker', `Pool worker exited (${code})`, 3),
        );
      }
    });
    ctx.idleWorkers.push(worker);
  }
  return list.length;
};

const runPoolBatch = <I, O>(
  ctx: PoolContext,
  tasks: readonly I[],
  signal?: AbortSignal,
  getTransferables?: (task: I) => readonly Transferable[],
  onEvent?: WorkerEventEmitter,
): Promise<O[]> => {
  const batchOffset = ctx.nextBatchOffset;
  ctx.nextBatchOffset += tasks.length;
  return new Promise<O[]>((resolve, reject) => {
    const results = new Array<O>(tasks.length);
    const onAbort = (): void => {
      void closePoolContext(
        ctx,
        new BuildFailure('build.cancelled', 'Compilation cancelled; previous output retained', 130),
      );
    };
    const batch: BatchState = {
      tasks,
      results,
      offset: batchOffset,
      getTransferables: getTransferables
        ? (task: unknown) => getTransferables(task as I)
        : undefined,
      onEvent,
      nextIndex: 0,
      completed: 0,
      settled: false,
      resolve: () => resolve(results),
      reject,
      cleanup: () => signal?.removeEventListener('abort', onAbort),
    };
    ctx.pendingBatches.push(batch);
    signal?.addEventListener('abort', onAbort, { once: true });
    drainPoolQueue(ctx);
  });
};

export const createWorkerPool = (
  workerModulePath: string,
  maxTaskCount: number,
  signal?: AbortSignal,
  maxWorkers?: number,
  allowSingleTaskWorker = false,
): WorkerPoolHandle => {
  const ctx: PoolContext = {
    workerModulePath,
    workers: null,
    idleWorkers: [],
    acquiredSlots: 0,
    pendingBatches: [],
    inFlight: new Map(),
    closure: null,
    nextBatchOffset: 0,
  };
  return {
    run: async <I, O>(
      tasks: readonly I[],
      runLocal: (task: I) => Promise<O> | O,
      runSignal?: AbortSignal,
      getTransferables?: (task: I) => readonly Transferable[],
      onEvent?: WorkerEventEmitter,
    ): Promise<O[]> => {
      const sig = runSignal ?? signal;
      assertNotAborted(sig);
      if (ctx.closure) {
        await ctx.closure.completion;
        throw ctx.closure.reason;
      }
      if (tasks.length === 0) return [];
      const effectiveTaskCount = Math.max(
        tasks.length,
        maxTaskCount,
        allowSingleTaskWorker ? 2 : 0,
      );
      const rawLimit = resolveWorkerCount(Number.MAX_SAFE_INTEGER);
      const globalLimit =
        maxWorkers !== undefined ? Math.min(rawLimit, Math.max(1, maxWorkers)) : rawLimit;
      const desired = Math.min(resolveWorkerCount(effectiveTaskCount), globalLimit);
      // An offloading pool (the dev server) keeps one worker even at ASHFOX_JOBS=1, so
      // compilation never blocks the caller's event loop.
      if (
        !allowSingleTaskWorker &&
        (desired <= 1 || (tasks.length <= 1 && maxTaskCount <= 1 && !ctx.workers))
      ) {
        return runSequential(tasks, runLocal, sig);
      }
      let active: number;
      try {
        active = ensurePoolWorkers(ctx, desired, globalLimit);
      } catch (error) {
        await closePoolContext(ctx, error);
        throw error;
      }
      if (active === 0) {
        return runSequential(tasks, runLocal, sig);
      }
      return runPoolBatch<I, O>(ctx, tasks, sig, getTransferables, onEvent);
    },
    close: () => closePoolContext(ctx, createPoolClosedError()),
    readPeakWorkers: readPeakWorkerCount,
    resetPeakWorkers: resetPeakWorkerCount,
  };
};
