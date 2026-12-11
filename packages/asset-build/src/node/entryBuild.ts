import {
  parseWorldSource,
  readDirectoryWorkspace,
  type AshfoxSettingsOverride,
  type StructureAuditReport,
  type WorkspaceCueModelTarget,
  type WorkspaceEntrySelector,
} from '@ashfox/engine-core/exports/nonWorld';
import { compareText } from '@ashfox/internal-contracts';
import { BuildFailure, type FailureDiagnostic, type Snapshot } from '../bundle/contract';
import {
  readCachedBuildEntry,
  writeCachedBuildEntry,
  type ResolvedBuildEntry,
} from './bundleCache';
import { writeCacheJson, type DiskCacheContext, type NodeBuildOptions } from './diskCache';
import { loadDomainBuildExecutor } from './domainEntries';
import type { PlannedEntry, WorkspaceExecutionPlan } from './entryPlan';
import { entrySelectorKey, joinPackagePath } from './planLayout';
import { collectExactModelPackageInterfaces, computeModelWorkspaceHash } from './modelHash';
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
  if (targets.length === 0) {
    return {
      kind: 'check-entry',
      configuration: entry.subConfigJson,
      files: entry.files,
      ...(settings ? { settings } : {}),
    };
  }
  if (entry.kind === 'sprite') {
    return {
      kind: 'build-sprite',
      configuration: entry.subConfigJson,
      files: entry.files,
      targets,
      ...(settings ? { settings } : {}),
    };
  }
  if (entry.kind === 'structure') {
    return {
      kind: 'build-structure',
      configuration: entry.subConfigJson,
      files: entry.files,
      targets,
    };
  }
  if (entry.kind === 'vfx') {
    return { kind: 'build-vfx', configuration: entry.subConfigJson, files: entry.files, targets };
  }
  if (entry.kind === 'world') {
    return {
      kind: 'build-world',
      configuration: entry.subConfigJson,
      files: entry.files,
      targets,
      ...(settings ? { settings } : {}),
      ...(chunkWorkers !== undefined ? { chunkWorkers } : {}),
    };
  }
  return {
    kind: 'build-model',
    configuration: entry.subConfigJson,
    files: entry.files,
    targets,
    ...(entry.damageState ? { damageState: entry.damageState } : {}),
  };
};

type BuildReply = EntryWorkerTaskResult;
type CompleteEntryReply =
  | Extract<BuildReply, { kind: 'build-entry' }>
  | (Omit<Extract<BuildReply, { kind: 'build-world' }>, 'kind' | 'archetypes'> & {
      readonly kind: 'build-entry';
      readonly pkgInterfaces?: never;
      readonly cueSummary?: never;
      readonly warnings?: never;
      readonly audit?: never;
    });
type CompleteReply =
  Exclude<BuildReply, { kind: 'build-entry' | 'build-world' }> | CompleteEntryReply;

/** Terrain workers return the required archetypes; the build coordinator owns all sidecar baking. */
const attachWorldNpcArtifacts = async (
  reply: BuildReply,
  entry: PlannedEntry,
  compileNpcs: ReturnType<WorldNpcCompilerFactory> | undefined,
): Promise<CompleteReply> => {
  if (reply.kind !== 'build-world') return reply;
  if (!compileNpcs) {
    throw new BuildFailure('build.worker', 'World build entry missing NPC compiler', 3);
  }
  const source = entry.files.find((f) => f.path === entry.sourcePath)!;
  const npcs = await compileNpcs(
    { source: parseWorldSource(source.source, source.path) },
    reply.archetypes,
    {
      sourcePath: entry.sourcePath,
      files: entry.files,
      workspace: readDirectoryWorkspace(entry.subConfigJson),
    },
  );
  return {
    kind: 'build-entry',
    productKind: reply.productKind,
    metadata: reply.metadata,
    targets: reply.targets.map((t) => ({ ...t, files: [...t.files, ...npcs] })),
  };
};

