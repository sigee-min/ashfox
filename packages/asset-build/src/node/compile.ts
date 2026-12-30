import { prepareDirectoryModelGraph } from '@ashfox/engine-core/exports/nonWorld';
import type {
  HookSchemaDecl,
  SdkTarget,
  WorkspaceCueModelTarget,
} from '@ashfox/engine-core/exports/nonWorld';
import { compareText } from '@ashfox/internal-contracts';
import { generateBundleRuntimeSdk, normalizeSdkTargets } from '../bundle/sdk';
import type {
  CompiledBundle,
  FailureDiagnostic,
  Snapshot,
  DiskCacheContext,
} from '../bundle/contract';
import type { WorldAmbienceAdapter } from '../packs/game/contract';
import {
  assertNoLoopPackBindings,
  finalizeNodeBundle,
  type ResolvedBuildEntry,
} from './bundleCache';
import { cacheMetadata } from './cacheSchema';
import { cacheShape } from './cacheShape';
import {
  createDiskCache,
  pruneDiskCache,
  readCacheJson,
  writeCacheJson,
  type NodeBuildOptions,
} from './diskCache';
import {
  resolveUncachedCheckOthers,
  resolvePlannedEntryBuilds,
  runByWorkerKind,
  toTargetSpecs,
  type NodeCheckProduct,
} from './entryBuild';
import {
  planWorkspaceExecution,
  type PlannedEntry,
  type WorkspaceExecutionPlan,
} from './entryPlan';
import { entrySelectorKey, resolveBuildOptions } from './planLayout';
import {
  createBuildStage,
  materialize,
  withWorldDirectory,
  type BuildStage,
} from './regionalFiles';
import { compileUncachedSounds, soundBatches } from './soundCompile';
import { verifyWorkspaceCueLinks } from './verifyMeta';
import type { WorkerPoolHandle } from './workerPool';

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

const { record, array, literal, optional, union, tuple, text, number, count, boolean } = cacheShape;
const { cueSummary, diagnostics } = cacheMetadata;
const vec3 = tuple(number, number, number);
const suggestedFix = optional(
  record({ target: text, field: text, delta: optional(vec3), hint: text }),
);
const pillar = literal('architecture', 'facade', 'interior', 'craft');
const audit = record({
  schemaVersion: literal(1),
  profile: literal('structure', 'tree'),
  threshold: number,
  passed: boolean,
  score: number,
  grade: literal('fail', 'needs_work', 'pass', 'excellent'),
  hardGates: array(
    record({
      id: text,
      passed: boolean,
      message: text,
      targets: array(text),
      fix: text,
      suggestedFix,
    }),
  ),
  pillars: array(
    record({
      id: pillar,
      label: text,
      score: number,
      maxScore: number,
      metrics: array(
        record({
          id: text,
          label: text,
          score: number,
          maxScore: number,
          value: number,
          target: number,
          detail: text,
        }),
      ),
    }),
  ),
  topDeductions: array(
    record({
      metricId: text,
      pillar: union(pillar, literal('gate')),
      lostPoints: number,
      summary: text,
      targets: array(text),
      fix: text,
      suggestedFix,
    }),
  ),
  metrics: record({
    blockCount: count,
    interiorCells: count,
    walkableCells: count,
    walkableReachRatio: number,
    avgInteriorHeadroom: number,
    skyLeakRate: number,
    facadeReliefRatio: number,
    openingRatio: number,
    accessibleDoorways: count,
    lightSources: count,
    furnitureCount: count,
    distinctMaterials: count,
    shapeKinds: count,
    prefabUses: count,
    customAssetCount: count,
    greedyCompressionRatio: number,
    semanticRatio: number,
  }),
});
const checkProduct = record({
  kind: cacheShape.kind,
  entry: record({ packageName: text, entryName: text }),
  audit: optional(audit),
  cueSummary: optional(cueSummary),
  warnings: optional(diagnostics),
});
const validCheckProduct = (value: unknown, entry: PlannedEntry): value is NodeCheckProduct =>
  checkProduct(value) &&
  value.kind === entry.kind &&
  value.entry.packageName === entry.entry.packageName &&
  value.entry.entryName === entry.entry.entryName &&
  (value.audit !== undefined) === (entry.kind === 'structure') &&
  (value.cueSummary !== undefined) === (entry.kind === 'model');

const partitionCheckEntries = (entries: readonly PlannedEntry[], cache: DiskCacheContext) => {
  const results = new Map<string, NodeCheckProduct>();
  const uncached: PlannedEntry[] = [];
  for (const entry of entries) {
    const cached = readCacheJson<NodeCheckProduct>(
      cache,
      `check-${entry.closureHash}-${cache.fingerprint}`,
      (value): value is NodeCheckProduct => validCheckProduct(value, entry),
    );
    if (cached) results.set(entrySelectorKey(entry.entry), cached);
    else uncached.push(entry);
  }
  return { results, uncached };
};

