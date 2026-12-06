import { isMainThread, workerData, type Transferable } from 'node:worker_threads';
import {
  assembleWorldGltfBundle,
  buildDeclaredCanopyGlb,
  buildWorldGltfBundle,
  buildWorldHorizonGlb,
  waitForMeshoptEncoder,
  type AshfoxSettingsOverride,
  type WorldChunkArtifact,
  type WorldGltfBundle,
  type WorldProduct,
} from '@ashfox/engine-core';
import { createWorkerPool, getPoolWorkerPath, resolveWorkerCount } from './workerPool';
import {
  packWorldBuffer,
  runBuildWorldChunkTask,
  type BuildWorldChunkInput,
  type BuildWorldChunkOutput,
} from './worldShared';

interface WorldParallelOptions {
  readonly signal?: AbortSignal;
  readonly useSharedArrayBuffer?: boolean;
  readonly singleThreaded?: boolean;
  readonly settings?: AshfoxSettingsOverride;
  readonly maxWorkers?: number;
}

const MIN_PARALLEL_CHUNKS = 4;
let nextWorldKeyId = 0;

const isNestedPoolWorker = (): boolean =>
  !isMainThread &&
  typeof workerData === 'object' &&
  workerData !== null &&
  (workerData as { ashfoxPoolWorker?: unknown }).ashfoxPoolWorker === true;

const createChunkTasks = (
  product: WorldProduct,
  useShared: boolean,
  settings?: AshfoxSettingsOverride,
): readonly BuildWorldChunkInput[] => {
  const worldKey = `${process.pid}-${++nextWorldKeyId}-${product.id}`;
  const { buffer, layout } = packWorldBuffer(product, useShared);
  const { chunksPerAxis } = product.heightfield;
  const tasks: BuildWorldChunkInput[] = [];
  for (let cz = 0; cz < chunksPerAxis; cz += 1) {
    for (let cx = 0; cx < chunksPerAxis; cx += 1) {
      tasks.push({
        kind: 'build-world-chunk',
        worldKey,
        buffer: useShared ? buffer : (buffer as ArrayBuffer).slice(0),
        layout,
        cx,
        cz,
        ...(settings ? { settings } : {}),
      });
    }
  }
  return tasks;
};

const chunkTransferables = (task: BuildWorldChunkInput): readonly Transferable[] =>
  task.buffer instanceof ArrayBuffer ? [task.buffer] : [];

/**
 * Compiles world terrain chunks in parallel across CPU cores via `SharedArrayBuffer`
 * (with zero-copy `Transferable` fallback) when the world has >= 4 chunks, sorting
 * and assembling outputs in canonical `(cz, cx)` order for exact SHA-256 parity.
 */
export const compileWorldBundleParallel = async (
  product: WorldProduct,
  options?: WorldParallelOptions,
): Promise<WorldGltfBundle> => {
  await waitForMeshoptEncoder();
  const chunkCount = product.heightfield.chunksPerAxis * product.heightfield.chunksPerAxis;
  const maxAllowed = resolveWorkerCount(chunkCount);
  const workerCount =
    options?.maxWorkers !== undefined ? Math.min(maxAllowed, options.maxWorkers) : maxAllowed;
  if (
    options?.singleThreaded ||
    chunkCount < MIN_PARALLEL_CHUNKS ||
    workerCount <= 1 ||
    (isNestedPoolWorker() && options?.maxWorkers === undefined)
  ) {
    return buildWorldGltfBundle(product, options?.settings);
  }
  const useShared = options?.useSharedArrayBuffer ?? typeof SharedArrayBuffer !== 'undefined';
  const tasks = createChunkTasks(product, useShared, options?.settings);
  const poolWorkers = Math.min(workerCount, Math.max(2, Math.ceil(chunkCount / 16)));
  const pool = createWorkerPool(getPoolWorkerPath(), poolWorkers, options?.signal, poolWorkers);
  try {
    const chunksPromise = pool.run<BuildWorldChunkInput, BuildWorldChunkOutput>(
      tasks,
      runBuildWorldChunkTask,
      options?.signal,
      useShared ? undefined : chunkTransferables,
    );
    const horizon = buildWorldHorizonGlb(product);
    const canopy = buildDeclaredCanopyGlb(product);
    const replies = await chunksPromise;
    const chunks: WorldChunkArtifact[] = replies.map((r) => r.chunk);
    return assembleWorldGltfBundle(product, chunks, horizon, canopy, options?.settings);
  } finally {
    await pool.close();
  }
};
