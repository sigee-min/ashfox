import {
  readDirectoryWorkspace,
  type AshfoxSettingsOverride,
  type StructureAuditReport,
  type WorkspaceCueModelTarget,
  type WorkspaceEntrySelector,
} from '@ashfox/engine-core/exports/nonWorld';
import { compareText } from '@ashfox/internal-contracts';
import { BuildFailure, type Artifact, type FailureDiagnostic } from '../bundle/contract';
import {
  readCachedBuildEntry,
  writeCachedBuildEntry,
  type ResolvedBuildEntry,
} from './bundleCache';
import { writeCacheJson, type DiskCacheContext, type NodeBuildOptions } from './diskCache';
import { loadDomainBuildExecutor } from './domainEntries';
import type { AssetBuildKind } from '../entries/table';
import type { PlannedEntry, WorkspaceExecutionPlan } from './entryPlan';
import { entrySelectorKey } from './planLayout';
import { resolveUncachedSoundBuilds } from './soundCompile';
import {
  assertNotAborted,
  createWorkerPool,
  resolveWorkerCount,
  type WorkerPoolHandle,
} from './workerPool';
import type {
  BuildWorldReply,
  DomainBuildExecutor,
  EntryWorkerTaskInput,
  EntryWorkerTaskResult,
  TargetExportSpec,
  WorldImportsEvent,
  WorldNpcCompilerFactory,
  WorldSidecarTaskRunner,
  WorldStructureCompilerFactory,
  WorldTerrainArraysEncoder,
} from './workerCore';

export interface NodeCheckProduct {
  readonly kind: AssetBuildKind;
  readonly entry: WorkspaceEntrySelector;
  readonly audit?: StructureAuditReport;
  readonly cueSummary?: WorkspaceCueModelTarget;
  readonly warnings?: readonly FailureDiagnostic[];
}

/** Worker replies compile a sub-workspace; report warnings against the real entry source. */
const entryWarnings = (
  entry: PlannedEntry,
  warnings: readonly FailureDiagnostic[] | undefined,
): { readonly warnings?: readonly FailureDiagnostic[] } =>
  warnings && warnings.length > 0
    ? { warnings: warnings.map((w) => ({ ...w, file: entry.sourcePath })) }
    : {};

export const runByWorkerKind = async (
  entries: readonly PlannedEntry[],
  options: NodeBuildOptions | undefined,
  signal: AbortSignal | undefined,
  run: (
    batch: readonly PlannedEntry[],
    pool: WorkerPoolHandle,
    executor: DomainBuildExecutor,
  ) => Promise<void>,
): Promise<void> => {
  const batches = new Map<PlannedEntry['kind'], PlannedEntry[]>();
  for (const entry of entries) {
    const batch = batches.get(entry.kind) ?? [];
    batch.push(entry);
    batches.set(entry.kind, batch);
  }
  // Run one pool at a time to keep the workspace within its worker budget.
  for (const [kind, batch] of batches) {
    const executor = loadDomainBuildExecutor(kind);
    const pool = createWorkerPool(
      executor.workerModulePath,
      kind === 'sound' ? batch.length * 2 : batch.length,
      signal,
      undefined,
      options?.offloadSingleTask ?? false,
    );
    try {
      await run(batch, pool, executor);
    } finally {
      await pool.close();
    }
  }
};

