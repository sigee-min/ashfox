import { isMainThread } from 'node:worker_threads';
import {
  collectModelCueTarget,
  vfxExportWarnings,
  waitForMeshoptEncoder,
  type ModelDamageStateMeta,
  type StructureAuditReport,
  type WorkspaceCueModelTarget,
} from '@ashfox/engine-core/exports/nonWorld';
import { checkNonWorldSnapshot, makeTransientSnapshot } from '../bundle/compileCore';
import { BuildFailure, type FailureDiagnostic } from '../bundle/contract';
import type { NonWorldProductByKind, NonWorldProductKind } from '../bundle/delivery/contract';
import { openModelProject } from '../bundle/delivery/model';
import {
  NON_WORLD_DELIVERY_REGISTRY,
  deliverNonWorldTarget,
  prepareNonWorldDelivery,
  type AuditedDeliveryCompileContext,
} from '../bundle/delivery/nonWorld';
import type { CompiledProduct } from '../bundle/delivery/registry';
import { DOMAIN_DESCRIPTORS } from '../entries/table';
import './nodeHash';
import {
  LINEAGE_PLACEHOLDER_KEY,
  runBuildSoundTask,
  startEntryPoolWorker,
  type BuildEntryReply,
  type CheckEntryTaskInput,
  type CompiledBuildTask,
  type EntryWorkerTaskInput,
  type NonWorldBuildTaskInput,
  type NonWorldCompiledBuildKind,
  type NonWorldWorkerTaskResult,
  type TargetOutput,
} from './workerCore';

if (!isMainThread) {
  void waitForMeshoptEncoder();
}

interface ProductExtras {
  readonly audit?: StructureAuditReport;
  readonly cueSummary?: WorkspaceCueModelTarget;
  readonly warnings?: readonly FailureDiagnostic[];
}

