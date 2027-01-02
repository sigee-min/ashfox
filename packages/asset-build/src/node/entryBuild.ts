import {
  type AshfoxSettingsOverride,
  type StructureAuditReport,
  type WorkspaceCueModelTarget,
  type WorkspaceEntrySelector,
} from '@ashfox/engine-core/exports/nonWorld';
import { join } from 'node:path';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { type BuildStage, generationFiles, withWorldDirectory } from './regionalFiles';
import { compileChecked } from '../bundle/compileCore';
import { compareText } from '@ashfox/internal-contracts';
import { BuildFailure, type FailureDiagnostic, type DiskCacheContext } from '../bundle/contract';
import {
  readCachedBuildEntry,
  writeCachedBuildEntry,
  type ResolvedBuildEntry,
} from './bundleCache';
import { writeCacheJson, type NodeBuildOptions } from './diskCache';
import { loadDomainBuildExecutor } from './domainEntries';
import type { AssetBuildKind } from '../entries/table';
import type { PlannedEntry, WorkspaceExecutionPlan } from './entryPlan';
import { entrySelectorKey } from './planLayout';
import { shareInput, type SharedInput } from './sharedInput';
import { resolveUncachedSoundBuilds } from './soundCompile';
import {
  assertNotAborted,
  createWorkerPool,
  resolveWorkerCount,
  type WorkerPoolHandle,
} from './workerPool';
import type {
  PrepareStructures,
  StructureWorkspace,
  DomainBuildExecutor,
  EntryWorkerTaskInput,
  NonWorldWorkerTaskInput,
  NonWorldWorkerTaskResult,
  TargetExportSpec,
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
  const replies = await withEntryTasks(uncachedOther, cache, settings, (tasks) =>
    pool.run(tasks, executeTask, signal),
  );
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

const entrySnapshot = (entry: PlannedEntry) => ({
  configuration: entry.subConfigJson,
  files: entry.files,
  ...(entry.kind !== 'sprite' && { assetModules: entry.modules.assets(entry.files) }),
});

const withEntryTasks = <T>(
  entries: readonly PlannedEntry[],
  cache: DiskCacheContext,
  settings: AshfoxSettingsOverride | undefined,
  run: (tasks: EntryWorkerTaskInput[]) => Promise<T>,
  targetsByEntry?: ReadonlyMap<string, readonly TargetExportSpec[]>,
  structures?: ReadonlyMap<string, string>,
  root?: string,
): Promise<T> => {
  const targets = (entry: PlannedEntry) => targetsByEntry?.get(entrySelectorKey(entry.entry)) ?? [];
  if (entries[0]?.kind === 'world') {
    const worlds = (directory: string) =>
      run(
        entries.map((entry, i) => ({
          kind: 'build-world',
          ...entrySnapshot(entry),
          packModules: entry.modules.packs(entry.files),
          root: join(directory, String(i)),
          entry: entry.entry,
          entryPath: entry.sourcePath,
          targets: targets(entry),
          cache,
          structures:
            structures &&
            new Map(
              entry.worldStructures?.flatMap((path) => {
                const file = structures.get(path);
                return file ? [[path, file] as const] : [];
              }),
            ),
          settings,
        })),
      );
    return root ? worlds(root) : withWorldDirectory(worlds);
  }
  return run(entries.map((entry) => buildEntryTask(entry, targets(entry), settings)));
};

const buildEntryTask = (
  entry: PlannedEntry,
  targets: readonly TargetExportSpec[],
  settings?: AshfoxSettingsOverride,
): NonWorldWorkerTaskInput => {
  if (entry.kind === 'vfx') {
    const prepared = compileChecked(() =>
      entry.modules.vfx({ entry: entry.entry, path: entry.sourcePath }),
    );
    return { kind: 'build-vfx', prepared, targets };
  }
  const base = entrySnapshot(entry);
  if (targets.length === 0) return { kind: 'check-entry', ...base, ...(settings && { settings }) };
  if (entry.kind === 'sprite')
    return {
      kind: 'build-sprite',
      ...base,
      targets,
      ...(settings && { settings }),
    };
  if (entry.kind === 'structure')
    return {
      kind: 'build-structure',
      ...base,
      targets,
      ...(settings && { settings }),
    };
  return {
    kind: 'build-model',
    ...base,
    targets,
    ...(entry.damageState && { damageState: entry.damageState }),
  };
};

type CompleteReply = Exclude<
  NonWorldWorkerTaskResult,
  { kind: 'build-world-sidecar' | 'build-sound' }
>;
type CompleteEntryReply = Extract<CompleteReply, { kind: 'build-entry' }>;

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
  const controller = new AbortController();
  const batchSignal = signal ? AbortSignal.any([signal, controller.signal]) : controller.signal;
  const maxTasks = uncached[0]?.kind === 'sound' ? Math.max(uncached.length, 2) : uncached.length;
  const pool =
    sharedPool ??
    createWorkerPool(
      executor.workerModulePath,
      maxTasks,
      batchSignal,
      undefined,
      options?.offloadSingleTask ?? false,
    );
  let spool: string | undefined;
  try {
    const worlds = uncached.filter((entry) => entry.kind === 'world');
    if (worlds.some((e) => e.worldStructures?.length))
      spool = mkdtempSync(join(tmpdir(), 'ashfox-structures-'));
    const structures = spool
      ? await stageStructures(spool, worlds, executor, batchSignal, cache, options?.settings)
      : undefined;
    const jobs = scheduleBuildJobs(
      structures,
      uncached,
      targetsByEntry,
      cache,
      resolved,
      pool,
      executor,
      batchSignal,
      signal,
      options,
    );
    // An inline world may still be writing after another domain fails.
    try {
      await Promise.all(jobs);
    } catch (error) {
      controller.abort(error);
      await Promise.allSettled(jobs);
      throw error;
    }
    assertNotAborted(signal);
  } finally {
    if (!sharedPool) await pool.close();
    if (spool) rmSync(spool, { recursive: true, force: true });
  }
};

