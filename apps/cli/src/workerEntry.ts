import { parentPort, workerData } from 'node:worker_threads';
import { failureMessage, type Snapshot } from '@ashfox/asset-build';
import { waitForMeshoptEncoder } from '@ashfox/engine-core';
import { buildDevView } from './dev/viewerState';
import type { ObservationJob } from './observe/contract';
import { checkObservation } from './observe/worker';
import { prepareObservation } from './observe/prepare';

const postWorkerFailure = (error: unknown, defaultCode: string, defaultExit: number): void => {
  parentPort!.postMessage({ ok: false, ...failureMessage(error, defaultCode, defaultExit) });
};

const runObserveWorker = async (
  { snapshot, action }: ObservationJob,
  signal: AbortSignal,
): Promise<void> => {
  try {
    const value =
      action.kind === 'check'
        ? await checkObservation(snapshot, action.settings, signal)
        : await prepareObservation(snapshot, action.options, signal);
    parentPort!.postMessage({ ok: true, value });
  } catch (error) {
    postWorkerFailure(error, 'observe.compile', 1);
  }
};

const runDevViewWorker = async (
  job: { readonly input: string; readonly snapshot: Snapshot },
  signal: AbortSignal,
): Promise<void> => {
  try {
    const value = await buildDevView(job.input, job.snapshot, signal);
    parentPort!.postMessage({ ok: true, value });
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
    await runObserveWorker(workerData.observe, signal);
    return;
  }
  if (workerData.devView) {
    await runDevViewWorker(workerData.devView, signal);
    return;
  }
  postWorkerFailure(new Error('Unknown worker task payload'), 'build.worker', 3);
};
