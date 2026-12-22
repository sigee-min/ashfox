import {
  readDirectoryWorkspace,
  type AshfoxSettingsOverride,
  type StructureAuditReport,
  type WorkspaceCueModelTarget,
  type WorkspaceEntrySelector,
} from '@ashfox/engine-core/exports/nonWorld';
import { compareText } from '@ashfox/internal-contracts';
import { BuildFailure, type FailureDiagnostic } from '../bundle/contract';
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
  DomainBuildExecutor,
  EntryWorkerTaskInput,
  EntryWorkerTaskResult,
  TargetExportSpec,
  WorldNpcCompilerFactory,
  WorldStructureCompilerFactory,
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
  | (Omit<
      Extract<BuildReply, { kind: 'build-world' }>,
      'kind' | 'models' | 'structures' | 'entryImports'
    > & {
      readonly kind: 'build-entry';
      readonly cueSummary?: never;
      readonly warnings?: never;
      readonly audit?: never;
    });
type CompleteReply =
  Exclude<BuildReply, { kind: 'build-entry' | 'build-world' }> | CompleteEntryReply;

/** Terrain workers return required models and structures; the coordinator owns all sidecar baking. */
const attachWorldSidecars = async (
  reply: BuildReply,
  entry: PlannedEntry,
  compileNpcs: ReturnType<WorldNpcCompilerFactory> | undefined,
  compileStructures: ReturnType<WorldStructureCompilerFactory> | undefined,
  settings?: AshfoxSettingsOverride,
): Promise<CompleteReply> => {
  if (reply.kind !== 'build-world') return reply;
  if (!compileNpcs) {
    throw new BuildFailure('build.worker', 'World build entry missing NPC compiler', 3);
  }
  const owner = { source: { id: entry.entry.entryName, entryImports: reply.entryImports } };
  const sources = {
    sourcePath: entry.sourcePath,
    files: entry.files,
    workspace: readDirectoryWorkspace(entry.subConfigJson),
    ...(settings ? { settings } : {}),
  };
  if (reply.structures.length > 0 && !compileStructures) {
    throw new BuildFailure('build.worker', 'World build entry missing structure compiler', 3);
  }
  const [npcs, structures] = await Promise.all([
    compileNpcs(owner, reply.models, sources),
    compileStructures ? compileStructures(owner, reply.structures, sources) : Promise.resolve([]),
  ]);
  return {
    kind: 'build-entry',
    productKind: reply.productKind,
    metadata: reply.metadata,
    targets: reply.targets.map((t) => ({ ...t, files: [...t.files, ...npcs, ...structures] })),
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

const resolveUncachedOtherBuilds = async (
  uncachedOther: readonly PlannedEntry[],
  targetsByEntry: ReadonlyMap<string, readonly TargetExportSpec[]>,
  cache: DiskCacheContext,
  resolved: Map<string, ResolvedBuildEntry>,
  pool: WorkerPoolHandle,
  executor: DomainBuildExecutor,
  signal?: AbortSignal,
  settings?: AshfoxSettingsOverride,
): Promise<void> => {
  if (uncachedOther.length === 0) return;
  const worldCount = uncachedOther.filter(
    (e) => e.kind === 'world' && (targetsByEntry.get(entrySelectorKey(e.entry))?.length ?? 0) > 0,
  ).length;
  const chunkWorkers =
    worldCount > 0
      ? Math.max(1, Math.floor(resolveWorkerCount(Number.MAX_SAFE_INTEGER) / worldCount))
      : undefined;
  const tasks = uncachedOther.map((e) =>
    buildEntryTask(e, targetsByEntry.get(entrySelectorKey(e.entry)) ?? [], settings, chunkWorkers),
  );
  const replies = await pool.run(tasks, executor.executeWorkerTask, signal);
  const compileNpcs = executor.createWorldNpcCompiler?.(signal);
  const compileStructures = executor.createWorldStructureCompiler?.(signal);
  const complete = await Promise.all(
    replies.map((reply, idx) =>
      attachWorldSidecars(reply, uncachedOther[idx]!, compileNpcs, compileStructures, settings),
    ),
  );
  assertNotAborted(signal);
  uncachedOther.forEach((entry, idx) =>
    storeBuildReply(
      entry,
      complete[idx]!,
      targetsByEntry.get(entrySelectorKey(entry.entry)) ?? [],
      cache,
      resolved,
    ),
  );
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
  await runByWorkerKind(uncached, options, signal, (batch, pool, executor) =>
    batch[0]!.kind === 'sound'
      ? resolveUncachedSoundBuilds(batch, targetsByEntry, cache, resolved, pool, signal)
      : resolveUncachedOtherBuilds(
          batch,
          targetsByEntry,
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
