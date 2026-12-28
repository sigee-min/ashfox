import { parentPort, type MessagePort } from 'node:worker_threads';
import { compileSoundRecipe, type SoundProduct } from '@ashfox/audio-core';
import type {
  AshfoxSettingsOverride,
  DirectoryFile,
  PreparedVfxEntry,
  PreparedAssetModules,
  GlbPerformanceMetrics,
  ModelDamageStateMeta,
  StructureAuditReport,
  WorkspaceCueModelTarget,
  WorkspaceEntrySelector,
} from '@ashfox/engine-core/exports/nonWorld';
import {
  BuildFailure,
  type Artifact,
  type FailureDiagnostic,
  type MetadataByKind,
  type DiskCacheContext,
} from '../bundle/contract';
import type { DeliveryTarget, ProductKind } from '../bundle/delivery/contract';
import { assertSoundGate } from '../bundle/delivery/sound';
import { failureMessage } from '../bundle/failure';
import { collectOwnedTransfers, type WorkerEventEmitter } from './workerPool';

export type TargetExportSpec = DeliveryTarget & Readonly<{ directory: string }>;

export interface TargetOutput {
  readonly targetName: string;
  readonly files: readonly Artifact[];
  readonly lineageTemplate?: Record<string, unknown>;
  readonly performance?: GlbPerformanceMetrics;
  readonly diagnostics?: readonly FailureDiagnostic[];
}

export type BuildSoundTaskInput = {
  readonly kind: 'build-sound';
  readonly entryPath: string;
  readonly resolvedRecipe: Readonly<Record<string, unknown>>;
} & (
  | { readonly auditTarget: string; readonly variantId?: never }
  | { readonly auditTarget: null; readonly variantId?: string }
);

interface SnapshotTaskBase {
  readonly configuration: string;
  readonly assetModules?: PreparedAssetModules;
  readonly files: readonly DirectoryFile[];
}

interface TargetTaskBase extends SnapshotTaskBase {
  readonly targets: readonly TargetExportSpec[];
}

export type NonWorldWorkerTaskInput =
  | BuildSoundTaskInput
  | (SnapshotTaskBase & {
      readonly kind: 'check-entry';
      readonly settings?: AshfoxSettingsOverride;
    })
  | (TargetTaskBase & { readonly kind: 'build-sprite'; readonly settings?: AshfoxSettingsOverride })
  | (TargetTaskBase & {
      readonly kind: 'build-structure';
      readonly settings?: AshfoxSettingsOverride;
    })
  | (TargetTaskBase & { readonly kind: 'build-model'; readonly damageState?: ModelDamageStateMeta })
  | {
      readonly kind: 'build-vfx';
      readonly prepared: PreparedVfxEntry;
      readonly targets: readonly TargetExportSpec[];
    };

export interface BuildWorldTaskInput extends TargetTaskBase {
  readonly kind: 'build-world';
  readonly entry: WorkspaceEntrySelector;
  readonly entryPath: string;
  readonly settings?: AshfoxSettingsOverride;
  readonly cache: DiskCacheContext;
}

export type EntryWorkerTaskInput = NonWorldWorkerTaskInput | BuildWorldTaskInput;

type WorkerBuildKind = Exclude<ProductKind, 'sound'>;

type BuildEntryReply = {
  readonly [K in WorkerBuildKind]: {
    readonly kind: 'build-entry';
    readonly productKind: K;
    readonly metadata: MetadataByKind[K];
    readonly audit?: StructureAuditReport;
    readonly cueSummary?: WorkspaceCueModelTarget;
    readonly warnings?: readonly FailureDiagnostic[];
    readonly targets: readonly TargetOutput[];
  };
}[WorkerBuildKind];

export type NonWorldWorkerTaskResult =
  | {
      readonly kind: 'build-sound';
      readonly sounds: readonly SoundProduct[];
      readonly audit: { readonly targetName: string; readonly passed: true } | null;
    }
  | {
      readonly kind: 'check-entry';
      readonly productKind: ProductKind;
      readonly entry: WorkspaceEntrySelector;
      readonly audit?: StructureAuditReport;
      readonly cueSummary?: WorkspaceCueModelTarget;
      readonly warnings?: readonly FailureDiagnostic[];
    }
  | BuildEntryReply;

export interface DomainBuildExecutor {
  readonly workerModulePath: string;
  readonly executeWorkerTask: (task: EntryWorkerTaskInput) => Promise<NonWorldWorkerTaskResult>;
}

const fullExecutorBox: { current: DomainBuildExecutor | null } = { current: null };

export const registerFullBuildExecutor = (executor: DomainBuildExecutor): void => {
  fullExecutorBox.current = executor;
};

export const getRegisteredFullBuildExecutor = (): DomainBuildExecutor | null =>
  fullExecutorBox.current;

export const LINEAGE_PLACEHOLDER_KEY =
  '0000000000000000000000000000000000000000000000000000000000000000';

const resolveSoundTaskRecipe = (task: BuildSoundTaskInput): Readonly<Record<string, unknown>> => {
  if (task.variantId === undefined) return task.resolvedRecipe;
  const rawVariants = Array.isArray(task.resolvedRecipe.variants)
    ? (task.resolvedRecipe.variants as readonly Record<string, unknown>[])
    : [];
  const variant = rawVariants.find((v) => v.id === task.variantId);
  if (!variant) throw new BuildFailure('sound.variant', `Missing variant ${task.variantId}`, 3);
  return { ...task.resolvedRecipe, variants: [variant] };
};

export const runBuildSoundTask = (task: BuildSoundTaskInput): NonWorldWorkerTaskResult => {
  const sounds = compileSoundRecipe(resolveSoundTaskRecipe(task), task.entryPath);
  const targetName = task.auditTarget;
  if (targetName !== null) assertSoundGate(targetName, sounds);
  return {
    kind: 'build-sound',
    sounds,
    audit: targetName === null ? null : { targetName, passed: true },
  };
};

export function* replyNonWorldByteViews(
  value: NonWorldWorkerTaskResult,
): IterableIterator<Uint8Array> {
  switch (value.kind) {
    case 'build-entry':
      for (const target of value.targets) {
        for (const file of target.files) yield file.bytes;
      }
      return;
    case 'build-sound':
      for (const sound of value.sounds) yield sound.wav;
      return;
    case 'check-entry':
      return;
  }
}

export const startEntryPoolWorker = <TTask, TResult>(
  execute: (task: TTask, emitEvent?: WorkerEventEmitter) => Promise<TResult>,
  byteViews: (value: TResult) => Iterable<Uint8Array>,
): void => {
  if (!parentPort) return;
  parentPort.on('message', async (msg: { id: number; payload: TTask; port?: MessagePort }) => {
    const { id, port } = msg;
    const emitEvent: WorkerEventEmitter = (event, value) => {
      parentPort!.postMessage({ id, event, value });
    };
    const reply = port ?? parentPort!;
    try {
      const value = await execute(msg.payload, emitEvent);
      reply.postMessage({ id, ok: true, value }, collectOwnedTransfers(byteViews(value)));
    } catch (error) {
      reply.postMessage({ id, ok: false, ...failureMessage(error) });
    } finally {
      if (port) {
        port.close();
        parentPort!.postMessage({ id });
      }
    }
  });
};
