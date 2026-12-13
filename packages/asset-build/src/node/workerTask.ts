import { isMainThread } from 'node:worker_threads';
import { waitForMeshoptEncoder } from '@ashfox/engine-core/exports/nonWorld';
import { checkSnapshot, makeTransientSnapshot } from '../bundle/compile';
import { BuildFailure } from '../bundle/contract';
import { projectCheckReply } from './checkReply';
import './nodeHash';
import {
  registerFullBuildExecutor,
  replyNonWorldByteViews,
  startEntryPoolWorker,
  type EntryWorkerTaskInput,
  type EntryWorkerTaskResult,
  type NonWorldWorkerTaskInput,
  type PackageInterfaceDigest,
  type TargetExportSpec,
  type TargetOutput,
} from './workerCore';
import {
  modelBuild,
  spriteBuild,
  structureBuild,
  soundBuild,
  bindVfxBuild,
} from './workerNonWorld';
import { registerPoolWorkerPath } from './workerPool';
import { runBuildVfxTask } from './workerVfx';
import { runBuildWorldTask } from './workerWorld';
import {
  runBuildWorldChunkTask,
  type BuildWorldChunkInput,
  type BuildWorldChunkOutput,
} from './worldChunkTask';
import { createWorldNpcCompiler } from './worldImports';

if (!isMainThread) {
  void waitForMeshoptEncoder();
}

export type { PackageInterfaceDigest, TargetExportSpec, TargetOutput };
type WorkerTaskInput = EntryWorkerTaskInput | BuildWorldChunkInput;
type WorkerTaskResult = EntryWorkerTaskResult | BuildWorldChunkOutput;

const runCheckEntryTask = (
  task: Extract<NonWorldWorkerTaskInput, { readonly kind: 'check-entry' }>,
): WorkerTaskResult => {
  const product = checkSnapshot(
    makeTransientSnapshot(task.configuration, task.files),
    task.settings,
  ).products[0]!;
  return projectCheckReply(product);
};

const vfxBuild = bindVfxBuild(runBuildVfxTask);
const TASK_HANDLERS: Record<
  WorkerTaskInput['kind'],
  (t: never) => Promise<WorkerTaskResult> | WorkerTaskResult
> = {
  [soundBuild.kind]: soundBuild.run,
  'check-entry': runCheckEntryTask,
  [spriteBuild.kind]: spriteBuild.run,
  [structureBuild.kind]: structureBuild.run,
  [vfxBuild.kind]: vfxBuild.run,
  'build-world': runBuildWorldTask,
  'build-world-chunk': runBuildWorldChunkTask,
  [modelBuild.kind]: modelBuild.run,
};

export const executeWorkerTask = async (task: WorkerTaskInput): Promise<WorkerTaskResult> => {
  await waitForMeshoptEncoder();
  return TASK_HANDLERS[task.kind](task as never);
};

function* replyByteViews(value: WorkerTaskResult): IterableIterator<Uint8Array> {
  switch (value.kind) {
    case 'build-world':
      for (const target of value.targets) {
        for (const file of target.files) yield file.bytes;
      }
      return;
    case 'build-world-chunk':
      for (const chunk of value.chunks) {
        yield chunk.draft.binary;
        yield chunk.heightBinBytes;
        yield chunk.navBinBytes;
        if (chunk.subBinBytes) yield chunk.subBinBytes;
      }
      return;
    case 'build-entry':
    case 'build-sound':
    case 'check-entry':
      yield* replyNonWorldByteViews(value);
      return;
    default: {
      const unexpected: never = value;
      throw new BuildFailure('build.worker', `Unexpected worker reply ${String(unexpected)}`, 3);
    }
  }
}

export const startPoolWorker = (): void => startEntryPoolWorker(executeWorkerTask, replyByteViews);

if (__filename !== '[worker eval]') registerPoolWorkerPath(__filename);

registerFullBuildExecutor({
  workerModulePath: __filename,
  executeWorkerTask: (task) => executeWorkerTask(task) as Promise<EntryWorkerTaskResult>,
  createWorldNpcCompiler,
});
