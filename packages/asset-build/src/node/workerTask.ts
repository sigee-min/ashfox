import { isMainThread } from 'node:worker_threads';
import { waitForMeshoptEncoder } from '@ashfox/engine-core/exports/nonWorld';
import { checkSnapshot } from '../bundle/compile';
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
import { registerPoolWorkerPath, type WorkerEventEmitter } from './workerPool';
import { runBuildVfxTask } from './workerVfx';
import { encodeWorldTerrainArrays, runBuildWorldTask } from './workerWorld';
import {
  runBuildWorldChunkTask,
  type BuildWorldChunkInput,
  type BuildWorldChunkOutput,
} from './worldChunkTask';
import {
  createWorldNpcCompiler,
  createWorldStructureCompiler,
  runBuildWorldNpcSidecarTask,
  runBuildWorldStructureSidecarTask,
} from './worldImports';

if (!isMainThread) {
  void waitForMeshoptEncoder();
}

export type { TargetExportSpec, TargetOutput };
type WorkerTaskInput = EntryWorkerTaskInput | BuildWorldChunkInput | RegionalTileTask;
type WorkerTaskResult = EntryWorkerTaskResult | BuildWorldChunkOutput | RegionalTileReply;

const runCheckEntryTask = (
  task: Extract<NonWorldWorkerTaskInput, { readonly kind: 'check-entry' }>,
): WorkerTaskResult => projectCheckReply(checkSnapshot(task, task.settings).products[0]!);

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
  'build-world-structure-sidecar': runBuildWorldStructureSidecarTask,
  'build-world-npc-sidecar': runBuildWorldNpcSidecarTask,
  [modelBuild.kind]: modelBuild.run,
};

export const executeWorkerTask = async (
  task: WorkerTaskInput,
  emitEvent?: WorkerEventEmitter,
): Promise<WorkerTaskResult> => {
  await waitForMeshoptEncoder();
  if (task.kind === 'build-world') return runBuildWorldTask(task, emitEvent);
  return TASK_HANDLERS[task.kind](task as never);
};

function* replyByteViews(value: WorkerTaskResult): IterableIterator<Uint8Array> {
  switch (value.kind) {
    case 'build-world':
      for (const target of value.targets) {
        for (const file of target.files) yield file.bytes;
      }
      return;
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

export { encodeWorldTerrainArrays };

registerFullBuildExecutor({
  workerModulePath: __filename,
  executeWorkerTask: (task) => executeWorkerTask(task) as Promise<EntryWorkerTaskResult>,
  createWorldNpcCompiler,
  createWorldStructureCompiler,
  encodeWorldTerrainArrays,
});
