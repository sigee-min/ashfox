import { isMainThread, workerData, type Transferable } from 'node:worker_threads';
import {
  waitForMeshoptEncoder,
  type AshfoxSettingsOverride,
} from '@ashfox/engine-core/exports/nonWorld';
import {
  assembleWorldGltfBundle,
  buildDeclaredCanopyGlb,
  buildWorldChunkArtifact,
  buildWorldGltfBundle,
  buildWorldHorizonGlb,
  type WorldChunkArtifact,
  type WorldGltfBundle,
  type WorldProduct,
} from '@ashfox/engine-core/exports/world';
import { createWorkerPool, getPoolWorkerPath, resolveWorkerCount } from './workerPool';
import {
  runBuildWorldChunkTask,
  type BuildWorldChunkInput,
  type BuildWorldChunkOutput,
} from './worldChunkTask';
import { packWorldBuffer } from './worldShared';

interface WorldParallelOptions {
  readonly signal?: AbortSignal;
  readonly useSharedArrayBuffer?: boolean;
  readonly singleThreaded?: boolean;
  readonly settings?: AshfoxSettingsOverride;
  readonly maxWorkers?: number;
  readonly coordinates?: readonly (readonly [number, number])[];
}

const MIN_PARALLEL_CHUNKS = 4;
let nextWorldKeyId = 0;

const isNestedPoolWorker = (): boolean =>
  !isMainThread &&
  typeof workerData === 'object' &&
  workerData !== null &&
  (workerData as { ashfoxPoolWorker?: unknown }).ashfoxPoolWorker === true;

const allChunkCoords = (chunksPerAxis: number): readonly (readonly [number, number])[] => {
  const coords: [number, number][] = [];
  for (let cz = 0; cz < chunksPerAxis; cz += 1) {
    for (let cx = 0; cx < chunksPerAxis; cx += 1) coords.push([cx, cz]);
  }
  return coords;
};

const createChunkTasks = (
  product: WorldProduct,
  coords: readonly (readonly [number, number])[],
  useShared: boolean,
  poolWorkers: number,
  settings?: AshfoxSettingsOverride,
): readonly BuildWorldChunkInput[] => {
  const worldKey = `${process.pid}-${++nextWorldKeyId}-${product.id}`;
  const { buffer, layout } = packWorldBuffer(product, useShared);
  const count = coords.length;
  const batchSize = useShared ? 1 : Math.ceil(count / poolWorkers);
  const tasks: BuildWorldChunkInput[] = [];
  for (let start = 0; start < count; start += batchSize) {
    const coordinates = coords.slice(start, Math.min(start + batchSize, count));
    tasks.push({
      kind: 'build-world-chunk',
      worldKey,
      // The final task transfers the original, so there is at most one buffer per worker.
      buffer: buffer instanceof ArrayBuffer && start + batchSize < count ? buffer.slice(0) : buffer,
      layout,
      coordinates,
      ...(settings ? { settings } : {}),
    });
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
  const fullCount = product.heightfield.chunksPerAxis * product.heightfield.chunksPerAxis;
  const coords = options?.coordinates ?? allChunkCoords(product.heightfield.chunksPerAxis);
  const partial = options?.coordinates !== undefined && coords.length < fullCount;
  const chunkCount = coords.length;
  const maxAllowed = resolveWorkerCount(chunkCount);
  const workerCount =
    options?.maxWorkers !== undefined ? Math.min(maxAllowed, options.maxWorkers) : maxAllowed;
  if (
    options?.singleThreaded ||
    chunkCount < MIN_PARALLEL_CHUNKS ||
    workerCount <= 1 ||
    (isNestedPoolWorker() && options?.maxWorkers === undefined)
  ) {
    if (!partial) return buildWorldGltfBundle(product, options?.settings);
    const chunks = coords.map(([cx, cz]) =>
      buildWorldChunkArtifact(product, cx, cz, options?.settings),
    );
    return assembleWorldGltfBundle(product, chunks, undefined, undefined, options?.settings, {
      partial: true,
    });
  }
  const useShared = options?.useSharedArrayBuffer ?? typeof SharedArrayBuffer !== 'undefined';
  const poolWorkers = Math.min(workerCount, Math.max(2, Math.ceil(chunkCount / 4)));
  const tasks = createChunkTasks(product, coords, useShared, poolWorkers, options?.settings);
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
    const chunks: WorldChunkArtifact[] = replies.flatMap((r) => r.chunks);
    return assembleWorldGltfBundle(
      product,
      chunks,
      horizon,
      canopy,
      options?.settings,
      partial ? { partial: true } : undefined,
    );
  } finally {
    await pool.close();
  }
};
