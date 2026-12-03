import { parentPort, workerData } from 'node:worker_threads';
import { BuildFailure, compileNodeBundle, type Snapshot } from '@ashfox/asset-build';
import type { HookBindingTarget, SdkTarget } from '@ashfox/engine-core';
import { buildDevView } from './dev/viewerState';
import { prepare } from './observe/prepare';

const postWorkerFailure = (error: unknown, defaultCode: string, defaultExit: number): void => {
  const failure = error instanceof BuildFailure ? error : null;
  parentPort!.postMessage({
    ok: false,
    message: error instanceof Error ? error.message : String(error),
    code: failure ? failure.code : defaultCode,
    exitCode: failure ? failure.exitCode : defaultExit,
    ...(failure?.diagnostics ? { diagnostics: failure.diagnostics } : {}),
    ...(failure?.hint !== undefined ? { hint: failure.hint } : {}),
  });
};

const runObserveWorker = (observe: Parameters<typeof prepare>[0]): void => {
  try {
    parentPort!.postMessage({ ok: true, value: prepare(observe) });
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

const runBuildWorker = async (
  input: {
    snapshot: Snapshot;
    toolchain: string;
    noCache?: boolean;
    bindings?: readonly HookBindingTarget[];
    sdk?: readonly SdkTarget[];
  },
  signal: AbortSignal,
): Promise<void> => {
  try {
    const value = await compileNodeBundle(input.snapshot, input.toolchain, signal, {
      noCache: input.noCache,
      bindings: input.bindings,
      sdk: input.sdk,
    });
    parentPort!.postMessage({ ok: true, value });
  } catch (error) {
    postWorkerFailure(error, 'build.failure', 3);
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

/** Dispatches a single-shot worker thread task for observation, dev preview or build. */
export const executeWorker = async (signal: AbortSignal): Promise<void> => {
  if (workerData.observe) {
    runObserveWorker(workerData.observe);
    return;
  }
  if (workerData.devView) {
    runDevViewWorker(workerData.devView);
    return;
  }
  await runBuildWorker(
    workerData as {
      snapshot: Snapshot;
      toolchain: string;
      noCache?: boolean;
      bindings?: readonly HookBindingTarget[];
      sdk?: readonly SdkTarget[];
    },
    signal,
  );
};