// Each solve writes its private spool slot. Only byte counts cross the worker
// channel. Commit the ordered path table after a whole admitted window settles.
const stageStructures = async (
  root: string,
  entries: readonly PlannedEntry[],
  executor: DomainBuildExecutor,
  signal: AbortSignal,
  cache: DiskCacheContext,
  settings?: AshfoxSettingsOverride,
) => {
  const paths = new Map<string, SharedInput>();
  for (const entry of entries) {
    const unsolved = entry.worldStructures?.filter((path) => !paths.has(path)) ?? [];
    if (!unsolved.length) continue;
    const source: StructureWorkspace = { ...entrySnapshot(entry), settings, cache };
    const workspace = shareInput(source);
    for (const path of unsolved) paths.set(path, workspace);
  }
  const ordered: [string, string][] = [];
  const workers = resolveWorkerCount(paths.size);
  // Free the compiler isolates before the world opens its tile pool.
  const pool = createWorkerPool(executor.workerModulePath, workers, signal, workers, workers > 1);
  const budget = 512 * 1024 * 1024;
  let held = 0;
  // Cold reserve per product covers the observed 35-structure census
  // (about 12 MiB heap and 5 MiB typed storage per structure).
  let peak = 18 * 1024 * 1024;
  const inFlight = new Set<Promise<void>>();
  const failed: { error?: unknown; set: boolean } = { set: false };
  try {
    for (const [path, workspace] of paths) {
      assertNotAborted(signal);
      if (failed.set) throw failed.error;
      const destination = join(root, String(ordered.length));
      ordered.push([path, destination]);
      const task: PrepareStructures = { kind: 'prepare-structures', path, destination, workspace };
      const input = workspace.bytes.byteLength;
      // Snapshot, decoded geometry and texture data, and the serialization buffer.
      while (inFlight.size > 0 && (inFlight.size >= workers || held + input + 3 * peak > budget)) {
        await Promise.race(inFlight);
        if (failed.set) throw failed.error;
        assertNotAborted(signal);
      }
      const reserve = input + 3 * peak;
      if (reserve > budget)
        throw new BuildFailure(
          'output.budget',
          'Structure worker input exceeds the build budget',
          3,
        );
      held += reserve;
      const run = pool
        .run([task], (one) => executor.executeWorkerTask(one), signal)
        .then(
          ([reply]) => {
            peak = Math.max(peak, reply!.bytes);
          },
          (error: unknown) => {
            if (!failed.set) {
              failed.set = true;
              failed.error = error;
            }
          },
        )
        .finally(() => {
          held -= reserve;
          inFlight.delete(run);
        });
      inFlight.add(run);
    }
    await Promise.all(inFlight);
    if (failed.set) throw failed.error;
    assertNotAborted(signal);
    return new Map(ordered);
  } finally {
    await pool.close();
    await Promise.allSettled(inFlight);
  }
};

