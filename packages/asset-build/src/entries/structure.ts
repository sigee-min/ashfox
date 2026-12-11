export { checkNodeSnapshot, compileNodeBundle } from '../node/compile';
export { DISK_CACHE_TOUCH_LOG_ENV, diskCacheBudgetBytes } from '../node/diskCache';
export { readSnapshot } from '../node/snapshot';
import {
  startEntryPoolWorker,
  replyNonWorldByteViews,
  type EntryWorkerTaskInput,
} from '../node/workerCore';
import {
  executeNonWorldHandlers,
  runCheckNonWorldTask,
  runBuildStructureTask,
} from '../node/workerNonWorld';

const HANDLERS = Object.freeze({
  'build-structure': runBuildStructureTask,
  'check-entry': runCheckNonWorldTask,
});

export const executeWorkerTask = (task: EntryWorkerTaskInput) =>
  executeNonWorldHandlers(HANDLERS, task);

export const startPoolWorker = (): void =>
  startEntryPoolWorker(executeWorkerTask, replyNonWorldByteViews);
