import { isMainThread, parentPort, workerData } from 'node:worker_threads';
import { compileSoundRecipe, type SoundProduct } from '@ashfox/audio-core';
import {
  collectModelCueTarget,
  vfxExportWarnings,
  waitForMeshoptEncoder,
  type AshfoxSettingsOverride,
  type DirectoryFile,
  type GlbPerformanceMetrics,
  type ModelDamageStateMeta,
  type StructureAuditReport,
  type WorkspaceCueModelTarget,
  type WorkspaceEntrySelector,
} from '@ashfox/engine-core';

if (!isMainThread) {
  void waitForMeshoptEncoder();
}
import { checkSnapshot, makeTransientSnapshot } from '../bundle/compile';
import { failureMessage } from '../bundle/failure';
import {
  BuildFailure,
  type Artifact,
  type MetadataByKind,
  type FailureDiagnostic,
} from '../bundle/contract';
import type { DeliveryTarget, ProductKind } from '../bundle/delivery/contract';
import { openModelProject } from '../bundle/delivery/model';
import {
  PRODUCT_DELIVERY_REGISTRY,
  deliverAuditedTarget,
  prepareProductDelivery,
} from '../bundle/delivery/registry';
import { assertSoundGate } from '../bundle/delivery/sound';
import './nodeHash';
import { collectOwnedTransfers, registerPoolWorkerPath } from './workerPool';
import { runBuildVfxTask } from './workerVfx';
import { runBuildWorldTask } from './workerWorld';
import {
  runBuildWorldChunkTask,
  type BuildWorldChunkInput,
  type BuildWorldChunkOutput,
} from './worldChunkTask';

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

export type WorkerTaskInput =
  | ({
      readonly kind: 'build-sound';
      readonly entryPath: string;
      readonly resolvedRecipe: Readonly<Record<string, unknown>>;
    } & (
      | { readonly auditTarget: string; readonly variantId?: never }
      | { readonly auditTarget: null; readonly variantId?: string }
    ))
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
    }
  | {
      readonly kind: 'build-world';
      readonly configuration: string;
      readonly files: readonly DirectoryFile[];
      readonly targets: readonly TargetExportSpec[];
      readonly settings?: AshfoxSettingsOverride;
      readonly chunkWorkers?: number;
    }
  | BuildWorldChunkInput;

type WorkerBuildKind = Exclude<ProductKind, 'sound' | 'world'>;

