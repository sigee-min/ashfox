import * as os from 'node:os';
import * as path from 'node:path';
import { setImmediate as yieldToEventLoop } from 'node:timers/promises';
import { Worker, isMainThread, workerData, type Transferable } from 'node:worker_threads';
import { BuildFailure } from '../bundle/contract';
import { fromFailureMessage, type FailureMessage } from '../bundle/failure';

interface PoolReply<O> extends Partial<FailureMessage> {
  readonly id: number;
  readonly ok: boolean;
  readonly value?: O;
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
  ) => Promise<O[]>;
  readonly close: () => Promise<void>;
}

const tsBundleCache = new Map<string, string>();
let registeredWorkerPath: string | null = null;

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
    const esbuildName = 'esbuild';
    const esbuild = require(esbuildName) as {
      buildSync: (opts: {
        entryPoints: string[];
        bundle: boolean;
        platform: string;
        target: string;
        format: string;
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
      workerData: { ashfoxPoolWorker: true },
      resourceLimits: { maxOldGenerationSizeMb: 512 },
    });
  }
  const compiled = tryCompileTsWorkerBundle(workerModulePath);
  if (compiled) {
    return new Worker(compiled, {
      eval: true,
      workerData: { ashfoxPoolWorker: true, ashfoxPoolEval: true, workerModulePath },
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
    "require(require('node:worker_threads').workerData.workerModule);",
  ].join('\n');
  return new Worker(bootstrap, {
    eval: true,
    workerData: { ashfoxPoolWorker: true, workerModule: workerModulePath },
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
  nextIndex: number;
  completed: number;
  settled: boolean;
  readonly finish: (error?: Error) => void;
}

interface InFlightSlot {
  readonly batch: BatchState;
  readonly index: number;
}

interface PoolContext {
  readonly workerModulePath: string;
  workers: Worker[] | null;
  idleWorkers: Worker[];
  readonly pendingBatches: BatchState[];
  readonly inFlight: Map<number, InFlightSlot>;
  closed: boolean;
  nextBatchOffset: number;
}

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
  while (!ctx.closed && ctx.idleWorkers.length > 0) {
    const batch = nextReadyBatch(ctx);
    if (!batch) break;
    const worker = ctx.idleWorkers.pop()!;
    const idx = batch.nextIndex++;
    const id = batch.offset + idx;
    ctx.inFlight.set(id, { batch, index: idx });
    postTaskToWorker(worker, id, batch.tasks[idx], batch.getTransferables);
  }
};

const failActiveBatches = (ctx: PoolContext, error: Error): void => {
  for (const batch of [...ctx.pendingBatches]) {
    batch.finish(error);
  }
};

const handlePoolReply = (ctx: PoolContext, worker: Worker, reply: PoolReply<unknown>): void => {
  const slot = ctx.inFlight.get(reply.id);
  ctx.inFlight.delete(reply.id);
  if (!ctx.closed) ctx.idleWorkers.push(worker);
  if (!slot || slot.batch.settled) {
    drainPoolQueue(ctx);
    return;
  }
  const { batch, index } = slot;
  if (!reply.ok) {
    batch.finish(fromFailureMessage(reply, 'Worker task failed'));
    return;
  }
  batch.results[index] = reply.value;
  batch.completed += 1;
  if (batch.completed === batch.tasks.length) batch.finish();
  drainPoolQueue(ctx);
};

const ensurePoolWorkers = (ctx: PoolContext, count: number): Worker[] => {
  if (ctx.workers) return ctx.workers;
  ctx.workers = Array.from({ length: count }, () => {
    const worker = createPoolWorker(ctx.workerModulePath);
    worker.on('message', (reply: PoolReply<unknown>) => handlePoolReply(ctx, worker, reply));
    worker.once('error', (error) => failActiveBatches(ctx, error));
    worker.once('exit', (code) => {
      if (!ctx.closed) {
        failActiveBatches(ctx, new BuildFailure('build.worker', `Pool worker exited (${code})`, 3));
      }
    });
    ctx.idleWorkers.push(worker);
    return worker;
  });
  return ctx.workers;
};

const closePoolContext = async (ctx: PoolContext): Promise<void> => {
  ctx.closed = true;
  ctx.idleWorkers = [];
  ctx.inFlight.clear();
  const list = ctx.workers;
  ctx.workers = null;
  if (list && list.length > 0) await Promise.allSettled(list.map((w) => w.terminate()));
};

const runPoolBatch = <I, O>(
  ctx: PoolContext,
  tasks: readonly I[],
  signal?: AbortSignal,
  getTransferables?: (task: I) => readonly Transferable[],
): Promise<O[]> => {
  const batchOffset = ctx.nextBatchOffset;
  ctx.nextBatchOffset += tasks.length;
  return new Promise<O[]>((resolve, reject) => {
    const results = new Array<O>(tasks.length);
    const removeBatch = (): void => {
      const pos = ctx.pendingBatches.indexOf(batch);
      if (pos >= 0) ctx.pendingBatches.splice(pos, 1);
    };
    const onAbort = (): void => {
      batch.finish(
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
      nextIndex: 0,
      completed: 0,
      settled: false,
      finish: (error?: Error) => {
        if (batch.settled) return;
        batch.settled = true;
        removeBatch();
        signal?.removeEventListener('abort', onAbort);
        if (error) void closePoolContext(ctx).then(() => reject(error));
        else resolve(results);
      },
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
    pendingBatches: [],
    inFlight: new Map(),
    closed: false,
    nextBatchOffset: 0,
  };
  return {
    run: async <I, O>(
      tasks: readonly I[],
      runLocal: (task: I) => Promise<O> | O,
      runSignal?: AbortSignal,
      getTransferables?: (task: I) => readonly Transferable[],
    ): Promise<O[]> => {
      const sig = runSignal ?? signal;
      assertNotAborted(sig);
      if (tasks.length === 0) return [];
      const effectiveTaskCount = Math.max(
        tasks.length,
        maxTaskCount,
        allowSingleTaskWorker ? 2 : 0,
      );
      const desired = resolveWorkerCount(effectiveTaskCount);
      const count = maxWorkers !== undefined ? Math.min(desired, Math.max(1, maxWorkers)) : desired;
      // An offloading pool (the dev server) keeps one worker even at ASHFOX_JOBS=1, so
      // compilation never blocks the caller's event loop.
      if (!allowSingleTaskWorker && (tasks.length <= 1 || count <= 1)) {
        return runSequential(tasks, runLocal, sig);
      }
      ensurePoolWorkers(ctx, Math.min(count, Math.max(tasks.length, maxTaskCount)));
      return runPoolBatch<I, O>(ctx, tasks, sig, getTransferables);
    },
    close: () => closePoolContext(ctx),
  };
};
