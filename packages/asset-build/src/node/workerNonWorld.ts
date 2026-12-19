import { isMainThread } from 'node:worker_threads';
import {
  collectModelCueTarget,
  waitForMeshoptEncoder,
  type DirectoryFile,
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
import { projectCheckReply } from './checkReply';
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
  return projectCheckReply(product);
};

const deliverNonWorldTargets = async (
  audited: ReturnType<typeof prepareNonWorldDelivery>,
  targets: readonly Extract<
    NonWorldWorkerTaskInput,
    { readonly targets: unknown }
  >['targets'][number][],
  context: Parameters<typeof deliverNonWorldTarget>[2],
) => {
  const outputs: TargetOutput[] = [];
  const warnings: FailureDiagnostic[] = [];
  for (const target of targets) {
    const delivered = await deliverNonWorldTarget(audited, target, context);
    warnings.push(...delivered.warnings);
    outputs.push({
      targetName: target.name,
      files: delivered.files,
      ...(delivered.lineageTemplate && { lineageTemplate: delivered.lineageTemplate }),
      ...(delivered.performance && { performance: delivered.performance }),
      ...(delivered.diagnostics && { diagnostics: delivered.diagnostics }),
    });
  }
  return { targets: outputs, ...(warnings.length > 0 && { warnings }) };
};

const compileNonWorldEntry = <K extends 'sprite' | 'structure' | 'model'>(
  kind: K,
  task: { readonly configuration: string; readonly files: readonly DirectoryFile[] },
) => {
  const product = checkNonWorldSnapshot(makeTransientSnapshot(task.configuration, task.files))
    .products[0]!;
  if (product.kind !== kind) throw new BuildFailure('workspace.compile', `Expected ${kind}`, 3);
  return product as Extract<typeof product, { readonly kind: K }>;
};

const runBuildSpriteTask = async (
  task: Extract<NonWorldWorkerTaskInput, { readonly kind: 'build-sprite' }>,
): Promise<NonWorldWorkerTaskResult> => {
  const product = compileNonWorldEntry('sprite', task);
  const audited = prepareNonWorldDelivery(
    product,
    task.targets[0]?.name ?? product.entry.entryName,
    task.settings,
  );
  const { targets } = await deliverNonWorldTargets(audited, task.targets, {
    buildKey: LINEAGE_PLACEHOLDER_KEY,
  });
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
  const product = compileNonWorldEntry('structure', task);
  const audited = prepareNonWorldDelivery(
    product,
    task.targets[0]?.name ?? product.entry.entryName,
  );
  return {
    kind: 'build-entry',
    productKind: 'structure',
    metadata: NON_WORLD_DELIVERY_REGISTRY.structure.buildMetadata(product),
    audit: product.structure.audit,
    ...(await deliverNonWorldTargets(audited, task.targets, {
      buildKey: LINEAGE_PLACEHOLDER_KEY,
      extractLineage: true,
    })),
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
  const rawProduct = compileNonWorldEntry('model', task);
  const product = withVariantDamageState(rawProduct, task.damageState);
  const audited = prepareNonWorldDelivery(
    product,
    task.targets[0]?.name ?? product.entry.entryName,
  );
  const opened = openModelProject(rawProduct, LINEAGE_PLACEHOLDER_KEY);
  return {
    kind: 'build-entry',
    productKind: 'model',
    metadata: NON_WORLD_DELIVERY_REGISTRY.model.buildMetadata(product),
    cueSummary: collectModelCueTarget(
      product.entry.entryName,
      product.sourcePath,
      product.model,
      product.hooks,
      product.telemetry?.anchors?.map((a) => a.id),
    ),
    ...(await deliverNonWorldTargets(audited, task.targets, {
      buildKey: LINEAGE_PLACEHOLDER_KEY,
      extractLineage: true,
      resolveModelProject: () => opened,
    })),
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
