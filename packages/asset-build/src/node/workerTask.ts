import { isMainThread } from 'node:worker_threads';
import { waitForMeshoptEncoder } from '@ashfox/engine-core/exports/nonWorld';
import { checkNonWorldSnapshot } from '../bundle/compileCore';
import { runGroundTask, type GroundReply, type GroundTask } from '../bundle/regional/gate';
import { BuildFailure } from '../bundle/contract';
import { projectCheckReply } from './checkReply';
import './nodeHash';
import {
  runRegionalTileTask,
  type RegionalTileReply,
  type RegionalTileTask,
} from './regionalTileTask';
import {
  registerFullBuildExecutor,
  replyNonWorldByteViews,
  startEntryPoolWorker,
  type EntryWorkerTaskInput,
  type EntryWorkerTaskResult,
  type NonWorldWorkerTaskInput,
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
import { runBuildWorldNpcSidecarTask } from './worldImports';

if (!isMainThread) {
  void waitForMeshoptEncoder();
}

export type { TargetExportSpec, TargetOutput };
type WorkerTaskInput = EntryWorkerTaskInput | BuildWorldChunkInput | RegionalTileTask | GroundTask;
type WorkerTaskResult =
  EntryWorkerTaskResult | BuildWorldChunkOutput | RegionalTileReply | GroundReply;

const runCheckEntryTask = (
  task: Extract<NonWorldWorkerTaskInput, { readonly kind: 'check-entry' }>,
): WorkerTaskResult => projectCheckReply(checkNonWorldSnapshot(task, task.settings).products[0]!);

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
  'build-regional-tile': runRegionalTileTask,
  'check-regional-ground': runGroundTask,
  'build-world-npc-sidecar': runBuildWorldNpcSidecarTask,
  [modelBuild.kind]: modelBuild.run,
};

export const executeWorkerTask = async (task: WorkerTaskInput): Promise<WorkerTaskResult> => {
  await waitForMeshoptEncoder();
  return TASK_HANDLERS[task.kind](task as never);
};

function* replyByteViews(value: WorkerTaskResult): IterableIterator<Uint8Array> {
  switch (value.kind) {
    case 'build-world-sidecar':
      for (const file of value.files) yield file.bytes;
      return;
    case 'build-world-chunk':
      for (const chunk of value.chunks) {
        yield chunk.draft.binary;
        yield chunk.heightBinBytes;
        yield chunk.navBinBytes;
        if (chunk.subBinBytes) yield chunk.subBinBytes;
      }
      return;
    case 'check-regional-ground':
      return;
    case 'build-regional-tile':
      // A built tile is kept by the walk, so it is copied.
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
});
