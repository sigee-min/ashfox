import {
  parseWorldSource,
  readDirectoryWorkspace,
  type AshfoxSettingsOverride,
  type StructureAuditReport,
  type WorkspaceCueModelTarget,
  type WorkspaceEntrySelector,
} from '@ashfox/engine-core/exports/nonWorld';
import { BuildFailure, type FailureDiagnostic } from '../bundle/contract';
import { DOMAIN_DESCRIPTORS } from '../entries/table';
import {
  readCachedBuildEntry,
  writeCachedBuildEntry,
  type ResolvedBuildEntry,
} from './bundleCache';
import { writeCacheJson, type DiskCacheContext, type NodeBuildOptions } from './diskCache';
import { loadDomainBuildExecutor } from './domainEntries';
import type { PlannedEntry, WorkspaceExecutionPlan } from './entryPlan';
import { resolveUncachedSoundBuilds } from './soundCompile';
import {
  assertNotAborted,
  createWorkerPool,
  resolveWorkerCount,
  type WorkerPoolHandle,
} from './workerPool';
import type {
  DomainBuildExecutor,
  EntryWorkerTaskInput,
  EntryWorkerTaskResult,
  WorldNpcCompilerFactory,
} from './workerCore';

export interface NodeCheckProduct {
  readonly kind: 'model' | 'sprite' | 'sound' | 'structure' | 'vfx' | 'world';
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
    const descriptor = DOMAIN_DESCRIPTORS[kind];
    const poolSize =
      batch.length * ('workerMultiplier' in descriptor ? descriptor.workerMultiplier : 1);
    const pool = createWorkerPool(
      executor.workerModulePath,
      poolSize,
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
    results.set(entry.key, product);
    writeCacheJson(cache, `check-${entry.closureHash}-${cache.fingerprint}`, product);
  });
};

const buildEntryTask = (
  entry: PlannedEntry,
  settings?: AshfoxSettingsOverride,
  chunkWorkers?: number,
): EntryWorkerTaskInput => {
  const base = { configuration: entry.subConfigJson, files: entry.files };
  if (entry.targets.length === 0) {
    return { kind: 'check-entry', ...base, ...(settings ? { settings } : {}) };
  }
  const withTargets = { ...base, targets: entry.targets };
  switch (entry.kind) {
    case 'sprite':
      return { kind: 'build-sprite', ...withTargets, ...(settings ? { settings } : {}) };
    case 'world':
      return {
        kind: 'build-world',
        ...withTargets,
        ...(settings ? { settings } : {}),
        ...(chunkWorkers !== undefined ? { chunkWorkers } : {}),
      };
    case 'model':
      return {
        kind: 'build-model',
        ...withTargets,
        ...(entry.damageState ? { damageState: entry.damageState } : {}),
      };
    case 'structure':
      return { kind: 'build-structure', ...withTargets };
    case 'vfx':
      return { kind: 'build-vfx', ...withTargets };
    case 'sound':
      throw new BuildFailure('build.worker', 'Sound tasks use the sound batch planner', 3);
  }
};

/** Terrain workers return the required models; the build coordinator owns all sidecar baking. */
const resolveBuildReply = async (
  reply: EntryWorkerTaskResult,
  entry: PlannedEntry,
  compileNpcs: ReturnType<WorldNpcCompilerFactory> | undefined,
): Promise<ResolvedBuildEntry> => {
  if (reply.kind === 'build-sound') {
    throw new BuildFailure('build.worker', 'Invalid build reply', 3);
  }
  if (
    reply.productKind !== entry.kind ||
    (reply.kind === 'check-entry') !== (entry.targets.length === 0)
  ) {
    throw new BuildFailure('build.worker', 'Unexpected entry reply kind', 3);
  }
  if (reply.kind === 'build-world') {
    if (!compileNpcs) {
      throw new BuildFailure('build.worker', 'World build entry missing NPC compiler', 3);
    }
    const source = entry.files.find((f) => f.path === entry.sourcePath)!;
    const npcs = await compileNpcs(
      { source: parseWorldSource(source.source, source.path) },
      reply.models,
      {
        sourcePath: entry.sourcePath,
        files: entry.files,
        workspace: readDirectoryWorkspace(entry.subConfigJson),
      },
    );
    return {
      entry,
      state: 'built',
      productKind: 'world',
      metadata: reply.metadata,
      targets: reply.targets.map((t) => ({ ...t, files: [...t.files, ...npcs] })),
    };
  }
  const extras = {
    ...(reply.cueSummary
      ? { cueSummary: { ...reply.cueSummary, filePath: entry.sourcePath } }
      : {}),
    ...entryWarnings(entry, reply.warnings),
  };
  if (reply.kind === 'check-entry') {
    return { entry, state: 'checked', productKind: reply.productKind, ...extras };
  }
  const { kind: _kind, audit: _audit, cueSummary: _cue, warnings: _warnings, ...delivery } = reply;
  return { ...delivery, entry, state: 'built', ...extras };
};

const resolveUncachedOtherBuilds = async (
  uncachedOther: readonly PlannedEntry[],
  cache: DiskCacheContext,
  resolved: Map<string, ResolvedBuildEntry>,
  pool: WorkerPoolHandle,
  executor: DomainBuildExecutor,
  signal?: AbortSignal,
  settings?: AshfoxSettingsOverride,
): Promise<void> => {
  if (uncachedOther.length === 0) return;
  const worldCount = uncachedOther.filter((e) => e.kind === 'world' && e.targets.length > 0).length;
  const chunkWorkers =
    worldCount > 0
      ? Math.max(1, Math.floor(resolveWorkerCount(Number.MAX_SAFE_INTEGER) / worldCount))
      : undefined;
  const tasks = uncachedOther.map((e) => buildEntryTask(e, settings, chunkWorkers));
  const replies = await pool.run(tasks, executor.executeWorkerTask, signal);
  const compileNpcs = executor.createWorldNpcCompiler?.(signal);
  const items = await Promise.all(
    replies.map((reply, idx) => resolveBuildReply(reply, uncachedOther[idx]!, compileNpcs)),
  );
  assertNotAborted(signal);
  items.forEach((item) => {
    resolved.set(item.entry.key, item);
    writeCachedBuildEntry(item, cache);
  });
};

const partitionBuildEntries = (entries: readonly PlannedEntry[], cache: DiskCacheContext) => {
  const resolved = new Map<string, ResolvedBuildEntry>();
  const uncached: PlannedEntry[] = [];
  for (const entry of entries) {
    const hit = readCachedBuildEntry(entry, cache);
    if (hit) resolved.set(entry.key, hit);
    else uncached.push(entry);
  }
  return { resolved, uncached };
};

export const resolvePlannedEntryBuilds = async (
  plan: WorkspaceExecutionPlan,
  cache: DiskCacheContext,
  signal?: AbortSignal,
  options?: NodeBuildOptions,
): Promise<Map<string, ResolvedBuildEntry>> => {
  const { resolved, uncached } = partitionBuildEntries(plan.entries, cache);
  await runByWorkerKind(uncached, options, signal, (batch, pool, executor) =>
    batch[0]!.kind === 'sound'
      ? resolveUncachedSoundBuilds(batch, cache, resolved, pool, signal)
      : resolveUncachedOtherBuilds(
          batch,
          cache,
          resolved,
          pool,
          executor,
          signal,
          options?.settings,
        ),
  );
  return resolved;
};
