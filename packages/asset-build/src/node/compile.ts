import {
  collectWorkspaceHookSchemas,
  hasSettingsOverride,
  hookSourceFailure,
  resolveSettings,
  summarizeHookSchemas,
  type HookSchemaDecl,
  type HookSchemaSummary,
  type SdkTarget,
  type WorkspaceCueModelTarget,
} from '@ashfox/engine-core';
import { compareText } from '@ashfox/internal-contracts';
import { generateBundleRuntimeSdk, normalizeSdkTargets } from '../bundle/sdk';
import type { CompiledBundle, FailureDiagnostic, Snapshot } from '../bundle/contract';
import { failureFromDiagnostics } from '../bundle/failure';
import { digest, json } from '../shared/digest';
import {
  assertNoLoopPackBindings,
  finalizeNodeBundle,
  readCachedBuildEntry,
  type ResolvedBuildEntry,
} from './bundleCache';
import {
  createDiskCache,
  pruneDiskCache,
  readCacheJson,
  writeCacheJson,
  type DiskCacheContext,
  type NodeBuildOptions,
} from './diskCache';
import {
  resolveModelWorkspaceHashIfNeeded,
  resolveUncachedCheckOthers,
  resolveUncachedOtherBuilds,
  toTargetSpecs,
  type NodeCheckProduct,
} from './entryBuild';
import {
  planWorkspaceExecution,
  type PlannedEntry,
  type WorkspaceExecutionPlan,
} from './entryPlan';
import { entrySelectorKey } from './planLayout';
import { compileUncachedSounds, resolveUncachedSoundBuilds } from './soundCompile';
import { verifyWorkspaceCueLinks } from './verifyMeta';
import { createWorkerPool } from './workerPool';
import { poolWorkerModulePath, type TargetExportSpec } from './workerTask';

interface NodeCheckResult {
  readonly sourceHash: string;
  readonly products: readonly NodeCheckProduct[];
  readonly warnings?: readonly FailureDiagnostic[];
}

/** Workspace cue-link warnings, then each entry's own warnings. */
const collectPlanWarnings = (
  plan: WorkspaceExecutionPlan,
  entries: readonly {
    readonly cueSummary?: WorkspaceCueModelTarget;
    readonly warnings?: readonly FailureDiagnostic[];
  }[],
): readonly FailureDiagnostic[] => {
  const sounds = plan.entries.filter((e) => e.kind === 'sound').map((e) => e.entry.entryName);
  const vfx = plan.entries.filter((e) => e.kind === 'vfx').map((e) => e.entry.entryName);
  const models = entries.flatMap((e) => (e.cueSummary ? [e.cueSummary] : []));
  return [
    ...verifyWorkspaceCueLinks(plan.config, sounds, vfx, models),
    ...entries.flatMap((e) => e.warnings ?? []),
  ];
};

const partitionCheckEntries = (entries: readonly PlannedEntry[], cache: DiskCacheContext) => {
  const results = new Map<string, NodeCheckProduct>();
  const uncachedSounds: PlannedEntry[] = [];
  const uncachedOther: PlannedEntry[] = [];
  for (const entry of entries) {
    const cached = readCacheJson<NodeCheckProduct>(
      cache,
      `check-${entry.closureHash}-${cache.fingerprint}`,
    );
    if (cached) results.set(entrySelectorKey(entry.entry), cached);
    else if (entry.kind === 'sound') uncachedSounds.push(entry);
    else uncachedOther.push(entry);
  }
  return { results, uncachedSounds, uncachedOther };
};

const resolveUncachedCheckSounds = async (
  uncachedSounds: readonly PlannedEntry[],
  cache: DiskCacheContext,
  results: Map<string, NodeCheckProduct>,
  pool: ReturnType<typeof createWorkerPool>,
  signal?: AbortSignal,
): Promise<void> => {
  if (uncachedSounds.length === 0) return;
  await compileUncachedSounds(uncachedSounds, pool, signal);
  for (const entry of uncachedSounds) {
    const product: NodeCheckProduct = { kind: 'sound', entry: entry.entry };
    results.set(entrySelectorKey(entry.entry), product);
    writeCacheJson(cache, `check-${entry.closureHash}-${cache.fingerprint}`, product);
  }
};

