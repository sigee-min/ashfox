import { isMainThread } from 'node:worker_threads';
import {
  collectModelCueTarget,
  vfxExportWarnings,
  waitForMeshoptEncoder,
} from '@ashfox/engine-core/exports/nonWorld';
import { checkSnapshot, makeTransientSnapshot } from '../bundle/compile';
import { BuildFailure } from '../bundle/contract';
import './nodeHash';
import {
  registerFullBuildExecutor,
  replyNonWorldByteViews,
  runBuildSoundTask,
  startEntryPoolWorker,
  type EntryWorkerTaskInput,
  type EntryWorkerTaskResult,
  type NonWorldWorkerTaskInput,
  type PackageInterfaceDigest,
  type TargetExportSpec,
  type TargetOutput,
} from './workerCore';
import { runBuildModelTask, runBuildSpriteTask, runBuildStructureTask } from './workerNonWorld';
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
  return {
    kind: 'check-entry',
    productKind: product.kind,
    entry: product.entry,
    ...(product.kind === 'structure' ? { audit: product.structure.audit } : {}),
    ...(product.kind === 'vfx' ? { warnings: vfxExportWarnings(product) } : {}),
    ...(product.kind === 'model'
      ? {
          pkgInterfaces: product.workspace.lock.packages.map((p) => ({
            name: p.name,
            interfaceHash: p.interfaceHash,
          })),
          cueSummary: collectModelCueTarget(
            product.entry.entryName,
            product.sourcePath,
            product.model,
            product.hooks,
            product.telemetry?.anchors?.map((a) => a.id),
          ),
        }
      : {}),
  };
};

const TASK_HANDLERS: Record<
  WorkerTaskInput['kind'],
  (t: never) => Promise<WorkerTaskResult> | WorkerTaskResult
> = {
  'build-sound': runBuildSoundTask,
  'check-entry': runCheckEntryTask,
  'build-sprite': runBuildSpriteTask,
  'build-structure': runBuildStructureTask,
  'build-vfx': runBuildVfxTask,
  'build-world': runBuildWorldTask,
  'build-world-chunk': runBuildWorldChunkTask,
  'build-model': runBuildModelTask,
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
        yield chunk.glbBytes;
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

export const poolWorkerModulePath = (): string => __filename;

if (__filename !== '[worker eval]') registerPoolWorkerPath(__filename);

registerFullBuildExecutor({
  workerModulePath: __filename,
  executeWorkerTask: (task) => executeWorkerTask(task) as Promise<EntryWorkerTaskResult>,
  createWorldNpcCompiler,
});
