import { isMainThread, parentPort, workerData } from 'node:worker_threads';
import {
  collectModelCueTarget,
  vfxExportWarnings,
  waitForMeshoptEncoder,
} from '@ashfox/engine-core/exports/nonWorld';
import { checkSnapshot, makeTransientSnapshot } from '../bundle/compile';
import { BuildFailure } from '../bundle/contract';
import { failureMessage } from '../bundle/failure';
import './nodeHash';
import {
  registerFullBuildExecutor,
  replyNonWorldByteViews,
  runBuildSoundTask,
  type EntryWorkerTaskInput,
  type EntryWorkerTaskResult,
  type NonWorldWorkerTaskInput,
  type PackageInterfaceDigest,
  type TargetExportSpec,
  type TargetOutput,
} from './workerCore';
import {
  runBuildModelTask,
  runBuildSpriteTask,
  runBuildStructureTask,
  runBuildVfxTask,
} from './workerNonWorld';
import { collectOwnedTransfers, registerPoolWorkerPath } from './workerPool';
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

export const startPoolWorker = (): void => {
  if (!parentPort) return;
  parentPort.on('message', (msg: { id: number; payload: WorkerTaskInput }) => {
    void executeWorkerTask(msg.payload).then(
      (value) => {
        parentPort!.postMessage(
          { id: msg.id, ok: true, value },
          collectOwnedTransfers(replyByteViews(value)),
        );
      },
      (error: unknown) =>
        parentPort!.postMessage({ id: msg.id, ok: false, ...failureMessage(error) }),
    );
  });
};

export const poolWorkerModulePath = (): string => __filename;

if (__filename !== '[worker eval]') registerPoolWorkerPath(__filename);

registerFullBuildExecutor({
  workerModulePath: poolWorkerModulePath,
  executeWorkerTask: (task) => executeWorkerTask(task) as Promise<EntryWorkerTaskResult>,
  createWorldNpcCompiler,
});

if (
  !isMainThread &&
  workerData &&
  typeof workerData === 'object' &&
  'ashfoxPoolWorker' in workerData &&
  (workerData as { ashfoxPoolWorker?: unknown }).ashfoxPoolWorker === true &&
  (__filename.endsWith('.ts') ||
    (workerData as { ashfoxPoolEval?: unknown }).ashfoxPoolEval === true)
) {
  startPoolWorker();
}
