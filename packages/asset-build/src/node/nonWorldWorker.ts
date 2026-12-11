import {
  bootstrapEntryWorker,
  replyNonWorldByteViews,
  type EntryWorkerTaskInput,
  type NonWorldWorkerTaskResult,
} from './workerCore';
import { ALL_NON_WORLD_HANDLERS, executeNonWorldHandlers } from './workerNonWorld';

export const nonWorldWorkerModulePath = (): string => __filename;

const executeAllNonWorldTasks = (task: EntryWorkerTaskInput): Promise<NonWorldWorkerTaskResult> =>
  executeNonWorldHandlers(ALL_NON_WORLD_HANDLERS, task) as Promise<NonWorldWorkerTaskResult>;

bootstrapEntryWorker(__filename, executeAllNonWorldTasks, replyNonWorldByteViews);