const withVariantDamageState = (
  product: NonWorldProductByKind['model'],
  damageState: ModelDamageStateMeta | undefined,
): NonWorldProductByKind['model'] => {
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

interface CompiledKindDescriptor<K extends NonWorldCompiledBuildKind> {
  readonly kind: K;
  readonly extractLineage?: true;
  readonly transform?: (
    product: NonWorldProductByKind[K],
    task: CompiledBuildTask<K>,
  ) => NonWorldProductByKind[K];
  readonly compileContext?: (
    rawProduct: NonWorldProductByKind[K],
  ) => Omit<AuditedDeliveryCompileContext, 'buildKey'>;
  readonly projectExtras?: (product: NonWorldProductByKind[K]) => ProductExtras;
}

const COMPILED_DESCRIPTORS: {
  readonly [K in NonWorldCompiledBuildKind]: CompiledKindDescriptor<K>;
} = Object.freeze({
  model: {
    kind: 'model',
    extractLineage: true,
    transform: (product, task) => withVariantDamageState(product, task.damageState),
    compileContext: (raw) => {
      const opened = openModelProject(raw, LINEAGE_PLACEHOLDER_KEY);
      return { extractLineage: true, resolveModelProject: () => opened };
    },
    projectExtras: (product) => ({
      cueSummary: collectModelCueTarget(
        product.entry.entryName,
        product.sourcePath,
        product.model,
        product.hooks,
        product.telemetry?.anchors?.map((a) => a.id),
      ),
    }),
  },
  sprite: { kind: 'sprite' },
  structure: {
    kind: 'structure',
    extractLineage: true,
    projectExtras: (product) => ({ audit: product.structure.audit }),
  },
  vfx: {
    kind: 'vfx',
    projectExtras: (product) => ({ warnings: vfxExportWarnings(product) }),
  },
});

export const projectCheckReply = (
  product: CompiledProduct,
): Extract<NonWorldWorkerTaskResult, { readonly kind: 'check-entry' }> => {
  const extras =
    product.kind === 'world' || product.kind === 'sound'
      ? undefined
      : (
          COMPILED_DESCRIPTORS[product.kind] as CompiledKindDescriptor<NonWorldCompiledBuildKind>
        ).projectExtras?.(product as never);
  return {
    kind: 'check-entry',
    productKind: product.kind,
    entry: product.entry,
    ...extras,
  };
};

const runCheckNonWorldTask = (task: CheckEntryTaskInput): NonWorldWorkerTaskResult =>
  projectCheckReply(
    checkNonWorldSnapshot(makeTransientSnapshot(task.configuration, task.files), task.settings)
      .products[0]!,
  );

const toTargetOutput = (
  targetName: string,
  delivered: Awaited<ReturnType<typeof deliverNonWorldTarget>>,
): TargetOutput => ({
  targetName,
  files: delivered.files,
  ...(delivered.lineageTemplate ? { lineageTemplate: delivered.lineageTemplate } : {}),
  ...(delivered.performance ? { performance: delivered.performance } : {}),
  ...(delivered.diagnostics ? { diagnostics: delivered.diagnostics } : {}),
});

const executeCompiledBuild = async <K extends NonWorldCompiledBuildKind>(
  descriptor: CompiledKindDescriptor<K>,
  task: CompiledBuildTask<K>,
): Promise<BuildEntryReply> => {
  const raw = checkNonWorldSnapshot(makeTransientSnapshot(task.configuration, task.files))
    .products[0];
  if (raw?.kind !== descriptor.kind) {
    throw new BuildFailure('workspace.compile', `Expected ${descriptor.kind}`, 3);
  }
  const typedRaw = raw as NonWorldProductByKind[K];
  const product = descriptor.transform ? descriptor.transform(typedRaw, task) : typedRaw;
  const firstTargetName = task.targets[0]?.name ?? product.entry.entryName;
  const settings = 'settings' in task ? task.settings : undefined;
  const audited = prepareNonWorldDelivery(product, firstTargetName, settings);
  const baseContext: AuditedDeliveryCompileContext = {
    buildKey: LINEAGE_PLACEHOLDER_KEY,
    ...(descriptor.extractLineage ? { extractLineage: true } : {}),
    ...descriptor.compileContext?.(typedRaw),
  };
  const targets: TargetOutput[] = [];
  const extras = descriptor.projectExtras?.(product);
  const warnings: FailureDiagnostic[] = [...(extras?.warnings ?? [])];
  for (const target of task.targets) {
    const delivered = await deliverNonWorldTarget(audited, target, baseContext);
    warnings.push(...delivered.warnings);
    targets.push(toTargetOutput(target.name, delivered));
  }
  const metadata = (
    NON_WORLD_DELIVERY_REGISTRY[descriptor.kind].buildMetadata as (
      p: NonWorldProductByKind[K],
    ) => BuildEntryReply['metadata']
  )(product);
  return {
    kind: 'build-entry',
    productKind: descriptor.kind,
    metadata,
    ...(extras?.audit ? { audit: extras.audit } : {}),
    ...(extras?.cueSummary ? { cueSummary: extras.cueSummary } : {}),
    ...(warnings.length > 0 ? { warnings } : {}),
    targets,
  } as BuildEntryReply;
};

export const executeNonWorldBuildTask = (
  task: NonWorldBuildTaskInput,
): Promise<NonWorldWorkerTaskResult> | NonWorldWorkerTaskResult => {
  if (task.kind === 'build-sound') return runBuildSoundTask(task);
  const kind = task.kind.slice('build-'.length) as NonWorldCompiledBuildKind;
  return executeCompiledBuild(
    COMPILED_DESCRIPTORS[kind] as CompiledKindDescriptor<NonWorldCompiledBuildKind>,
    task,
  );
};

export const createNonWorldWorker = (kind: NonWorldProductKind) => {
  const expectedTaskKind = DOMAIN_DESCRIPTORS[kind].taskKind;
  const executeWorkerTask = async (
    task: EntryWorkerTaskInput,
  ): Promise<NonWorldWorkerTaskResult> => {
    await waitForMeshoptEncoder();
    if (task.kind === 'check-entry') return runCheckNonWorldTask(task);
    if (task.kind === expectedTaskKind) {
      return executeNonWorldBuildTask(task as NonWorldBuildTaskInput);
    }
    throw new BuildFailure(
      'build.worker',
      `Build entry does not support task kind "${task.kind}"`,
      3,
    );
  };
  const startPoolWorker = (): void => startEntryPoolWorker(executeWorkerTask);
  return Object.freeze({ executeWorkerTask, startPoolWorker });
};