const resolveUncachedCheckSounds = async (
  uncachedSounds: readonly PlannedEntry[],
  cache: DiskCacheContext,
  results: Map<string, NodeCheckProduct>,
  pool: WorkerPoolHandle,
  signal?: AbortSignal,
): Promise<void> => {
  for (const batch of soundBatches(uncachedSounds))
    await compileUncachedSounds(batch, pool, signal);
  for (const entry of uncachedSounds) {
    const product: NodeCheckProduct = { kind: 'sound', entry: entry.entry };
    results.set(entrySelectorKey(entry.entry), product);
    writeCacheJson(cache, `check-${entry.closureHash}-${cache.fingerprint}`, product);
  }
};

export const checkNodeSnapshot = async (
  snapshot: Snapshot,
  signal?: AbortSignal,
  options?: NodeBuildOptions,
): Promise<NodeCheckResult> => {
  const effectiveOptions = resolveBuildOptions(snapshot, options);
  const cache = createDiskCache(snapshot.root, 'node-check', effectiveOptions);
  const plan = planWorkspaceExecution(snapshot, cache, [], effectiveOptions.settings);
  const { results, uncached } = partitionCheckEntries(plan.entries, cache);
  await runByWorkerKind(uncached, options, signal, (batch, pool, executor) =>
    batch[0]!.kind === 'sound'
      ? resolveUncachedCheckSounds(batch, cache, results, pool, signal)
      : resolveUncachedCheckOthers(
          batch,
          cache,
          results,
          pool,
          executor.executeWorkerTask,
          signal,
          effectiveOptions.settings,
        ),
  );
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

const attachNodeBundleExtras = (
  bundle: CompiledBundle,
  effectiveSdk: readonly SdkTarget[],
  hookSchemas: readonly HookSchemaDecl[],
): CompiledBundle => {
  const sdk =
    effectiveSdk.length > 0
      ? generateBundleRuntimeSdk(bundle.catalog, effectiveSdk, hookSchemas)
      : undefined;
  return {
    ...bundle,
    ...(sdk && sdk.length > 0 ? { sdk } : {}),
  };
};

export const compileNodeBundle = async (
  snapshot: Snapshot,
  toolchain: string,
  signal?: AbortSignal,
  options?: NodeBuildOptions & { readonly sdk?: readonly [SdkTarget, ...SdkTarget[]] },
  worldAmbience?: WorldAmbienceAdapter,
): Promise<CompiledBundle> => {
  const effectiveOptions = resolveBuildOptions(snapshot, options);
  const cache = createDiskCache(snapshot.root, toolchain, effectiveOptions);
  const effectiveSdk = normalizeSdkTargets([
    ...(snapshot.config.sdk ?? []),
    ...(options?.sdk ?? []),
  ]);
  const plan = planWorkspaceExecution(snapshot, cache, effectiveSdk, effectiveOptions.settings);
  const compile = async (stage?: BuildStage) => {
    const resolved = await resolvePlannedEntryBuilds(plan, toTargetSpecs(plan), cache, signal, {
      ...effectiveOptions,
      stage,
    });
    assertNoLoopPackBindings(plan.config, resolved);
    const warnings = collectPlanWarnings(
      plan,
      plan.entries.map((entry) => resolved.get(entrySelectorKey(entry.entry))!),
    );
    const modelWorkspaceHash = modelLineage(plan);
    const bundle = await finalizeNodeBundle(
      snapshot,
      plan,
      resolved,
      modelWorkspaceHash,
      toolchain,
      cache,
      signal,
      effectiveOptions.settings,
      worldAmbience,
      stage?.store,
    );
    const finalized = attachNodeBundleExtras(bundle, effectiveSdk, plan.hookSchemas);
    pruneDiskCache(cache);
    const allWarnings = [...warnings, ...collectExportWarnings(plan.entries, resolved)];
    if (
      !snapshot.input.endsWith('.ashfox') &&
      !plan.config.exports.length &&
      !plan.config.packs?.length &&
      !effectiveSdk.length
    ) {
      allWarnings.push({
        severity: 'warning',
        code: 'build.noTargets',
        message: 'This workspace build has no delivery targets.',
        hint: 'Configure exports or packs, run ashfox build <entry.ashfox> directly, or use ashfox check for source validation.',
      });
    }
    return allWarnings.length > 0 ? { ...finalized, warnings: allWarnings } : finalized;
  };
  if (effectiveOptions.stage || !plan.entries.some((entry) => entry.kind === 'world'))
    return compile(effectiveOptions.stage);
  return withWorldDirectory(async (root) => {
    const bundle = await compile(createBuildStage(root));
    return { ...bundle, artifacts: materialize(bundle.artifacts) };
  });
};

// Worker artifacts are entry-scoped. Bind their lineage to the complete model graph.
const modelLineage = (plan: WorkspaceExecutionPlan): string => {
  const models = plan.entries.filter((e) => e.kind === 'model');
  const targets = new Set(plan.config.exports.map((e) => entrySelectorKey(e.entry)));
  if (!models.some((m) => targets.has(entrySelectorKey(m.entry)))) return '';
  const keepEntryPaths = new Set(models.map((e) => e.sourcePath));
  const keepModulePaths = new Set(models.flatMap((e) => e.closurePaths));
  return prepareDirectoryModelGraph(
    plan.config,
    plan.files.filter((f) => keepModulePaths.has(f.path)),
    keepEntryPaths,
  ).workspaceHash;
};
