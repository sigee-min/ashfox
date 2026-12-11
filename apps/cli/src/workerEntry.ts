import { parentPort, workerData } from 'node:worker_threads';
import { failureMessage, type Snapshot } from '@ashfox/asset-build';
import {
  vfxExportWarnings,
  waitForMeshoptEncoder,
  type AshfoxSettingsOverride,
} from '@ashfox/engine-core';
import { buildDevView } from './dev/viewerState';
import type { ObservationJob, ObservationCheckResult } from './observe/contract';
import { inspect } from './observe/inspect';
import { prepareObservation } from './observe/prepare';

const postWorkerFailure = (error: unknown, defaultCode: string, defaultExit: number): void => {
  parentPort!.postMessage({ ok: false, ...failureMessage(error, defaultCode, defaultExit) });
};

const checkObservation = async (
  snapshot: Snapshot,
  settings: AshfoxSettingsOverride | undefined,
  signal: AbortSignal,
): Promise<ObservationCheckResult> => {
  const asset = await prepareObservation(snapshot, { spriteAudit: true, settings }, signal);
  const warnings = asset.product?.kind === 'vfx' ? vfxExportWarnings(asset.product) : [];
  // The model product's compiler seal is local to this worker.
  return { value: await inspect(asset), warnings };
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
    await runObserveWorker(workerData.observe, signal);
    return;
  }
  if (workerData.devView) {
    runDevViewWorker(workerData.devView);
    return;
  }
  postWorkerFailure(new Error('Unknown worker task payload'), 'build.worker', 3);
};
