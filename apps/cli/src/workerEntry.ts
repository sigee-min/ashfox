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

const runWorkerTask = async (task: () => Promise<unknown>, defaultCode: string): Promise<void> => {
  try {
    parentPort!.postMessage({ ok: true, value: await task() });
  } catch (error) {
    postWorkerFailure(error, defaultCode, 1);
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
    const { snapshot, action } = workerData.observe as ObservationJob;
    await runWorkerTask(
      () =>
        action.kind === 'check'
          ? checkObservation(snapshot, action.settings, signal)
          : prepareObservation(snapshot, action.options, signal),
      'observe.compile',
    );
    return;
  }
  if (workerData.devView) {
    const job = workerData.devView as { readonly input: string; readonly snapshot: Snapshot };
    await runWorkerTask(() => buildDevView(job.input, job.snapshot, signal), 'dev.compile');
    return;
  }
  postWorkerFailure(new Error('Unknown worker task payload'), 'build.worker', 3);
};
