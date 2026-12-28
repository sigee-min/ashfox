import {
  collectModelCueTarget,
  type AshfoxSettingsOverride,
  type DirectoryFile,
  type ModelDamageStateMeta,
} from '@ashfox/engine-core/exports/nonWorld';
import { checkNonWorldSnapshot } from '../bundle/compileCore';
import { BuildFailure, type FailureDiagnostic } from '../bundle/contract';
import { openModelProject } from '../bundle/delivery/model';
import {
  NON_WORLD_DELIVERY_REGISTRY,
  deliverNonWorldTarget,
  prepareNonWorldDelivery,
} from '../bundle/delivery/nonWorld';
import {
  LINEAGE_PLACEHOLDER_KEY,
  type NonWorldWorkerTaskInput,
  type NonWorldWorkerTaskResult,
  type TargetOutput,
} from './workerCore';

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
  task: {
    readonly configuration: string;
    readonly files: readonly DirectoryFile[];
    readonly settings?: AshfoxSettingsOverride;
  },
) => {
  const product = checkNonWorldSnapshot(task, task.settings).products[0]!;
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
    task.settings,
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

export const modelBuild = { 'build-model': runBuildModelTask };
export const spriteBuild = { 'build-sprite': runBuildSpriteTask };
export const structureBuild = { 'build-structure': runBuildStructureTask };
