export { checkNodeSnapshot, compileNodeBundle } from '../node/compile';
export { DISK_CACHE_TOUCH_LOG_ENV, diskCacheBudgetBytes } from '../node/diskCache';
export { readSnapshot } from '../node/snapshot';
import {
  startEntryPoolWorker,
  replyNonWorldByteViews,
  type EntryWorkerTaskInput,
  runBuildSoundTask,
} from '../node/workerCore';
import {
  executeNonWorldHandlers,
  runCheckNonWorldTask,
  runBuildModelTask,
  runBuildSpriteTask,
  runBuildStructureTask,
} from '../node/workerNonWorld';
import { runBuildVfxTask } from '../node/workerVfx';

const HANDLERS = Object.freeze({
  'build-model': runBuildModelTask,
  'build-sound': runBuildSoundTask,
  'build-sprite': runBuildSpriteTask,
  'build-structure': runBuildStructureTask,
  'build-vfx': runBuildVfxTask,
  'check-entry': runCheckNonWorldTask,
});

export const executeWorkerTask = (task: EntryWorkerTaskInput) =>
  executeNonWorldHandlers(HANDLERS, task);

export const startPoolWorker = (): void =>
  startEntryPoolWorker(executeWorkerTask, replyNonWorldByteViews);