export const resolveUncachedCheckOthers = async (
  uncachedOther: readonly PlannedEntry[],
  cache: DiskCacheContext,
  results: Map<string, NodeCheckProduct>,
  pool: WorkerPoolHandle,
  executeTask: DomainBuildExecutor['executeWorkerTask'],
  signal?: AbortSignal,
  settings?: AshfoxSettingsOverride,
): Promise<void> => {
  if (uncachedOther.length === 0) return;
  const tasks: EntryWorkerTaskInput[] = uncachedOther.map((e) => ({
    kind: 'check-entry',
    configuration: e.subConfigJson,
    files: e.files,
    ...(settings ? { settings } : {}),
  }));
  const replies = await pool.run(tasks, executeTask, signal);
  uncachedOther.forEach((entry, idx) => {
    const reply = replies[idx];
    if (reply?.kind !== 'check-entry') {
      throw new BuildFailure('build.worker', 'Invalid check reply', 3);
    }
    const product: NodeCheckProduct = {
      kind: reply.productKind,
      entry: reply.entry,
      ...(reply.audit ? { audit: reply.audit } : {}),
      ...(reply.cueSummary
        ? { cueSummary: { ...reply.cueSummary, filePath: entry.sourcePath } }
        : {}),
      ...entryWarnings(entry, reply.warnings),
    };
    results.set(entrySelectorKey(entry.entry), product);
    writeCacheJson(cache, `check-${entry.closureHash}-${cache.fingerprint}`, product);
  });
};

export const toTargetSpecs = (
  plan: WorkspaceExecutionPlan,
): ReadonlyMap<string, readonly TargetExportSpec[]> => {
  const byEntry = new Map<string, TargetExportSpec[]>();
  for (const { entry, ...target } of [...plan.config.exports].sort((a, b) =>
    compareText(a.name, b.name),
  )) {
    const key = entrySelectorKey(entry);
    const list = byEntry.get(key) ?? [];
    list.push(target);
    byEntry.set(key, list);
  }
  return byEntry;
};

const buildEntryTask = (
  entry: PlannedEntry,
  targets: readonly TargetExportSpec[],
  settings?: AshfoxSettingsOverride,
  chunkWorkers?: number,
): EntryWorkerTaskInput => {
  const base = { configuration: entry.subConfigJson, files: entry.files };
  if (targets.length === 0) return { kind: 'check-entry', ...base, ...(settings && { settings }) };
  if (entry.kind === 'sprite')
    return { kind: 'build-sprite', ...base, targets, ...(settings && { settings }) };
  if (entry.kind === 'structure')
    return { kind: 'build-structure', ...base, targets, ...(settings && { settings }) };
  if (entry.kind === 'vfx') return { kind: 'build-vfx', ...base, targets };
  if (entry.kind === 'world') {
    return {
      kind: 'build-world',
      ...base,
      targets,
      ...(settings && { settings }),
      ...(chunkWorkers !== undefined && { chunkWorkers }),
    };
  }
  return {
    kind: 'build-model',
    ...base,
    targets,
    ...(entry.damageState && { damageState: entry.damageState }),
  };
};

type BuildReply = EntryWorkerTaskResult;
type CompleteEntryReply =
  | Extract<BuildReply, { kind: 'build-entry' }>
  | (Omit<BuildWorldReply, 'kind' | 'models' | 'structures' | 'entryImports'> & {
      readonly kind: 'build-entry';
      readonly cueSummary?: never;
      readonly warnings?: never;
      readonly audit?: never;
    });
type CompleteReply =
  | Exclude<BuildReply, { kind: 'build-entry' | 'build-world' | 'build-world-sidecar' }>
  | CompleteEntryReply;

const compileWorldSidecars = async (
  entry: PlannedEntry,
  imports: WorldImportsEvent,
  compileNpcs: ReturnType<WorldNpcCompilerFactory> | undefined,
  compileStructures: ReturnType<WorldStructureCompilerFactory> | undefined,
  settings?: AshfoxSettingsOverride,
): Promise<readonly [readonly Artifact[], readonly Artifact[]]> => {
  if (!compileNpcs) {
    throw new BuildFailure('build.worker', 'World build entry missing NPC compiler', 3);
  }
  const owner = { source: { id: entry.entry.entryName, entryImports: imports.entryImports } };
  const sources = {
    sourcePath: entry.sourcePath,
    files: entry.files,
    workspace: readDirectoryWorkspace(entry.subConfigJson),
    ...(settings ? { settings } : {}),
  };
  if (imports.structures.length > 0 && !compileStructures) {
    throw new BuildFailure('build.worker', 'World build entry missing structure compiler', 3);
  }
  return Promise.all([
    compileNpcs(owner, imports.models, sources),
    compileStructures ? compileStructures(owner, imports.structures, sources) : Promise.resolve([]),
  ]);
};

