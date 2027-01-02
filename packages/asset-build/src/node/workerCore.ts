import {
  isMarkedAsUntransferable,
  isMainThread,
  parentPort,
  type MessagePort,
} from 'node:worker_threads';
import { compileSoundRecipe, type SoundProduct } from '@ashfox/audio-core';
import {
  waitForMeshoptEncoder,
  collectModelCueTarget,
  vfxExportWarnings,
} from '@ashfox/engine-core/exports/nonWorld';
import type {
  AshfoxSettingsOverride,
  DirectoryFile,
  PreparedVfxEntry,
  PreparedAssetModules,
  BuildModuleGraph,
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
import type {
  DeliveryTarget,
  ProductKind,
  NonWorldCompiledProduct,
} from '../bundle/delivery/contract';
import { inspectModelPerformance } from '../bundle/delivery/model';
import { assertSoundGate } from '../bundle/delivery/sound';
import { failureMessage } from '../bundle/failure';
import { checkNonWorldSnapshot } from '../bundle/compileCore';
import './nodeHash';
import type { GroundReply, GroundTask } from '../bundle/regional/gate';
import type { TerrainEncodeRequest, TerrainEncodeResponse } from './terrainEncodeWorker';
import type { SharedInput } from './sharedInput';
import type { EncodedStructureArchetype } from '@ashfox/engine-core/exports/regional';
import type { RegionalTileReply, RegionalTileTask } from './regionalTileTask';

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
  | (TargetTaskBase & {
      readonly kind: 'build-sprite';
      readonly settings?: AshfoxSettingsOverride;
    })
  | (TargetTaskBase & {
      readonly kind: 'build-structure';
      readonly settings?: AshfoxSettingsOverride;
    })
  | (TargetTaskBase & {
      readonly kind: 'build-model';
      readonly damageState?: ModelDamageStateMeta;
    })
  | {
      readonly kind: 'build-vfx';
      readonly prepared: PreparedVfxEntry;
      readonly targets: readonly TargetExportSpec[];
    };

/** What the structures of one world are solved in. */
export interface StructureWorkspace extends SnapshotTaskBase {
  readonly cache: DiskCacheContext;
  readonly settings?: AshfoxSettingsOverride;
}
export interface PrepareStructures {
  readonly kind: 'prepare-structures';
  readonly path: string;
  readonly destination: string;
  readonly workspace: SharedInput;
}
export interface PreparedStructures {
  readonly kind: 'prepare-structures';
  readonly bytes: number;
}
export interface EncodeStructureArchetypeTask {
  readonly kind: 'encode-structure-archetype';
  readonly id: string;
  readonly file: string;
  readonly delivered: boolean;
  readonly layers: readonly number[];
  readonly editable: boolean;
  readonly clustered: boolean;
  readonly definitions: readonly (readonly [
    string,
    { readonly id: string; readonly state: number },
  ])[];
  readonly cache: DiskCacheContext;
}
export interface EncodeStructureArchetypeReply {
  readonly kind: 'encode-structure-archetype';
  readonly encoded: EncodedStructureArchetype;
  readonly stats: {
    readonly hits: number;
    readonly misses: number;
    readonly rebuiltBytes: number;
    readonly elapsedMs: number;
  };
}
export interface BuildWorldTaskInput extends TargetTaskBase {
  readonly packModules: ReturnType<BuildModuleGraph['packs']>;
  readonly structures?: ReadonlyMap<string, string>;
  readonly kind: 'build-world';
  readonly root: string;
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
  | { readonly kind: 'world-generation'; readonly warnings: readonly FailureDiagnostic[] }
  | {
      readonly kind: 'build-sound';
      readonly sounds: readonly SoundProduct[];
      readonly audit: {
        readonly targetName: string;
        readonly passed: true;
      } | null;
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
  readonly executeWorkerTask: <T extends EntryWorkerTaskInput | PrepareStructures>(
    task: T,
    signal?: AbortSignal,
  ) => Promise<Reply<T>>;
}

const fullExecutorBox: { current: DomainBuildExecutor | null } = {
  current: null,
};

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

export const projectCheckReply = (
  product: NonWorldCompiledProduct,
): Extract<NonWorldWorkerTaskResult, { readonly kind: 'check-entry' }> => {
  return {
    kind: 'check-entry',
    productKind: product.kind,
    entry: product.entry,
    ...(product.kind === 'structure' ? { audit: product.structure.audit } : {}),
    ...(product.kind === 'vfx' ? { warnings: vfxExportWarnings(product) } : {}),
    ...(product.kind === 'model'
      ? {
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

export const soundBuild = { 'build-sound': runBuildSoundTask };

export type WorkerTaskInput =
  | EntryWorkerTaskInput
  | RegionalTileTask
  | GroundTask
  | TerrainEncodeRequest
  | PrepareStructures
  | EncodeStructureArchetypeTask;
type Reply<T extends WorkerTaskInput> = T extends PrepareStructures
  ? PreparedStructures
  : T extends TerrainEncodeRequest
    ? TerrainEncodeResponse
    : T extends GroundTask
      ? GroundReply
      : T extends RegionalTileTask
        ? RegionalTileReply
        : T extends EncodeStructureArchetypeTask
          ? EncodeStructureArchetypeReply
          : NonWorldWorkerTaskResult;
type Handler<T extends WorkerTaskInput> = (
  task: T,
  signal?: AbortSignal,
) => Reply<T> | Promise<Reply<T>>;
type BuildHandlers = {
  [T in Exclude<WorkerTaskInput, { kind: 'check-entry' }> as T['kind']]: Handler<T>;
};

export const createWorker = <T extends WorkerTaskInput = EntryWorkerTaskInput>(
  builds: WorkerTaskInput extends T ? BuildHandlers : Partial<BuildHandlers>,
) => {
  if (!isMainThread) void waitForMeshoptEncoder();
  const runCheckNonWorldTask = async (task: Extract<WorkerTaskInput, { kind: 'check-entry' }>) => {
    const product = checkNonWorldSnapshot(task, task.settings).products[0]!;
    if (product.kind === 'model' && product.model.explicitBudget)
      await inspectModelPerformance(product, LINEAGE_PLACEHOLDER_KEY);
    return projectCheckReply(product);
  };
  const handlers = { ...builds, 'check-entry': runCheckNonWorldTask };
  const executeWorkerTask = async (task: T, signal?: AbortSignal): Promise<Reply<T>> => {
    const kind = task?.kind;
    if (typeof kind !== 'string' || !Object.hasOwn(handlers, kind))
      throw new BuildFailure('build.worker', `Build entry does not support task kind "${kind}"`, 3);
    await waitForMeshoptEncoder();
    const run = handlers[kind] as Handler<T>;
    return run(task, signal);
  };
  const startPoolWorker = () => {
    if (!parentPort) return;
    const parent = parentPort;
    parent.on(
      'message',
      async ({ id, payload, port }: { id: number; payload: T; port?: MessagePort }) => {
        const reply = port ?? parent;
        try {
          const value = await executeWorkerTask(payload);
          reply.postMessage({ id, ok: true, value }, collectOwnedTransfers(replyByteViews(value)));
        } catch (error) {
          reply.postMessage({ id, ok: false, ...failureMessage(error) });
        } finally {
          if (port) {
            port.close();
            parent.postMessage({ id });
          }
        }
      },
    );
  };
  return Object.freeze({ executeWorkerTask, startPoolWorker });
};

/**
 * Collect handoffs from disposable reply views; producers mark retained buffers as untransferable.
 * Repeated whole views share one handoff, and a partial view vetoes the entire backing store.
 */
const collectOwnedTransfers = (views: Iterable<Uint8Array>): ArrayBuffer[] => {
  const candidates = new Set<ArrayBuffer>();
  const borrowed = new Set<ArrayBuffer>();
  for (const view of views) {
    const buffer = view.buffer;
    if (
      !(buffer instanceof ArrayBuffer) ||
      buffer.byteLength === 0 ||
      isMarkedAsUntransferable(buffer)
    )
      continue;
    if (view.byteOffset !== 0 || view.byteLength !== buffer.byteLength) {
      candidates.delete(buffer);
      borrowed.add(buffer);
    } else if (!borrowed.has(buffer)) {
      candidates.add(buffer);
    }
  }
  return [...candidates];
};

function* replyByteViews(value: Reply<WorkerTaskInput>): IterableIterator<Uint8Array> {
  switch (value.kind) {
    case 'world-generation':
    case 'prepare-structures':
    case 'check-entry':
    case 'check-regional-ground':
      return;
    case 'encode-layer':
      yield value.bytes;
      return;
    case 'encode-structure-archetype':
      for (const part of value.encoded.fragments) yield part.bytes;
      if (value.encoded.voxels) yield* value.encoded.voxels.slices;
      return;
    case 'build-regional-tile':
      // Only the receiving walk retains the tile. Pool jobs have no edit history.
      yield value.built.glb;
      if (value.built.voxels) yield* value.built.voxels.slices;
      for (const file of value.built.sidecars) yield file.bytes;
      return;
    case 'build-entry':
      for (const target of value.targets) {
        for (const file of target.files) yield file.bytes;
      }
      return;
    case 'build-sound':
      for (const sound of value.sounds) yield sound.wav;
      return;
    default: {
      const unexpected: never = value;
      throw new BuildFailure('build.worker', `Unexpected worker reply ${String(unexpected)}`, 3);
    }
  }
}
