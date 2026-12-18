import { isMainThread } from 'node:worker_threads';
import { waitForMeshoptEncoder } from '@ashfox/engine-core/exports/nonWorld';
import { checkSnapshot, makeTransientSnapshot } from '../bundle/compile';
import './nodeHash';
import {
  registerFullBuildExecutor,
  startEntryPoolWorker,
  type EntryWorkerTaskResult,
  type TargetExportSpec,
  type TargetOutput,
  type WorkerTaskInput,
  type WorkerTaskResult,
} from './workerCore';
import { executeNonWorldBuildTask, projectCheckReply } from './workerNonWorld';
import { registerPoolWorkerPath } from './workerPool';
import { runBuildWorldTask } from './workerWorld';
import { runBuildWorldChunkTask } from './worldChunkTask';
import { createWorldNpcCompiler } from './worldImports';

if (!isMainThread) {
  void waitForMeshoptEncoder();
}

export type { TargetExportSpec, TargetOutput };

export const executeWorkerTask = async (task: WorkerTaskInput): Promise<WorkerTaskResult> => {
  await waitForMeshoptEncoder();
  switch (task.kind) {
    case 'check-entry':
      return projectCheckReply(
        checkSnapshot(makeTransientSnapshot(task.configuration, task.files), task.settings)
          .products[0]!,
      );
    case 'build-world':
      return runBuildWorldTask(task);
    case 'build-world-chunk':
      return runBuildWorldChunkTask(task);
    default:
      return executeNonWorldBuildTask(task);
  }
};

export const startPoolWorker = (): void => startEntryPoolWorker(executeWorkerTask);

if (__filename !== '[worker eval]') registerPoolWorkerPath(__filename);

registerFullBuildExecutor({
  workerModulePath: __filename,
  executeWorkerTask: (task) => executeWorkerTask(task) as Promise<EntryWorkerTaskResult>,
  createWorldNpcCompiler,
});
