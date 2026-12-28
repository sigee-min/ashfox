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
  type NonWorldWorkerTaskInput,
  type NonWorldWorkerTaskResult,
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

if (!isMainThread) {
  void waitForMeshoptEncoder();
}

export type { TargetExportSpec, TargetOutput };
type WorkerTaskInput = EntryWorkerTaskInput | RegionalTileTask | GroundTask;
type WorkerTaskResult = NonWorldWorkerTaskResult | RegionalTileReply | GroundReply;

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
  'build-regional-tile': runRegionalTileTask,
  'check-regional-ground': runGroundTask,
  [modelBuild.kind]: modelBuild.run,
};

export const executeWorkerTask = async (task: WorkerTaskInput): Promise<WorkerTaskResult> => {
  await waitForMeshoptEncoder();
  return TASK_HANDLERS[task.kind](task as never);
};

function* replyByteViews(value: WorkerTaskResult): IterableIterator<Uint8Array> {
  switch (value.kind) {
    case 'check-regional-ground':
      return;
    case 'build-regional-tile':
      // Only the receiving walk retains the tile. Pool jobs have no edit history.
      yield value.built.glb;
      if (value.built.voxels) yield* value.built.voxels.slices;
      for (const file of value.built.sidecars) yield file.bytes;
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
  executeWorkerTask: (task) => executeWorkerTask(task) as Promise<NonWorldWorkerTaskResult>,
});
