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
  replyNonWorldByteViews,
  runBuildSoundTask,
  startEntryPoolWorker,
  type EntryWorkerTaskInput,
  type NonWorldWorkerTaskInput,
  type NonWorldWorkerTaskResult,
  type TargetOutput,
} from './workerCore';

if (!isMainThread) {
  void waitForMeshoptEncoder();
}

const runCheckNonWorldTask = (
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

const runBuildSpriteTask = async (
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

const runBuildStructureTask = async (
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

const runBuildModelTask = async (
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

type BuildKind = Exclude<NonWorldWorkerTaskInput['kind'], 'check-entry'>;
type BuildTask<K extends BuildKind> = Extract<NonWorldWorkerTaskInput, { readonly kind: K }>;
type BuildHandler<K extends BuildKind> = (
  task: BuildTask<K>,
) => Promise<NonWorldWorkerTaskResult> | NonWorldWorkerTaskResult;

const bindBuild = <K extends BuildKind>(kind: K, run: BuildHandler<NoInfer<K>>) =>
  Object.freeze({ kind, run });

export const modelBuild = bindBuild('build-model', runBuildModelTask);
export const spriteBuild = bindBuild('build-sprite', runBuildSpriteTask);
export const structureBuild = bindBuild('build-structure', runBuildStructureTask);
export const soundBuild = bindBuild('build-sound', runBuildSoundTask);
// Keep the VFX compiler out of every other narrow entry's dependency graph.
export const bindVfxBuild = (run: BuildHandler<'build-vfx'>) => bindBuild('build-vfx', run);

const matchesBuild = <K extends BuildKind>(
  task: EntryWorkerTaskInput,
  kind: K,
): task is BuildTask<K> => task.kind === kind;

export const createNonWorldWorker = <K extends BuildKind>(
  build: Readonly<{ kind: K; run: BuildHandler<K> }>,
) => {
  const executeWorkerTask = async (
    task: EntryWorkerTaskInput,
  ): Promise<NonWorldWorkerTaskResult> => {
    await waitForMeshoptEncoder();
    if (task.kind === 'check-entry') return runCheckNonWorldTask(task);
    if (matchesBuild(task, build.kind)) return build.run(task);
    throw new BuildFailure(
      'build.worker',
      `Build entry does not support task kind "${task.kind}"`,
      3,
    );
  };
  const startPoolWorker = (): void =>
    startEntryPoolWorker(executeWorkerTask, replyNonWorldByteViews);
  return Object.freeze({ executeWorkerTask, startPoolWorker });
};