/** Terrain workers return required models and structures; the coordinator owns all sidecar baking. */
const attachWorldSidecars = async (
  reply: BuildReply,
  entry: PlannedEntry,
  startSidecars: (
    entry: PlannedEntry,
    imports: WorldImportsEvent,
  ) => Promise<readonly [readonly Artifact[], readonly Artifact[]]>,
  encodeTerrainArrays: WorldTerrainArraysEncoder | undefined,
  cache: DiskCacheContext,
  signal?: AbortSignal,
): Promise<CompleteReply> => {
  if (reply.kind === 'build-world-sidecar') {
    throw new BuildFailure('build.worker', 'Unexpected world sidecar reply', 3);
  }
  if (reply.kind !== 'build-world') return reply;
  const sidecarsPromise = startSidecars(entry, {
    models: reply.models,
    structures: reply.structures,
    entryImports: reply.entryImports,
  });
  const encodedPromise = encodeTerrainArrays
    ? Promise.all(reply.targets.map((t) => encodeTerrainArrays(t.files, cache, signal)))
    : Promise.resolve(reply.targets.map(() => [] as readonly Artifact[]));
  const [[npcs, structures], terrainArraysByTarget] = await Promise.all([
    sidecarsPromise,
    encodedPromise,
  ]);
  const targets = reply.targets.map((t, i) => ({
    ...t,
    files: [...t.files, ...npcs, ...structures, ...terrainArraysByTarget[i]!],
  }));
  return {
    kind: 'build-entry',
    productKind: reply.productKind,
    metadata: reply.metadata,
    targets,
  };
};

const buildResolvedDelivery = (
  entry: PlannedEntry,
  reply: CompleteEntryReply,
  extras: Pick<ResolvedBuildEntry, 'cueSummary' | 'warnings'>,
): ResolvedBuildEntry => {
  const { kind: _kind, audit: _audit, cueSummary: _cue, warnings: _warnings, ...delivery } = reply;
  return { ...delivery, entry, state: 'built', ...extras };
};

const storeBuildReply = (
  entry: PlannedEntry,
  reply: CompleteReply,
  targets: readonly TargetExportSpec[],
  cache: DiskCacheContext,
  resolved: Map<string, ResolvedBuildEntry>,
): void => {
  if (reply.kind !== 'check-entry' && reply.kind !== 'build-entry') {
    throw new BuildFailure('build.worker', 'Invalid build reply', 3);
  }
  if (
    reply.productKind !== entry.kind ||
    (reply.kind === 'check-entry') !== (targets.length === 0)
  ) {
    throw new BuildFailure('build.worker', 'Unexpected entry reply kind', 3);
  }
  const extras = {
    ...(reply.cueSummary
      ? { cueSummary: { ...reply.cueSummary, filePath: entry.sourcePath } }
      : {}),
    ...entryWarnings(entry, reply.warnings),
  };
  const item: ResolvedBuildEntry =
    reply.kind === 'check-entry'
      ? { entry, state: 'checked', productKind: reply.productKind, ...extras }
      : buildResolvedDelivery(entry, reply, extras);
  resolved.set(entrySelectorKey(entry.entry), item);
  writeCachedBuildEntry(item, targets, cache);
};

const BUILD_SCHEDULING_ORDER: readonly AssetBuildKind[] = [
  'world',
  'structure',
  'model',
  'sound',
  'sprite',
  'vfx',
];

const createSidecarRunner =
  (
    pool: WorkerPoolHandle,
    executor: DomainBuildExecutor,
    fallbackSignal: AbortSignal,
  ): WorldSidecarTaskRunner =>
  async (task, taskSignal) => {
    const replies = await pool.run(
      [task],
      executor.executeWorkerTask,
      taskSignal ?? fallbackSignal,
    );
    const reply = replies[0];
    if (reply?.kind !== 'build-world-sidecar') {
      throw new BuildFailure('build.worker', 'Invalid world sidecar reply', 3);
    }
    return reply.files;
  };

