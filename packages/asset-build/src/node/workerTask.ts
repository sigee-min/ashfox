import { isMainThread, parentPort, workerData, type Transferable } from 'node:worker_threads';
import { compileSoundRecipe, type SoundProduct } from '@ashfox/audio-core';
import {
  collectModelCueTarget,
  readDirectoryWorkspace,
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
import { checkSnapshot } from '../bundle/compile';
import { failureMessage } from '../bundle/failure';
import {
  BuildFailure,
  type Artifact,
  type AssetMetadata,
  type FailureDiagnostic,
  type Snapshot,
} from '../bundle/contract';
import type { DeliveryTarget } from '../bundle/delivery/contract';
import { openModelProject } from '../bundle/delivery/model';
import { PRODUCT_DELIVERY_REGISTRY, deliverProductTarget } from '../bundle/delivery/registry';
import { assertSoundGate } from '../bundle/delivery/sound';
import './nodeHash';
import { registerPoolWorkerPath } from './workerPool';
import { runBuildVfxTask } from './workerVfx';
import { runBuildWorldTask } from './workerWorld';
import {
  runBuildWorldChunkTask,
  type BuildWorldChunkInput,
  type BuildWorldChunkOutput,
} from './worldChunkTask';

export interface TargetExportSpec extends DeliveryTarget {
  readonly directory: string;
}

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
  | {
      readonly kind: 'sound-variant';
      readonly entryPath: string;
      readonly resolvedRecipe: Readonly<Record<string, unknown>>;
      readonly variantId?: string;
    }
  | {
      readonly kind: 'sound-audit';
      readonly targetName: string;
      readonly sounds: readonly SoundProduct[];
    }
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
      readonly targetNames: readonly string[];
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

type WorkerTaskResult =
  | { readonly kind: 'sound-variant'; readonly sounds: readonly SoundProduct[] }
  | { readonly kind: 'sound-audit' }
  | {
      readonly kind: 'check-entry';
      readonly productKind: 'model' | 'sprite' | 'sound' | 'structure' | 'vfx' | 'world';
      readonly entry: WorkspaceEntrySelector;
      readonly audit?: StructureAuditReport;
      readonly pkgInterfaces?: readonly PackageInterfaceDigest[];
      readonly cueSummary?: WorkspaceCueModelTarget;
      readonly warnings?: readonly FailureDiagnostic[];
    }
  | {
      readonly kind: 'build-entry';
      readonly productKind: 'model' | 'sprite' | 'structure' | 'vfx';
      readonly metadata: AssetMetadata;
      readonly audit?: StructureAuditReport;
      readonly pkgInterfaces?: readonly PackageInterfaceDigest[];
      readonly cueSummary?: WorkspaceCueModelTarget;
      readonly warnings?: readonly FailureDiagnostic[];
      readonly targets: readonly TargetOutput[];
    }
  | Awaited<ReturnType<typeof runBuildWorldTask>>
  | BuildWorldChunkOutput;

const LINEAGE_PLACEHOLDER_KEY = '0000000000000000000000000000000000000000000000000000000000000000';

const makeSubSnapshot = (configuration: string, files: readonly DirectoryFile[]): Snapshot => ({
  input: '.ashfoxworkspace',
  root: '',
  configuration,
  config: readDirectoryWorkspace(configuration),
  files,
  hash: '',
});

const runSoundVariantTask = (
  task: Extract<WorkerTaskInput, { readonly kind: 'sound-variant' }>,
): WorkerTaskResult => {
  if (task.variantId === undefined) {
    return {
      kind: 'sound-variant',
      sounds: compileSoundRecipe(task.resolvedRecipe, task.entryPath),
    };
  }
  const rawVariants = Array.isArray(task.resolvedRecipe.variants)
    ? (task.resolvedRecipe.variants as readonly Record<string, unknown>[])
    : [];
  const variant = rawVariants.find((v) => v.id === task.variantId);
  if (!variant) throw new BuildFailure('sound.variant', `Missing variant ${task.variantId}`, 3);
  const products = compileSoundRecipe(
    { ...task.resolvedRecipe, variants: [variant] },
    task.entryPath,
  );
  return { kind: 'sound-variant', sounds: [products[0]!] };
};

const runSoundAuditTask = (
  task: Extract<WorkerTaskInput, { readonly kind: 'sound-audit' }>,
): WorkerTaskResult => {
  assertSoundGate(task.targetName, task.sounds);
  return { kind: 'sound-audit' };
};

const runCheckEntryTask = (
  task: Extract<WorkerTaskInput, { readonly kind: 'check-entry' }>,
): WorkerTaskResult => {
  const product = checkSnapshot(makeSubSnapshot(task.configuration, task.files), task.settings)
    .products[0]!;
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
  const product = checkSnapshot(makeSubSnapshot(task.configuration, task.files)).products[0]!;
  if (product.kind !== 'sprite') throw new BuildFailure('workspace.compile', 'Expected sprite', 3);
  const targets: TargetOutput[] = [];
  for (const targetName of task.targetNames) {
    const delivered = await deliverProductTarget({ name: targetName, format: 'png' }, product, {
      buildKey: LINEAGE_PLACEHOLDER_KEY,
      ...(task.settings ? { settings: task.settings } : {}),
    });
    targets.push({ targetName, files: delivered.files });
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
  const product = checkSnapshot(makeSubSnapshot(task.configuration, task.files)).products[0]!;
  if (product.kind !== 'structure') {
    throw new BuildFailure('workspace.compile', 'Expected structure', 3);
  }
  const targets: TargetOutput[] = [];
  const warnings: FailureDiagnostic[] = [];
  for (const target of task.targets) {
    const delivered = await deliverProductTarget(target, product, {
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
  const rawProduct = checkSnapshot(makeSubSnapshot(task.configuration, task.files)).products[0]!;
  if (rawProduct.kind !== 'model') throw new BuildFailure('workspace.compile', 'Expected model', 3);
  const product = withVariantDamageState(rawProduct, task.damageState);
  const firstTargetName = task.targets[0]?.name ?? product.entry.entryName;
  PRODUCT_DELIVERY_REGISTRY.model.assertGate(firstTargetName, product);
  const opened = openModelProject(rawProduct, LINEAGE_PLACEHOLDER_KEY);
  const targets: TargetOutput[] = [];
  const warnings: FailureDiagnostic[] = [];
  for (const target of task.targets) {
    const delivered = await deliverProductTarget(target, product, {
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
  'sound-variant': runSoundVariantTask,
  'sound-audit': runSoundAuditTask,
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

const collectReplyTransfers = (value: WorkerTaskResult): Transferable[] => {
  if (value.kind !== 'build-world-chunk') return [];
  const out: Transferable[] = [];
  const seen = new Set<ArrayBuffer>();
  const add = (bytes: Uint8Array): void => {
    const buf = bytes.buffer;
    if (
      buf instanceof ArrayBuffer &&
      bytes.byteOffset === 0 &&
      bytes.byteLength === buf.byteLength &&
      !seen.has(buf)
    ) {
      seen.add(buf);
      out.push(buf);
    }
  };
  for (const chunk of value.chunks) {
    add(chunk.glbBytes);
    add(chunk.heightBinBytes);
    add(chunk.navBinBytes);
    if (chunk.subBinBytes) add(chunk.subBinBytes);
  }
  return out;
};

export const startPoolWorker = (): void => {
  if (!parentPort) return;
  parentPort.on('message', (msg: { id: number; payload: WorkerTaskInput }) => {
    void executeWorkerTask(msg.payload).then(
      (value) => {
        const transfers = collectReplyTransfers(value);
        if (transfers.length > 0)
          parentPort!.postMessage({ id: msg.id, ok: true, value }, transfers);
        else parentPort!.postMessage({ id: msg.id, ok: true, value });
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