/** Resolves defaults, workspace settings, and external overrides before cache and worker dispatch. */
const resolveBuildOptions = (
  snapshot: Snapshot,
  options?: NodeBuildOptions,
): NodeBuildOptions | undefined => {
  const hasOverride =
    hasSettingsOverride(snapshot.config.settings) || hasSettingsOverride(options?.settings);
  if (!hasOverride) return options;
  return {
    ...(options ?? {}),
    settings: resolveSettings(snapshot.config.settings, options?.settings),
  };
};

export const checkNodeSnapshot = async (
  snapshot: Snapshot,
  signal?: AbortSignal,
  options?: NodeBuildOptions,
): Promise<NodeCheckResult> => {
  const effectiveOptions = resolveBuildOptions(snapshot, options);
  const cache = createDiskCache(snapshot.root, 'node-check', effectiveOptions);
  const plan = planWorkspaceExecution(snapshot, cache);
  const { results, uncachedSounds, uncachedOther } = partitionCheckEntries(plan.entries, cache);
  const pool = createWorkerPool(
    poolWorkerModulePath(),
    uncachedSounds.length * 2 + uncachedOther.length,
    signal,
    undefined,
    options?.offloadSingleTask ?? false,
  );
  try {
    await Promise.all([
      resolveUncachedCheckSounds(uncachedSounds, cache, results, pool, signal),
      resolveUncachedCheckOthers(
        uncachedOther,
        cache,
        results,
        pool,
        signal,
        effectiveOptions?.settings,
      ),
    ]);
  } finally {
    await pool.close();
  }
  const ordered = [...plan.entries]
    .sort((a, b) =>
      compareText(
        `${a.entry.packageName}:${a.entry.entryName}`,
        `${b.entry.packageName}:${b.entry.entryName}`,
      ),
    )
    .map((e) => results.get(entrySelectorKey(e.entry))!);
  const warnings = collectPlanWarnings(plan, ordered);
  pruneDiskCache(cache);
  return {
    sourceHash: plan.sourceHash,
    products: ordered,
    ...(warnings.length > 0 ? { warnings } : {}),
  };
};

const collectExportWarnings = (
  entries: readonly PlannedEntry[],
  resolved: ReadonlyMap<string, ResolvedBuildEntry>,
): readonly FailureDiagnostic[] =>
  entries
    .flatMap((entry) => resolved.get(entrySelectorKey(entry.entry))?.targets ?? [])
    .sort((a, b) => compareText(a.targetName, b.targetName))
    .flatMap((target) => target.diagnostics ?? []);

const partitionBuildEntries = (
  entries: readonly PlannedEntry[],
  targetsByEntry: ReadonlyMap<string, readonly TargetExportSpec[]>,
  cache: DiskCacheContext,
) => {
  const resolved = new Map<string, ResolvedBuildEntry>();
  const uncachedSounds: PlannedEntry[] = [];
  const uncachedOther: PlannedEntry[] = [];
  for (const entry of entries) {
    const key = entrySelectorKey(entry.entry);
    const hit = readCachedBuildEntry(entry, targetsByEntry.get(key) ?? [], cache);
    if (hit) resolved.set(key, hit);
    else if (entry.kind === 'sound') uncachedSounds.push(entry);
    else uncachedOther.push(entry);
  }
  return { resolved, uncachedSounds, uncachedOther };
};

/** Cache only successful source-owned summaries, sharing them across all entry closures. */
const resolveWorkspaceHookSchemas = (
  plan: WorkspaceExecutionPlan,
  cache: DiskCacheContext,
): readonly HookSchemaDecl[] => {
  type SchemaIndex = Record<string, readonly HookSchemaSummary[]>;
  const indexKey = `hook-schema-${cache.fingerprint}`;
  const cached = readCacheJson<SchemaIndex>(cache, indexKey) ?? {};
  const next: SchemaIndex = {};
  const summaries: HookSchemaSummary[] = [];
  let dirty = false;
  for (const file of [...plan.files].sort((a, b) => compareText(a.path, b.path))) {
    const key = digest(json([file.path, plan.fileHashByPath.get(file.path)]));
    let schemas = Object.hasOwn(cached, key) ? cached[key] : undefined;
    if (!schemas) {
      const result = summarizeHookSchemas(file);
      if (!result.ok) throw failureFromDiagnostics(result.diagnostics.map(hookSourceFailure));
      schemas = result.schemas;
      dirty = true;
    }
    next[key] = schemas;
    summaries.push(...schemas);
  }
  const merged = collectWorkspaceHookSchemas(summaries);
  if (!merged.ok) throw failureFromDiagnostics(merged.diagnostics.map(hookSourceFailure));
  if (dirty || Object.keys(cached).length !== Object.keys(next).length) {
    writeCacheJson(cache, indexKey, next);
  }
  return merged.schemas;
};