const linkBatchAbort = (parent?: AbortSignal) => {
  const controller = new AbortController();
  let hasError = false;
  let firstError: unknown = null;
  const onParentAbort = (): void => {
    if (!controller.signal.aborted) controller.abort(parent?.reason);
  };
  if (parent) {
    if (parent.aborted) onParentAbort();
    else parent.addEventListener('abort', onParentAbort, { once: true });
  }
  return {
    signal: controller.signal,
    fail: (error: unknown): void => {
      if (!hasError) {
        hasError = true;
        firstError = error;
      }
      if (!controller.signal.aborted) controller.abort(error);
    },
    rethrow: (error: unknown): never => {
      throw hasError ? firstError : error;
    },
    dispose: (): void => {
      parent?.removeEventListener('abort', onParentAbort);
    },
  };
};

const runSharedBuildBatch = async (
  uncached: readonly PlannedEntry[],
  targetsByEntry: ReadonlyMap<string, readonly TargetExportSpec[]>,
  cache: DiskCacheContext,
  resolved: Map<string, ResolvedBuildEntry>,
  executor: DomainBuildExecutor,
  signal: AbortSignal | undefined,
  options: NodeBuildOptions | undefined,
  sharedPool?: WorkerPoolHandle,
): Promise<void> => {
  const batch = linkBatchAbort(signal);
  const hasWorld = uncached.some((e) => e.kind === 'world');
  const maxTasks = hasWorld
    ? Math.max(uncached.length, resolveWorkerCount(Number.MAX_SAFE_INTEGER))
    : uncached[0]?.kind === 'sound'
      ? Math.max(uncached.length, 2)
      : uncached.length;
  const pool =
    sharedPool ??
    createWorkerPool(
      executor.workerModulePath,
      maxTasks,
      batch.signal,
      undefined,
      options?.offloadSingleTask ?? false,
    );
  const settings = options?.settings;
  const runSidecar = createSidecarRunner(pool, executor, batch.signal);
  const compileNpcs = executor.createWorldNpcCompiler?.(batch.signal, runSidecar);
  const compileStructures = executor.createWorldStructureCompiler?.(batch.signal, runSidecar);
  const sidecarPromises = new Map<
    string,
    Promise<readonly [readonly Artifact[], readonly Artifact[]]>
  >();
  const startSidecars = (entry: PlannedEntry, imports: WorldImportsEvent) => {
    const key = entrySelectorKey(entry.entry);
    const existing = sidecarPromises.get(key);
    if (existing) return existing;
    const promise = compileWorldSidecars(entry, imports, compileNpcs, compileStructures, settings);
    promise.catch((error) => batch.fail(error));
    sidecarPromises.set(key, promise);
    return promise;
  };
  try {
    const jobs = scheduleBuildJobs(
      uncached,
      targetsByEntry,
      cache,
      resolved,
      pool,
      executor,
      batch.signal,
      signal,
      settings,
      startSidecars,
    );
    await Promise.all(jobs);
    assertNotAborted(signal);
  } catch (error) {
    batch.fail(error);
    batch.rethrow(error);
  } finally {
    batch.dispose();
    if (!sharedPool) await pool.close();
  }
};

