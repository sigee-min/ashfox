import { isMainThread } from 'node:worker_threads';
import {
  collectModelCueTarget,
  vfxExportWarnings,
  waitForMeshoptEncoder,
  type ModelDamageStateMeta,
} from '@ashfox/engine-core/exports/nonWorld';
import { checkNonWorldSnapshot, makeTransientSnapshot } from '../bundle/compileCore';
import { BuildFailure, type FailureDiagnostic } from '../bundle/contract';
import { openModelProject } from '../bundle/delivery/model';
import {
  NON_WORLD_DELIVERY_REGISTRY,
  deliverNonWorldTarget,
  prepareNonWorldDelivery,
} from '../bundle/delivery/nonWorld';
import './nodeHash';
import {
  LINEAGE_PLACEHOLDER_KEY,
  runBuildSoundTask,
  type EntryWorkerTaskInput,
  type EntryWorkerTaskResult,
  type NonWorldWorkerTaskInput,
  type NonWorldWorkerTaskResult,
  type TargetOutput,
} from './workerCore';
import { runBuildVfxTask } from './workerVfx';

if (!isMainThread) {
  void waitForMeshoptEncoder();
}

export const runCheckNonWorldTask = (
  task: Extract<NonWorldWorkerTaskInput, { readonly kind: 'check-entry' }>,
): NonWorldWorkerTaskResult => {
  const product = checkNonWorldSnapshot(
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

export const runBuildSpriteTask = async (
  task: Extract<NonWorldWorkerTaskInput, { readonly kind: 'build-sprite' }>,
): Promise<NonWorldWorkerTaskResult> => {
  const product = checkNonWorldSnapshot(makeTransientSnapshot(task.configuration, task.files))
    .products[0]!;
  if (product.kind !== 'sprite') throw new BuildFailure('workspace.compile', 'Expected sprite', 3);
  const firstTargetName = task.targets[0]?.name ?? product.entry.entryName;
  const audited = prepareNonWorldDelivery(product, firstTargetName, task.settings);
  const targets: TargetOutput[] = [];
  for (const target of task.targets) {
    const delivered = await deliverNonWorldTarget(audited, target, {
      buildKey: LINEAGE_PLACEHOLDER_KEY,
    });
    targets.push({ targetName: target.name, files: delivered.files });
  }
  return {
    kind: 'build-entry',
    productKind: 'sprite',
    metadata: NON_WORLD_DELIVERY_REGISTRY.sprite.buildMetadata(product),
    targets,
  };
};

export const runBuildStructureTask = async (
  task: Extract<NonWorldWorkerTaskInput, { readonly kind: 'build-structure' }>,
): Promise<NonWorldWorkerTaskResult> => {
  const product = checkNonWorldSnapshot(makeTransientSnapshot(task.configuration, task.files))
    .products[0]!;
  if (product.kind !== 'structure') {
    throw new BuildFailure('workspace.compile', 'Expected structure', 3);
  }
  const firstTargetName = task.targets[0]?.name ?? product.entry.entryName;
  const audited = prepareNonWorldDelivery(product, firstTargetName);
  const targets: TargetOutput[] = [];
  const warnings: FailureDiagnostic[] = [];
  for (const target of task.targets) {
    const delivered = await deliverNonWorldTarget(audited, target, {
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
    metadata: NON_WORLD_DELIVERY_REGISTRY.structure.buildMetadata(product),
    audit: product.structure.audit,
    ...(warnings.length > 0 ? { warnings } : {}),
    targets,
  };
};

const withVariantDamageState = <
  T extends Extract<
    ReturnType<typeof checkNonWorldSnapshot>['products'][number],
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

export const runBuildModelTask = async (
  task: Extract<NonWorldWorkerTaskInput, { readonly kind: 'build-model' }>,
): Promise<NonWorldWorkerTaskResult> => {
  const rawProduct = checkNonWorldSnapshot(makeTransientSnapshot(task.configuration, task.files))
    .products[0]!;
  if (rawProduct.kind !== 'model') throw new BuildFailure('workspace.compile', 'Expected model', 3);
  const product = withVariantDamageState(rawProduct, task.damageState);
  const firstTargetName = task.targets[0]?.name ?? product.entry.entryName;
  const audited = prepareNonWorldDelivery(product, firstTargetName);
  const opened = openModelProject(rawProduct, LINEAGE_PLACEHOLDER_KEY);
  const targets: TargetOutput[] = [];
  const warnings: FailureDiagnostic[] = [];
  for (const target of task.targets) {
    const delivered = await deliverNonWorldTarget(audited, target, {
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
    metadata: NON_WORLD_DELIVERY_REGISTRY.model.buildMetadata(product),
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

export type NonWorldTaskHandlerMap = Partial<{
  readonly [K in NonWorldWorkerTaskInput['kind']]: (
    task: Extract<NonWorldWorkerTaskInput, { readonly kind: K }>,
  ) => Promise<NonWorldWorkerTaskResult> | NonWorldWorkerTaskResult;
}>;

export const executeNonWorldHandlers = async (
  handlers: NonWorldTaskHandlerMap,
  task: EntryWorkerTaskInput,
): Promise<EntryWorkerTaskResult> => {
  await waitForMeshoptEncoder();
  const handler =
    task.kind === 'build-world'
      ? undefined
      : (handlers[task.kind] as
          | ((
              input: EntryWorkerTaskInput,
            ) => Promise<NonWorldWorkerTaskResult> | NonWorldWorkerTaskResult)
          | undefined);
  if (!handler) {
    throw new BuildFailure(
      'build.worker',
      `Build entry does not support task kind "${task.kind}"`,
      3,
    );
  }
  return handler(task);
};

export const ALL_NON_WORLD_HANDLERS: NonWorldTaskHandlerMap = Object.freeze({
  'build-sound': runBuildSoundTask,
  'check-entry': runCheckNonWorldTask,
  'build-sprite': runBuildSpriteTask,
  'build-structure': runBuildStructureTask,
  'build-vfx': runBuildVfxTask,
  'build-model': runBuildModelTask,
});

export { runBuildSoundTask, runBuildVfxTask };
