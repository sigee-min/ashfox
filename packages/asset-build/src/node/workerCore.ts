import { parentPort } from 'node:worker_threads';
import { compileSoundRecipe, type SoundProduct } from '@ashfox/audio-core';
import type {
  WorldModelBinding,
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
import type { BuildWorldChunkInput, BuildWorldChunkOutput } from './worldChunkTask';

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

interface EntryBuildTaskBase {
  readonly configuration: string;
  readonly files: readonly DirectoryFile[];
  readonly targets: readonly TargetExportSpec[];
}

interface CompiledBuildTaskExtras {
  readonly model: { readonly damageState?: ModelDamageStateMeta };
  readonly sprite: { readonly settings?: AshfoxSettingsOverride };
  readonly structure: Record<never, never>;
  readonly vfx: Record<never, never>;
  readonly world: {
    readonly settings?: AshfoxSettingsOverride;
    readonly chunkWorkers?: number;
  };
}

export type NonWorldCompiledBuildKind = Exclude<keyof CompiledBuildTaskExtras, 'world'>;
export type CompiledBuildTask<
  K extends keyof CompiledBuildTaskExtras = keyof CompiledBuildTaskExtras,
> = {
  readonly [P in K]: EntryBuildTaskBase & {
    readonly kind: `build-${P}`;
  } & CompiledBuildTaskExtras[P];
}[K];

export interface CheckEntryTaskInput {
  readonly kind: 'check-entry';
  readonly configuration: string;
  readonly files: readonly DirectoryFile[];
  readonly settings?: AshfoxSettingsOverride;
}

export type NonWorldBuildTaskInput =
  BuildSoundTaskInput | CompiledBuildTask<NonWorldCompiledBuildKind>;
export type EntryWorkerTaskInput =
  CheckEntryTaskInput | NonWorldBuildTaskInput | CompiledBuildTask<'world'>;
export type WorkerTaskInput = EntryWorkerTaskInput | BuildWorldChunkInput;

export type BuildEntryReply = {
  readonly [K in NonWorldCompiledBuildKind]: {
    readonly kind: 'build-entry';
    readonly productKind: K;
    readonly metadata: MetadataByKind[K];
    readonly audit?: StructureAuditReport;
    readonly cueSummary?: WorkspaceCueModelTarget;
    readonly warnings?: readonly FailureDiagnostic[];
    readonly targets: readonly TargetOutput[];
  };
}[NonWorldCompiledBuildKind];

export interface BuildWorldReply {
  readonly kind: 'build-world';
  readonly models: readonly WorldModelBinding[];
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
      readonly cueSummary?: WorkspaceCueModelTarget;
      readonly warnings?: readonly FailureDiagnostic[];
    }
  | BuildEntryReply;

export type EntryWorkerTaskResult = NonWorldWorkerTaskResult | BuildWorldReply;
export type WorkerTaskResult = EntryWorkerTaskResult | BuildWorldChunkOutput;

export type WorldNpcCompilerFactory = (signal?: AbortSignal) => (
  world: { readonly source: Pick<ReturnType<typeof parseWorldSource>, 'id' | 'entryImports'> },
  models: readonly WorldModelBinding[],
  sources: {
    readonly sourcePath: string;
    readonly files: readonly DirectoryFile[];
    readonly workspace: DirectoryWorkspace;
  },
) => Promise<readonly Artifact[]>;

export interface DomainBuildExecutor {
  readonly workerModulePath: string;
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

/** Single byte-ownership enumerator shared by every narrow and full worker entry. */
function* replyByteViews(value: WorkerTaskResult): IterableIterator<Uint8Array> {
  switch (value.kind) {
    case 'build-entry':
    case 'build-world':
      for (const target of value.targets) {
        for (const file of target.files) yield file.bytes;
      }
      return;
    case 'build-sound':
      for (const sound of value.sounds) yield sound.wav;
      return;
    case 'build-world-chunk':
      for (const chunk of value.chunks) {
        yield chunk.draft.binary;
        yield chunk.heightBinBytes;
        yield chunk.navBinBytes;
        if (chunk.subBinBytes) yield chunk.subBinBytes;
      }
      return;
    case 'check-entry':
      return;
    default: {
      const unexpected: never = value;
      throw new BuildFailure('build.worker', `Unexpected worker reply ${String(unexpected)}`, 3);
    }
  }
}

export const startEntryPoolWorker = <TTask, TResult extends WorkerTaskResult>(
  execute: (task: TTask) => Promise<TResult>,
): void => {
  if (!parentPort) return;
  parentPort.on('message', (msg: { id: number; payload: TTask }) => {
    void execute(msg.payload).then(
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
