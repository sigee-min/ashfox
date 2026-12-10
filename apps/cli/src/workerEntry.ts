import { parentPort, workerData } from 'node:worker_threads';
import { failureMessage, type Snapshot } from '@ashfox/asset-build';
import { waitForMeshoptEncoder } from '@ashfox/engine-core';
import { buildDevView } from './dev/viewerState';
import type { PrepareOptions } from './observe/contract';
import { prepareObservation } from './observe/prepare';

const postWorkerFailure = (error: unknown, defaultCode: string, defaultExit: number): void => {
  parentPort!.postMessage({ ok: false, ...failureMessage(error, defaultCode, defaultExit) });
};

const runObserveWorker = async (
  observe: Parameters<typeof prepareObservation>[0],
  options: PrepareOptions | undefined,
  signal: AbortSignal,
): Promise<void> => {
  try {
    parentPort!.postMessage({
      ok: true,
      value: await prepareObservation(observe, options, signal),
    });
  } catch (error) {
    postWorkerFailure(error, 'observe.compile', 1);
  }
};

const runDevViewWorker = (job: { readonly input: string; readonly snapshot: Snapshot }): void => {
  try {
    parentPort!.postMessage({ ok: true, value: buildDevView(job.input, job.snapshot) });
  } catch (error) {
    postWorkerFailure(error, 'dev.compile', 1);
  }
};

/** Returns true when this worker thread belongs to the persistent asset-build pool. */
export const isPoolWorker = (): boolean =>
  Boolean(
    workerData &&
    typeof workerData === 'object' &&
    'ashfoxPoolWorker' in workerData &&
    (workerData as { ashfoxPoolWorker?: unknown }).ashfoxPoolWorker === true,
  );

/** Dispatches a single-shot worker thread task for observation or dev preview. */
export const executeWorker = async (signal: AbortSignal): Promise<void> => {
  await waitForMeshoptEncoder();
  if (workerData.observe) {
    await runObserveWorker(workerData.observe, workerData.observeOptions, signal);
    return;
  }
  if (workerData.devView) {
    runDevViewWorker(workerData.devView);
    return;
  }
  postWorkerFailure(new Error('Unknown worker task payload'), 'build.worker', 3);
};
