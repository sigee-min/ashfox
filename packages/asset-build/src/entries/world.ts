export { checkNodeSnapshot, compileNodeBundle } from '../node/compile';
export { DISK_CACHE_TOUCH_LOG_ENV, diskCacheBudgetBytes } from '../node/diskCache';
export { readSnapshot } from '../node/snapshot';
export { createWorldNpcCompiler } from '../node/worldImports';
import type { EntryWorkerTaskInput, EntryWorkerTaskResult } from '../node/workerCore';
import {
  executeWorkerTask as executeFullWorkerTask,
  poolWorkerModulePath,
} from '../node/workerTask';

export const workerModulePath = (): string => poolWorkerModulePath();

export const executeWorkerTask = (task: EntryWorkerTaskInput): Promise<EntryWorkerTaskResult> =>
  executeFullWorkerTask(task) as Promise<EntryWorkerTaskResult>;