const buildResolvedDelivery = (
  entry: PlannedEntry,
  reply: CompleteEntryReply,
  extras: Pick<ResolvedBuildEntry, 'pkgInterfaces' | 'cueSummary' | 'warnings'>,
): ResolvedBuildEntry => {
  const {
    kind: _kind,
    audit: _audit,
    pkgInterfaces: _pkg,
    cueSummary: _cue,
    warnings: _warnings,
    ...delivery
  } = reply;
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
    pkgInterfaces: reply.pkgInterfaces,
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
  const complete = await Promise.all(
    replies.map((reply, idx) => attachWorldNpcArtifacts(reply, uncachedOther[idx]!, compileNpcs)),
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

const variantHashFileFor = (entry: PlannedEntry) =>
  entry.files.find(
    (f) =>
      f.path.endsWith(`/__variant_${entry.entry.entryName}.ashfox`) ||
      f.path === `__variant_${entry.entry.entryName}.ashfox`,
  );

interface VariantFileEntry {
  readonly entry: PlannedEntry;
  readonly file: Snapshot['files'][number];
}

const collectVariantsByOrigin = (modelEntries: readonly PlannedEntry[]) => {
  const byOrigin = new Map<string, VariantFileEntry[]>();
  for (const e of modelEntries) {
    const vf = variantHashFileFor(e);
    if (!vf) continue;
    const list = byOrigin.get(e.sourcePath) ?? [];
    list.push({ entry: e, file: vf });
    byOrigin.set(e.sourcePath, list);
  }
  return byOrigin;
};

const mapPkgVariantEntries = (
  pkg: WorkspaceExecutionPlan['config']['packages'][number],
  variantByOrigin: ReadonlyMap<string, readonly VariantFileEntry[]>,
) => {
  const prefix = pkg.root ? `${pkg.root}/` : '';
  return pkg.manifest.entries.flatMap((decl) => {
    const variants = variantByOrigin.get(joinPackagePath(pkg.root, decl.path));
    if (!variants) return [decl];
    return variants.map((v) => ({
      name: v.entry.entry.entryName,
      path:
        prefix && v.file.path.startsWith(prefix) ? v.file.path.slice(prefix.length) : v.file.path,
    }));
  });
};

const expandVariantHashInputs = (
  plan: WorkspaceExecutionPlan,
  snapshotFiles: Snapshot['files'],
  modelEntries: readonly PlannedEntry[],
) => {
  const variantByOrigin = collectVariantsByOrigin(modelEntries);
  if (variantByOrigin.size === 0) {
    return { config: plan.config, files: snapshotFiles, entries: modelEntries };
  }
  const filesMap = new Map(snapshotFiles.map((f) => [f.path, f]));
  for (const [origin, list] of variantByOrigin) {
    filesMap.delete(origin);
    for (const item of list) filesMap.set(item.file.path, item.file);
  }
  const entries = modelEntries.map((e) => {
    const vf = variantHashFileFor(e);
    return vf ? { ...e, sourcePath: vf.path, closurePaths: e.files.map((f) => f.path) } : e;
  });
  const config: WorkspaceExecutionPlan['config'] = {
    ...plan.config,
    packages: plan.config.packages.map((p) => ({
      ...p,
      manifest: { ...p.manifest, entries: mapPkgVariantEntries(p, variantByOrigin) },
    })),
  };
  return { config, files: [...filesMap.values()], entries };
};

export const resolveModelWorkspaceHashIfNeeded = (
  plan: WorkspaceExecutionPlan,
  snapshotFiles: Snapshot['files'],
  resolved: ReadonlyMap<string, ResolvedBuildEntry>,
  cache: DiskCacheContext,
): string => {
  const rawModelEntries = plan.entries.filter((e) => e.kind === 'model');
  const hasExportedModel = plan.config.exports.some((e) =>
    rawModelEntries.some((m) => entrySelectorKey(m.entry) === entrySelectorKey(e.entry)),
  );
  if (rawModelEntries.length === 0 || !hasExportedModel) return '';
  const { config, files, entries } = expandVariantHashInputs(plan, snapshotFiles, rawModelEntries);
  const filesByPath = new Map(files.map((f) => [f.path, f]));
  const pkgInterfacesByEntry = new Map(
    [...resolved.entries()]
      .filter(([, item]) => Boolean(item.pkgInterfaces))
      .map(([k, item]) => [k, item.pkgInterfaces!] as const),
  );
  const known = collectExactModelPackageInterfaces(
    entries,
    config,
    pkgInterfacesByEntry,
    cache,
    filesByPath,
  );
  return computeModelWorkspaceHash(config, files, entries, known, cache);
};