const scheduleBuildJobs = (
  uncached: readonly PlannedEntry[],
  targetsByEntry: ReadonlyMap<string, readonly TargetExportSpec[]>,
  cache: DiskCacheContext,
  resolved: Map<string, ResolvedBuildEntry>,
  pool: WorkerPoolHandle,
  executor: DomainBuildExecutor,
  batchSignal: AbortSignal,
  outerSignal: AbortSignal | undefined,
  settings: AshfoxSettingsOverride | undefined,
  startSidecars: (
    entry: PlannedEntry,
    imports: WorldImportsEvent,
  ) => Promise<readonly [readonly Artifact[], readonly Artifact[]]>,
): Promise<void>[] => {
  const worldCount = uncached.filter(
    (e) => e.kind === 'world' && (targetsByEntry.get(entrySelectorKey(e.entry))?.length ?? 0) > 0,
  ).length;
  const chunkWorkers =
    worldCount > 0
      ? Math.max(1, Math.floor(resolveWorkerCount(Number.MAX_SAFE_INTEGER) / worldCount))
      : undefined;
  const byKind = new Map<AssetBuildKind, PlannedEntry[]>();
  for (const entry of uncached) {
    const list = byKind.get(entry.kind) ?? [];
    list.push(entry);
    byKind.set(entry.kind, list);
  }
  const jobs: Promise<void>[] = [];
  for (const kind of BUILD_SCHEDULING_ORDER) {
    const entries = byKind.get(kind);
    if (!entries?.length) continue;
    if (kind === 'sound') {
      jobs.push(
        resolveUncachedSoundBuilds(entries, targetsByEntry, cache, resolved, pool, batchSignal),
      );
    } else if (kind === 'world') {
      for (const entry of entries) {
        const targets = targetsByEntry.get(entrySelectorKey(entry.entry)) ?? [];
        const task = buildEntryTask(entry, targets, settings, chunkWorkers);
        jobs.push(
          pool
            .run([task], executor.executeWorkerTask, batchSignal, undefined, (event, value) => {
              if (event === 'world-imports') startSidecars(entry, value as WorldImportsEvent);
            })
            .then(async ([reply]) => {
              const complete = await attachWorldSidecars(
                reply!,
                entry,
                startSidecars,
                executor.encodeWorldTerrainArrays,
                cache,
                batchSignal,
              );
              assertNotAborted(outerSignal);
              storeBuildReply(entry, complete, targets, cache, resolved);
            }),
        );
      }
    } else {
      const tasks = entries.map((e) =>
        buildEntryTask(e, targetsByEntry.get(entrySelectorKey(e.entry)) ?? [], settings),
      );
      jobs.push(
        pool.run(tasks, executor.executeWorkerTask, batchSignal).then((replies) => {
          assertNotAborted(outerSignal);
          entries.forEach((entry, idx) =>
            storeBuildReply(
              entry,
              replies[idx]! as CompleteReply,
              targetsByEntry.get(entrySelectorKey(entry.entry)) ?? [],
              cache,
              resolved,
            ),
          );
        }),
      );
    }
  }
  return jobs;
};

const partitionBuildEntries = (
  entries: readonly PlannedEntry[],
  targetsByEntry: ReadonlyMap<string, readonly TargetExportSpec[]>,
  cache: DiskCacheContext,
) => {
  const resolved = new Map<string, ResolvedBuildEntry>();
  const uncached: PlannedEntry[] = [];
  for (const entry of entries) {
    const key = entrySelectorKey(entry.entry);
    const hit = readCachedBuildEntry(entry, targetsByEntry.get(key) ?? [], cache);
    if (hit) resolved.set(key, hit);
    else uncached.push(entry);
  }
  return { resolved, uncached };
};

export const resolvePlannedEntryBuilds = async (
  plan: WorkspaceExecutionPlan,
  targetsByEntry: ReadonlyMap<string, readonly TargetExportSpec[]>,
  cache: DiskCacheContext,
  signal?: AbortSignal,
  options?: NodeBuildOptions,
): Promise<Map<string, ResolvedBuildEntry>> => {
  const { resolved, uncached } = partitionBuildEntries(plan.entries, targetsByEntry, cache);
  if (uncached.length === 0) return resolved;
  const hasWorld = uncached.some((e) => e.kind === 'world');
  const kinds = new Set(uncached.map((e) => e.kind));
  if (!hasWorld && kinds.size > 1) {
    await runByWorkerKind(uncached, options, signal, (batch, pool, executor) =>
      runSharedBuildBatch(batch, targetsByEntry, cache, resolved, executor, signal, options, pool),
    );
    return resolved;
  }
  const executor = loadDomainBuildExecutor(hasWorld ? 'world' : uncached[0]!.kind);
  await runSharedBuildBatch(uncached, targetsByEntry, cache, resolved, executor, signal, options);
  return resolved;
};
