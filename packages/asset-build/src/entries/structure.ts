export { checkNodeSnapshot, compileNodeBundle } from '../node/compile';
export { DISK_CACHE_TOUCH_LOG_ENV, diskCacheBudgetBytes } from '../node/diskCache';
export { readSnapshot } from '../node/snapshot';
import type { EntryWorkerTaskInput, NonWorldWorkerTaskResult } from '../node/workerCore';
import { nonWorldWorkerModulePath } from '../node/nonWorldWorker';
import {
  executeNonWorldHandlers,
  runBuildStructureTask,
  runCheckNonWorldTask,
} from '../node/workerNonWorld';

const HANDLERS = Object.freeze({
  'build-structure': runBuildStructureTask,
  'check-entry': runCheckNonWorldTask,
});

export const workerModulePath = (): string => nonWorldWorkerModulePath();

export const executeWorkerTask = (task: EntryWorkerTaskInput): Promise<NonWorldWorkerTaskResult> =>
  executeNonWorldHandlers(HANDLERS, task) as Promise<NonWorldWorkerTaskResult>;
