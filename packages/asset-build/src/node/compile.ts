import { resolveSettings, type WorkspaceCueModelTarget } from '@ashfox/engine-core';
import { compareText } from '@ashfox/internal-contracts';
import { checkSnapshot, compileBundle } from '../bundle/compile';
import { generateWorkspaceHookBindings } from '../bundle/bindings';
import { generateBundleRuntimeSdk, normalizeSdkTargets } from '../bundle/sdk';
import type { CompiledBundle, FailureDiagnostic, Snapshot } from '../bundle/contract';
import {
  assertNoLoopPackBindings,
  finalizeNodeBundle,
  readCachedBuildEntry,
  requiresVorbisEncoder,
  type ResolvedBuildEntry,
} from './bundleCache';
import {
  createDiskCache,
  hasSettingsOverride,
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
import { planWorkspaceExecution, type PlannedEntry } from './entryPlan';
import { entrySelectorKey } from './planLayout';
import { createLazyVorbisGetter } from './packCache';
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
  plan: NonNullable<ReturnType<typeof planWorkspaceExecution>>,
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

const formatCheckWarnings = (
  warnings: readonly {
    readonly code: string;
    readonly file: string;
    readonly message: string;
    readonly hint?: string;
  }[],
) =>
  warnings.map((w) => ({
    severity: 'warning' as const,
    code: w.code,
    file: w.file,
    message: w.message,
    ...(w.hint !== undefined ? { hint: w.hint } : {}),
  }));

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
  if (!plan) {
    const checked = checkSnapshot(snapshot, effectiveOptions?.settings);
    const warnings = checked.warnings?.length ? formatCheckWarnings(checked.warnings) : [];
    return {
      sourceHash: checked.sourceHash,
      products: checked.products.map((p) => ({
        kind: p.kind,
        entry: p.entry,
        ...(p.kind === 'structure' ? { audit: p.structure.audit } : {}),
      })),
      ...(warnings.length > 0 ? { warnings } : {}),
    };
  }
  const { results, uncachedSounds, uncachedOther } = partitionCheckEntries(plan.entries, cache);
  const pool = createWorkerPool(
    poolWorkerModulePath(),
    uncachedSounds.length * 2 + uncachedOther.length,
    signal,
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

const attachNodeBundleExtras = (
  snapshot: Snapshot,
  bundle: CompiledBundle,
  options?: NodeBuildOptions,
): CompiledBundle => {
  const bindings =
    options?.bindings && options.bindings.length > 0
      ? generateWorkspaceHookBindings(snapshot.files, options.bindings)
      : undefined;
  const effectiveSdk = normalizeSdkTargets([
    ...(snapshot.config.sdk ?? []),
    ...(options?.sdk ?? []),
  ]);
  const sdk =
    effectiveSdk.length > 0
      ? generateBundleRuntimeSdk(
          snapshot.config.name,
          bundle.catalog,
          bundle.artifacts,
          effectiveSdk,
        )
      : undefined;
  return {
    ...bundle,
    ...(bindings && bindings.length > 0 ? { bindings } : {}),
    ...(sdk && sdk.length > 0 ? { sdk } : {}),
  };
};

const resolvePlannedEntryBuilds = async (
  plan: NonNullable<ReturnType<typeof planWorkspaceExecution>>,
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
  options?: NodeBuildOptions,
): Promise<CompiledBundle> => {
  const effectiveOptions = resolveBuildOptions(snapshot, options);
  const cache = createDiskCache(snapshot.root, toolchain, effectiveOptions);
  const plan = planWorkspaceExecution(snapshot, cache);
  if (!plan) {
    const checked = checkSnapshot(snapshot, effectiveOptions?.settings);
    const encoder = requiresVorbisEncoder(snapshot)
      ? await createLazyVorbisGetter(signal)()
      : undefined;
    return compileBundle(snapshot, toolchain, encoder, checked, options?.bindings, options?.sdk);
  }
  const resolved = await resolvePlannedEntryBuilds(
    plan,
    toTargetSpecs(plan),
    cache,
    signal,
    effectiveOptions,
  );
  assertNoLoopPackBindings(plan.config, resolved);
  const warnings = collectPlanWarnings(plan, [...resolved.values()]);
  const modelWorkspaceHash = resolveModelWorkspaceHashIfNeeded(
    plan,
    snapshot.files,
    resolved,
    cache,
  );
  const bundle = await finalizeNodeBundle(
    snapshot,
    plan,
    resolved,
    modelWorkspaceHash,
    toolchain,
    cache,
    signal,
  );
  const finalized = attachNodeBundleExtras(snapshot, bundle, options);
  pruneDiskCache(cache);
  const allWarnings = [...warnings, ...collectExportWarnings(plan.entries, resolved)];
  return allWarnings.length > 0 ? { ...finalized, warnings: allWarnings } : finalized;
};
