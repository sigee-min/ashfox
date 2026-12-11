export { checkNodeSnapshot, compileNodeBundle } from '../node/compile';
export { DISK_CACHE_TOUCH_LOG_ENV, diskCacheBudgetBytes } from '../node/diskCache';
export { readSnapshot } from '../node/snapshot';
import type { EntryWorkerTaskInput, NonWorldWorkerTaskResult } from '../node/workerCore';
import { nonWorldWorkerModulePath } from '../node/nonWorldWorker';
import { ALL_NON_WORLD_HANDLERS, executeNonWorldHandlers } from '../node/workerNonWorld';

export const workerModulePath = (): string => nonWorldWorkerModulePath();

export const executeWorkerTask = (task: EntryWorkerTaskInput): Promise<NonWorldWorkerTaskResult> =>
  executeNonWorldHandlers(ALL_NON_WORLD_HANDLERS, task) as Promise<NonWorldWorkerTaskResult>;
