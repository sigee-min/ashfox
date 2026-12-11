import { isMainThread, parentPort, workerData } from 'node:worker_threads';
import { compileSoundRecipe, type SoundProduct } from '@ashfox/audio-core';
import type {
  AshfoxSettingsOverride,
  DirectoryFile,
  DirectoryWorkspace,
  GlbPerformanceMetrics,
  ModelDamageStateMeta,
  StructureAuditReport,
  WorkspaceCueModelTarget,
  WorkspaceEntrySelector,
  parseWorldSource,
} from '@ashfox/engine-core/exports/nonWorld';
import {
  BuildFailure,
  type Artifact,
  type FailureDiagnostic,
  type MetadataByKind,
} from '../bundle/contract';
import type { DeliveryTarget, ProductKind } from '../bundle/delivery/contract';
import { assertSoundGate } from '../bundle/delivery/sound';
import { failureMessage } from '../bundle/failure';
import { collectOwnedTransfers } from './workerPool';

export type TargetExportSpec = DeliveryTarget & Readonly<{ directory: string }>;

export interface TargetOutput {
  readonly targetName: string;
  readonly files: readonly Artifact[];
  readonly lineageTemplate?: Record<string, unknown>;
  readonly performance?: GlbPerformanceMetrics;
  readonly diagnostics?: readonly FailureDiagnostic[];
}

export interface PackageInterfaceDigest {
  readonly name: string;
  readonly interfaceHash: string;
}

export type BuildSoundTaskInput = {
  readonly kind: 'build-sound';
  readonly entryPath: string;
  readonly resolvedRecipe: Readonly<Record<string, unknown>>;
} & (
  | { readonly auditTarget: string; readonly variantId?: never }
  | { readonly auditTarget: null; readonly variantId?: string }
);

export type NonWorldWorkerTaskInput =
  | BuildSoundTaskInput
  | {
      readonly kind: 'check-entry';
      readonly configuration: string;
      readonly files: readonly DirectoryFile[];
      readonly settings?: AshfoxSettingsOverride;
    }
  | {
      readonly kind: 'build-sprite';
      readonly configuration: string;
      readonly files: readonly DirectoryFile[];
      readonly targets: readonly TargetExportSpec[];
      readonly settings?: AshfoxSettingsOverride;
    }
  | {
      readonly kind: 'build-structure';
      readonly configuration: string;
      readonly files: readonly DirectoryFile[];
      readonly targets: readonly TargetExportSpec[];
    }
  | {
      readonly kind: 'build-model';
      readonly configuration: string;
      readonly files: readonly DirectoryFile[];
      readonly targets: readonly TargetExportSpec[];
      readonly damageState?: ModelDamageStateMeta;
    }
  | {
      readonly kind: 'build-vfx';
      readonly configuration: string;
      readonly files: readonly DirectoryFile[];
      readonly targets: readonly TargetExportSpec[];
    };

export interface BuildWorldTaskInput {
  readonly kind: 'build-world';
  readonly configuration: string;
  readonly files: readonly DirectoryFile[];
  readonly targets: readonly TargetExportSpec[];
  readonly settings?: AshfoxSettingsOverride;
  readonly chunkWorkers?: number;
}

export type EntryWorkerTaskInput = NonWorldWorkerTaskInput | BuildWorldTaskInput;

type WorkerBuildKind = Exclude<ProductKind, 'sound' | 'world'>;

export type BuildEntryReply = {
  readonly [K in WorkerBuildKind]: {
    readonly kind: 'build-entry';
    readonly productKind: K;
    readonly metadata: MetadataByKind[K];
    readonly audit?: StructureAuditReport;
    readonly pkgInterfaces?: readonly PackageInterfaceDigest[];
    readonly cueSummary?: WorkspaceCueModelTarget;
    readonly warnings?: readonly FailureDiagnostic[];
    readonly targets: readonly TargetOutput[];
  };
}[WorkerBuildKind];

export interface BuildWorldReply {
  readonly kind: 'build-world';
  readonly archetypes: readonly string[];
  readonly productKind: 'world';
  readonly metadata: MetadataByKind['world'];
  readonly targets: readonly { readonly targetName: string; readonly files: readonly Artifact[] }[];
}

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
      readonly pkgInterfaces?: readonly PackageInterfaceDigest[];
      readonly cueSummary?: WorkspaceCueModelTarget;
      readonly warnings?: readonly FailureDiagnostic[];
    }
  | BuildEntryReply;

export type EntryWorkerTaskResult = NonWorldWorkerTaskResult | BuildWorldReply;

export type WorldNpcCompilerFactory = (signal?: AbortSignal) => (
  world: { readonly source: Pick<ReturnType<typeof parseWorldSource>, 'id' | 'entryImports'> },
  archetypes: readonly string[],
  sources: {
    readonly sourcePath: string;
    readonly files: readonly DirectoryFile[];
    readonly workspace: DirectoryWorkspace;
  },
) => Promise<readonly Artifact[]>;

export interface DomainBuildExecutor {
  readonly workerModulePath: () => string;
  readonly executeWorkerTask: (task: EntryWorkerTaskInput) => Promise<EntryWorkerTaskResult>;
  readonly createWorldNpcCompiler?: WorldNpcCompilerFactory;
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

const startEntryPoolWorker = <TTask, TResult>(
  execute: (task: TTask) => Promise<TResult>,
  byteViews: (value: TResult) => Iterable<Uint8Array>,
): void => {
  if (!parentPort) return;
  parentPort.on('message', (msg: { id: number; payload: TTask }) => {
    void execute(msg.payload).then(
      (value) => {
        parentPort!.postMessage(
          { id: msg.id, ok: true, value },
          collectOwnedTransfers(byteViews(value)),
        );
      },
      (error: unknown) =>
        parentPort!.postMessage({ id: msg.id, ok: false, ...failureMessage(error) }),
    );
  });
};

export const bootstrapEntryWorker = <TTask, TResult>(
  moduleFilename: string,
  execute: (task: TTask) => Promise<TResult>,
  byteViews: (value: TResult) => Iterable<Uint8Array>,
): void => {
  if (
    !isMainThread &&
    workerData &&
    typeof workerData === 'object' &&
    'ashfoxPoolWorker' in workerData &&
    (workerData as { ashfoxPoolWorker?: unknown }).ashfoxPoolWorker === true &&
    (moduleFilename.endsWith('.ts') ||
      (workerData as { ashfoxPoolEval?: unknown }).ashfoxPoolEval === true)
  ) {
    startEntryPoolWorker(execute, byteViews);
  }
};