type BuildEntryReply = {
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

type WorkerTaskResult =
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
  | BuildEntryReply
  | Awaited<ReturnType<typeof runBuildWorldTask>>
  | BuildWorldChunkOutput;

const LINEAGE_PLACEHOLDER_KEY = '0000000000000000000000000000000000000000000000000000000000000000';

const resolveSoundTaskRecipe = (
  task: Extract<WorkerTaskInput, { readonly kind: 'build-sound' }>,
): Readonly<Record<string, unknown>> => {
  if (task.variantId === undefined) return task.resolvedRecipe;
  const rawVariants = Array.isArray(task.resolvedRecipe.variants)
    ? (task.resolvedRecipe.variants as readonly Record<string, unknown>[])
    : [];
  const variant = rawVariants.find((v) => v.id === task.variantId);
  if (!variant) throw new BuildFailure('sound.variant', `Missing variant ${task.variantId}`, 3);
  return { ...task.resolvedRecipe, variants: [variant] };
};

const runBuildSoundTask = (
  task: Extract<WorkerTaskInput, { readonly kind: 'build-sound' }>,
): WorkerTaskResult => {
  const sounds = compileSoundRecipe(resolveSoundTaskRecipe(task), task.entryPath);
  // The quality gate includes cross-variant waveform comparisons. Audit the entry while
  // all its synthesized WAVs are still owned by this worker, before handing them off.
  const targetName = task.auditTarget;
  if (targetName !== null) assertSoundGate(targetName, sounds);
  return {
    kind: 'build-sound',
    sounds,
    audit: targetName === null ? null : { targetName, passed: true },
  };
};

const runCheckEntryTask = (
  task: Extract<WorkerTaskInput, { readonly kind: 'check-entry' }>,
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

const runBuildSpriteTask = async (
  task: Extract<WorkerTaskInput, { readonly kind: 'build-sprite' }>,
): Promise<WorkerTaskResult> => {
  const product = checkSnapshot(makeTransientSnapshot(task.configuration, task.files)).products[0]!;
  if (product.kind !== 'sprite') throw new BuildFailure('workspace.compile', 'Expected sprite', 3);
  const firstTargetName = task.targets[0]?.name ?? product.entry.entryName;
  const audited = prepareProductDelivery(product, firstTargetName, task.settings);
  const targets: TargetOutput[] = [];
  for (const target of task.targets) {
    const delivered = await deliverAuditedTarget(audited, target, {
      buildKey: LINEAGE_PLACEHOLDER_KEY,
    });
    targets.push({ targetName: target.name, files: delivered.files });
  }
  return {
    kind: 'build-entry',
    productKind: 'sprite',
    metadata: PRODUCT_DELIVERY_REGISTRY.sprite.buildMetadata(product),
    targets,
  };
};

const runBuildStructureTask = async (
  task: Extract<WorkerTaskInput, { readonly kind: 'build-structure' }>,
): Promise<WorkerTaskResult> => {
  const product = checkSnapshot(makeTransientSnapshot(task.configuration, task.files)).products[0]!;
  if (product.kind !== 'structure') {
    throw new BuildFailure('workspace.compile', 'Expected structure', 3);
  }
  const firstTargetName = task.targets[0]?.name ?? product.entry.entryName;
  const audited = prepareProductDelivery(product, firstTargetName);
  const targets: TargetOutput[] = [];
  const warnings: FailureDiagnostic[] = [];
  for (const target of task.targets) {
    const delivered = await deliverAuditedTarget(audited, target, {
      buildKey: LINEAGE_PLACEHOLDER_KEY,
      extractLineage: true,
    });
    warnings.push(...delivered.warnings);
    targets.push({
      targetName: target.name,
      files: delivered.files,
      ...(delivered.lineageTemplate ? { lineageTemplate: delivered.lineageTemplate } : {}),
      ...(delivered.performance ? { performance: delivered.performance } : {}),
      ...(delivered.diagnostics ? { diagnostics: delivered.diagnostics } : {}),
    });
  }
  return {
    kind: 'build-entry',
    productKind: 'structure',
    metadata: PRODUCT_DELIVERY_REGISTRY.structure.buildMetadata(product),
    audit: product.structure.audit,
    ...(warnings.length > 0 ? { warnings } : {}),
    targets,
  };
};

const withVariantDamageState = <
  T extends Extract<
    ReturnType<typeof checkSnapshot>['products'][number],
    { readonly kind: 'model' }
  >,
>(
  product: T,
  damageState: ModelDamageStateMeta | undefined,
): T => {
  if (!damageState) return product;
  const baseHooks = product.hooks ?? {
    schemaVersion: 1 as const,
    assetId: product.model.name,
    schemas: [],
    anchors: [],
    volumes: [],
    cues: [],
    meta: [],
    zones: [],
  };
  return {
    ...product,
    model: Object.freeze({ ...product.model, damageState }),
    hooks: { ...baseHooks, damageState },
  };
};

const runBuildModelTask = async (
  task: Extract<WorkerTaskInput, { readonly kind: 'build-model' }>,
): Promise<WorkerTaskResult> => {
  const rawProduct = checkSnapshot(makeTransientSnapshot(task.configuration, task.files))
    .products[0]!;
  if (rawProduct.kind !== 'model') throw new BuildFailure('workspace.compile', 'Expected model', 3);
  const product = withVariantDamageState(rawProduct, task.damageState);
  const firstTargetName = task.targets[0]?.name ?? product.entry.entryName;
  const audited = prepareProductDelivery(product, firstTargetName);
  const opened = openModelProject(rawProduct, LINEAGE_PLACEHOLDER_KEY);
  const targets: TargetOutput[] = [];
  const warnings: FailureDiagnostic[] = [];
  for (const target of task.targets) {
    const delivered = await deliverAuditedTarget(audited, target, {
      buildKey: LINEAGE_PLACEHOLDER_KEY,
      extractLineage: true,
      resolveModelProject: () => opened,
    });
    warnings.push(...delivered.warnings);
    targets.push({
      targetName: target.name,
      files: delivered.files,
      ...(delivered.lineageTemplate ? { lineageTemplate: delivered.lineageTemplate } : {}),
      ...(delivered.performance ? { performance: delivered.performance } : {}),
      ...(delivered.diagnostics ? { diagnostics: delivered.diagnostics } : {}),
    });
  }
  return {
    kind: 'build-entry',
    productKind: 'model',
    metadata: PRODUCT_DELIVERY_REGISTRY.model.buildMetadata(product),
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
    ...(warnings.length > 0 ? { warnings } : {}),
    targets,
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
    case 'build-entry':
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
    case 'build-sound':
      for (const sound of value.sounds) yield sound.wav;
      return;
    case 'check-entry':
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