const attachNodeBundleExtras = (
  plan: WorkspaceExecutionPlan,
  bundle: CompiledBundle,
  effectiveSdk: readonly SdkTarget[],
  hookSchemas: readonly HookSchemaDecl[],
): CompiledBundle => {
  const sdk =
    effectiveSdk.length > 0
      ? generateBundleRuntimeSdk(
          plan.config.name,
          bundle.catalog,
          bundle.artifacts,
          effectiveSdk,
          hookSchemas,
        )
      : undefined;
  return {
    ...bundle,
    ...(sdk && sdk.length > 0 ? { sdk } : {}),
  };
};

const resolvePlannedEntryBuilds = async (
  plan: WorkspaceExecutionPlan,
  targetsByEntry: ReadonlyMap<string, readonly TargetExportSpec[]>,
  cache: DiskCacheContext,
  signal?: AbortSignal,
  options?: NodeBuildOptions,
): Promise<Map<string, ResolvedBuildEntry>> => {
  const { resolved, uncachedSounds, uncachedOther } = partitionBuildEntries(
    plan.entries,
    targetsByEntry,
    cache,
  );
  const pool = createWorkerPool(
    poolWorkerModulePath(),
    uncachedSounds.length * 2 + uncachedOther.length,
    signal,
    undefined,
    options?.offloadSingleTask ?? false,
  );
  try {
    await Promise.all([
      resolveUncachedSoundBuilds(uncachedSounds, targetsByEntry, cache, resolved, pool, signal),
      resolveUncachedOtherBuilds(
        uncachedOther,
        targetsByEntry,
        cache,
        resolved,
        pool,
        signal,
        options?.settings,
      ),
    ]);
  } finally {
    await pool.close();
  }
  return resolved;
};

export const compileNodeBundle = async (
  snapshot: Snapshot,
  toolchain: string,
  signal?: AbortSignal,
  options?: NodeBuildOptions & { readonly sdk?: readonly [SdkTarget, ...SdkTarget[]] },
): Promise<CompiledBundle> => {
  const effectiveOptions = resolveBuildOptions(snapshot, options);
  const cache = createDiskCache(snapshot.root, toolchain, effectiveOptions);
  const effectiveSdk = normalizeSdkTargets([
    ...(snapshot.config.sdk ?? []),
    ...(options?.sdk ?? []),
  ]);
  const plan = planWorkspaceExecution(snapshot, cache);
  const hookSchemas = effectiveSdk.length > 0 ? resolveWorkspaceHookSchemas(plan, cache) : [];
  const resolved = await resolvePlannedEntryBuilds(
    plan,
    toTargetSpecs(plan),
    cache,
    signal,
    effectiveOptions,
  );
  assertNoLoopPackBindings(plan.config, resolved);
  const warnings = collectPlanWarnings(plan, [...resolved.values()]);
  const modelWorkspaceHash = resolveModelWorkspaceHashIfNeeded(plan, plan.files, resolved, cache);
  const bundle = await finalizeNodeBundle(
    snapshot,
    plan,
    resolved,
    modelWorkspaceHash,
    toolchain,
    cache,
    signal,
  );
  const finalized = attachNodeBundleExtras(plan, bundle, effectiveSdk, hookSchemas);
  pruneDiskCache(cache);
  const allWarnings = [...warnings, ...collectExportWarnings(plan.entries, resolved)];
  return allWarnings.length > 0 ? { ...finalized, warnings: allWarnings } : finalized;
};