const scheduleBuildJobs = (
  structures: ReadonlyMap<string, string> | undefined,
  uncached: readonly PlannedEntry[],
  targetsByEntry: ReadonlyMap<string, readonly TargetExportSpec[]>,
  cache: DiskCacheContext,
  resolved: Map<string, ResolvedBuildEntry>,
  pool: WorkerPoolHandle,
  executor: DomainBuildExecutor,
  batchSignal: AbortSignal,
  outerSignal: AbortSignal | undefined,
  options: NodeBuildOptions | undefined,
): Promise<void>[] => {
  const { settings } = options ?? {};
  const byKind = new Map<AssetBuildKind, PlannedEntry[]>();
  for (const entry of uncached) {
    const list = byKind.get(entry.kind) ?? [];
    list.push(entry);
    byKind.set(entry.kind, list);
  }
  return BUILD_SCHEDULING_ORDER.map(async (kind) => {
    const entries = byKind.get(kind);
    if (!entries?.length) return;
    if (kind === 'sound')
      return resolveUncachedSoundBuilds(
        entries,
        targetsByEntry,
        cache,
        resolved,
        pool,
        batchSignal,
        options?.stage?.store,
      );

    const build = async (tasks: EntryWorkerTaskInput[]) => {
      const replies = await pool.run(
        tasks,
        (task) => executor.executeWorkerTask(task, batchSignal),
        batchSignal,
      );
      assertNotAborted(outerSignal);
      entries.forEach((entry, idx) => {
        const targets = targetsByEntry.get(entrySelectorKey(entry.entry)) ?? [];
        let reply = replies[idx]! as CompleteReply;
        const task = tasks[idx];
        if (reply.kind === 'world-generation' && task?.kind === 'build-world') {
          const files = generationFiles(task.root);
          reply = {
            kind: 'build-entry',
            productKind: 'world',
            metadata: {},
            warnings: reply.warnings,
            targets: targets.map(({ name }) => ({ targetName: name, files })),
          };
        }
        storeBuildReply(entry, reply, targets, cache, resolved);
      });
    };
    return withEntryTasks(
      entries,
      cache,
      settings,
      build,
      targetsByEntry,
      structures,
      options?.stage?.root,
    );
  });
};

const partitionBuildEntries = (
  entries: readonly PlannedEntry[],
  targetsByEntry: ReadonlyMap<string, readonly TargetExportSpec[]>,
  cache: DiskCacheContext,
  store?: BuildStage['store'],
) => {
  const resolved = new Map<string, ResolvedBuildEntry>();
  const uncached: PlannedEntry[] = [];
  for (const entry of entries) {
    const key = entrySelectorKey(entry.entry);
    const hit = readCachedBuildEntry(entry, targetsByEntry.get(key) ?? [], cache, store);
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
  const { resolved, uncached } = partitionBuildEntries(
    plan.entries,
    targetsByEntry,
    cache,
    options?.stage?.store,
  );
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
