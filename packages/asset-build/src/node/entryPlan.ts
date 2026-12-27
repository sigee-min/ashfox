import { SoundError } from '@ashfox/audio-core';
import {
  assertSoundWorkspaceBudget,
  createBuildModuleGraph,
  compileImpactModule,
  workspaceTarget,
  type BuildModuleGraph,
  checkWorkspaceModularity,
  computeDirectoryBuildIdentity,
  readDirectoryWorkspace,
  resolveSettings,
  type AshfoxSettings,
  type AshfoxSettingsOverride,
  isLibraryLogicalPath,
  summarizeSourceModularity,
  supportsDeliveryFormat,
  workspaceEntryDeclarations,
  type DirectoryFile,
  type GameAssetPack,
  type DirectoryWorkspace,
  type HookSchemaDecl,
  type ModelDamageStateMeta,
  type SdkTarget,
  type SourceModularitySummary,
  type WorkspaceEntrySelector,
} from '@ashfox/engine-core/exports/nonWorld';
import { compareText } from '@ashfox/internal-contracts';
import { BuildFailure, type Snapshot, type DiskCacheContext } from '../bundle/contract';
import { failureFromDiagnostics } from '../bundle/failure';
import { digest, json } from '../shared/digest';
import { cacheJson } from './cacheSchema';
import { cacheShape } from './cacheShape';
import { readCacheJson, writeCacheJson } from './diskCache';
import { createHookSourceCache, type HookSourceCache } from './hookCache';
import {
  assertWorkspaceLayout,
  buildSubConfigJson,
  entrySelectorKey,
  loadSourceMetadata,
  requireEntryClosure,
  sliceModelEntryVariants,
  validateDeclaredSnapshotFiles,
  type AssetEntryKind,
  type NativeSourceMetadata,
  type VariantEntrySlice,
} from './planLayout';
import { prepareNodeSound, validPreparedSound, type PreparedNodeSound } from './soundPlan';

const checkModularityIncremental = (
  files: readonly DirectoryFile[],
  fileHashByPath: ReadonlyMap<string, string>,
  cache: DiskCacheContext,
  fallbackCheck: () => boolean,
): boolean => {
  if (!cache.enabled) return fallbackCheck();
  const indexKey = `mod-files-v3-${cache.fingerprint}`;
  const cached = readCacheJson(cache, indexKey, cacheJson.modularityIndex) ?? {};
  const nextIndex: Record<string, SourceModularitySummary> = {};
  const seenBlocks = new Map<string, string>();
  let dirty = false;
  let potentialError = false;
  for (const file of files) {
    const fileKey = digest(
      `${file.path}\u0000${fileHashByPath.get(file.path) ?? digest(file.source)}`,
    );
    let summary = Object.hasOwn(cached, fileKey) ? cached[fileKey] : undefined;
    if (!summary) {
      summary = summarizeSourceModularity(file.source);
      dirty = true;
    }
    nextIndex[fileKey] = summary;
    if (summary.inlineSchema) potentialError = true;
    const isLibrary = isLibraryLogicalPath(file.path);
    for (const block of summary.blocks) {
      const prev = seenBlocks.get(block);
      if (!prev) seenBlocks.set(block, file.path);
      else if (prev !== file.path && (!isLibrary || !isLibraryLogicalPath(prev)))
        potentialError = true;
    }
  }
  if (dirty || Object.keys(cached).length !== Object.keys(nextIndex).length) {
    writeCacheJson(cache, indexKey, nextIndex);
  }
  return potentialError ? fallbackCheck() : true;
};

export interface PlannedEntry {
  readonly modules: BuildModuleGraph;
  readonly kind: AssetEntryKind;
  readonly entry: WorkspaceEntrySelector;
  readonly sourcePath: string;
  readonly closurePaths: readonly string[];
  readonly files: readonly DirectoryFile[];
  readonly subConfigJson: string;
  readonly closureHash: string;
  readonly preparedSound?: PreparedNodeSound;
  readonly damageState?: ModelDamageStateMeta;
}

export interface WorkspaceExecutionPlan {
  readonly ok: true;
  readonly config: DirectoryWorkspace;
  readonly files: readonly DirectoryFile[];
  readonly sourceHash: string;
  readonly buildKey: string;
  readonly entries: readonly PlannedEntry[];
  readonly fileHashByPath: ReadonlyMap<string, string>;
  readonly fontSources: ReadonlyMap<string, ReadonlyMap<string, DirectoryFile>>;
  readonly impacts: ReadonlyMap<string, ReturnType<typeof compileImpactModule>>;
  readonly hookSchemas: readonly HookSchemaDecl[];
}

interface PlanningCaches {
  readonly modules: BuildModuleGraph;
  readonly disk: DiskCacheContext;
  readonly hooks: HookSourceCache;
}

const prepareEntrySound = (
  entryPath: string,
  entryName: string,
  closureHash: string,
  files: readonly DirectoryFile[],
  caches: PlanningCaches,
): PreparedNodeSound => {
  const cache = caches.disk;
  const key = `sound-prep-${closureHash}-${cache.fingerprint}`;
  const cached = readCacheJson(cache, key, (value): value is PreparedNodeSound =>
    validPreparedSound(value, entryName),
  );
  if (cached) return cached;
  try {
    const prepared = prepareNodeSound(
      new Map(files.map((file) => [file.path, file])),
      entryPath,
      entryName,
      caches.modules,
      caches.hooks.read,
    );
    writeCacheJson(cache, key, prepared);
    return prepared;
  } catch (error) {
    if (error instanceof SoundError) {
      throw failureFromDiagnostics([
        {
          code: 'sound.invalid',
          file: entryPath,
          message: error.message,
          ...(error.hint !== undefined ? { hint: error.hint } : {}),
        },
      ]);
    }
    throw error;
  }
};

const assertValidPackSoundBinding = (
  packName: string,
  sound: Extract<
    NonNullable<DirectoryWorkspace['packs']>[number],
    { readonly format: 'minecraft_java' }
  >['sounds'][number],
  entry: PlannedEntry | undefined,
): void => {
  if (!entry || entry.kind !== 'sound' || !entry.preparedSound) {
    throw new BuildFailure('pack.source', `Pack sound source kind mismatch: ${sound.source}`);
  }
  const rawVariants = entry.preparedSound.resolvedRecipe.variants;
  const available = new Set(
    Array.isArray(rawVariants) ? rawVariants.map((v) => String((v as { id?: unknown }).id)) : [],
  );
  if (sound.variants !== 'all' && sound.variants.some((v) => !available.has(v.id))) {
    throw new BuildFailure(
      'pack.variant',
      `Unknown sound variant in pack: ${packName}/${sound.id}`,
    );
  }
};

function bindFonts(
  name: string,
  fonts: NonNullable<GameAssetPack['ui']>['fonts'],
  config: DirectoryWorkspace,
  filesByPath: ReadonlyMap<string, DirectoryFile>,
  reachable: Set<string>,
) {
  const sources = new Map<string, DirectoryFile>();
  for (const [id, font] of Object.entries(fonts)) {
    const path = workspaceTarget(config, font.source);
    const file = path && filesByPath.get(path);
    if (!file)
      throw new BuildFailure(
        'pack.source',
        name + '/ui/fonts/' + id + '/source: missing ' + font.source,
      );
    reachable.add(file.path);
    sources.set(font.source, file);
  }
  return sources;
}

const planPackBindings = (
  config: DirectoryWorkspace,
  byEntry: ReadonlyMap<string, PlannedEntry>,
  filesByPath: ReadonlyMap<string, DirectoryFile>,
  reachable: Set<string>,
) => {
  const fontSources = new Map<string, Map<string, DirectoryFile>>();
  const impacts = new Map<string, ReturnType<typeof compileImpactModule>>();
  const exportsByName = new Map<string, PlannedEntry>();
  for (const target of config.exports) {
    const entry = byEntry.get(entrySelectorKey(target.entry));
    if (!entry) {
      throw new BuildFailure(
        'export.entry',
        `Missing compiled product for export "${target.name}".`,
      );
    }
    if (!supportsDeliveryFormat(entry.kind, target.format)) {
      throw new BuildFailure(
        'export.format',
        `Export format does not match entry kind: ${target.name}`,
      );
    }
    exportsByName.set(target.name, entry);
  }
  for (const pack of config.packs ?? []) {
    if (pack.format === 'minecraft_java') {
      for (const sound of pack.sounds)
        assertValidPackSoundBinding(pack.name, sound, exportsByName.get(sound.source));
      continue;
    }
    if (pack.ui)
      fontSources.set(
        pack.name,
        bindFonts(pack.name, pack.ui.fonts, config, filesByPath, reachable),
      );
    if (!pack.impacts) continue;
    const catalog = pack.assets.map(({ id, source }) => {
      const entry = exportsByName.get(source)!;
      return {
        id,
        kind: entry.kind,
        variants: entry.preparedSound?.resolvedRecipe.variants,
      };
    });
    const compiled = compileImpactModule(pack.impacts, filesByPath, config, catalog);
    for (const path of compiled.paths) reachable.add(path);
    impacts.set(pack.name, compiled);
  }
  return { impacts, fontSources };
};

interface SoundBudgetState {
  sources: number;
  readonly totals: { outputFrames: number; eventFrames: number; weightedFrames: number };
}

const resolvePlannedEntry = (
  config: DirectoryWorkspace,
  item: { readonly entry: WorkspaceEntrySelector; readonly path: string },
  filesByPath: ReadonlyMap<string, DirectoryFile>,
  fileHashByPath: ReadonlyMap<string, string>,
  metaByPath: ReadonlyMap<string, NativeSourceMetadata>,
  caches: PlanningCaches,
  soundBudget: SoundBudgetState,
): PlannedEntry => {
  const { kind, paths: closurePaths } = requireEntryClosure(item.path, config, metaByPath);
  const subConfigJson = buildSubConfigJson(config, item.entry, item.path, new Set(closurePaths));
  const files = closurePaths.map((p) => filesByPath.get(p)!);
  const fileHashes = closurePaths.map((p) => fileHashByPath.get(p)!);
  const closureHash = digest(json({ entry: item.entry, subConfigJson, fileHashes }));
  let preparedSound: PreparedNodeSound | undefined;
  if (kind === 'sound') {
    preparedSound = prepareEntrySound(item.path, item.entry.entryName, closureHash, files, caches);
    soundBudget.sources += 1;
    soundBudget.totals.outputFrames += preparedSound.budget.outputFrames;
    soundBudget.totals.eventFrames += preparedSound.budget.eventFrames;
    soundBudget.totals.weightedFrames += preparedSound.budget.weightedFrames;
    assertSoundWorkspaceBudget(item.path, soundBudget.sources, soundBudget.totals);
  }
  return {
    kind,
    modules: caches.modules,
    entry: item.entry,
    sourcePath: item.path,
    closurePaths,
    files,
    subConfigJson,
    closureHash,
    preparedSound,
  };
};

const buildVariantPlannedEntry = (
  sourcePath: string,
  closurePaths: readonly string[],
  fileHashByPath: ReadonlyMap<string, string>,
  slice: VariantEntrySlice,
  modules: BuildModuleGraph,
): PlannedEntry => {
  const { entry, variantPath, files, subConfigJson, damageState } = slice;
  const fileHashes = files.map((file) =>
    file.path === variantPath ? digest(file.source) : fileHashByPath.get(file.path)!,
  );
  return {
    kind: 'model',
    modules,
    entry,
    sourcePath,
    closurePaths,
    files,
    subConfigJson,
    closureHash: digest(
      json({
        entry,
        subConfigJson,
        fileHashes,
        ...(damageState ? { damageState } : {}),
      }),
    ),
    ...(damageState ? { damageState } : {}),
  };
};

const resolvePlannedEntriesForItem = (
  config: DirectoryWorkspace,
  item: { readonly entry: WorkspaceEntrySelector; readonly path: string },
  filesByPath: ReadonlyMap<string, DirectoryFile>,
  fileHashByPath: ReadonlyMap<string, string>,
  metaByPath: ReadonlyMap<string, NativeSourceMetadata>,
  caches: PlanningCaches,
  soundBudget: SoundBudgetState,
): readonly PlannedEntry[] => {
  const base = resolvePlannedEntry(
    config,
    item,
    filesByPath,
    fileHashByPath,
    metaByPath,
    caches,
    soundBudget,
  );
  if (base.kind !== 'model') return [base];
  const variants = sliceModelEntryVariants(config, item, base.closurePaths, filesByPath);
  if (variants.length === 0) return [base];
  return variants.map((v) =>
    buildVariantPlannedEntry(item.path, base.closurePaths, fileHashByPath, v, caches.modules),
  );
};

const resolveAllPlannedEntries = (
  config: DirectoryWorkspace,
  rawEntries: readonly { readonly entry: WorkspaceEntrySelector; readonly path: string }[],
  filesByPath: ReadonlyMap<string, DirectoryFile>,
  fileHashByPath: ReadonlyMap<string, string>,
  metaByPath: ReadonlyMap<string, NativeSourceMetadata>,
  caches: PlanningCaches,
): {
  readonly planned: readonly PlannedEntry[];
  readonly reachable: Set<string>;
} => {
  const reachable = new Set<string>();
  const planned: PlannedEntry[] = [];
  const soundBudget: SoundBudgetState = {
    sources: 0,
    totals: { outputFrames: 0, eventFrames: 0, weightedFrames: 0 },
  };
  for (const item of rawEntries) {
    const entries = resolvePlannedEntriesForItem(
      config,
      item,
      filesByPath,
      fileHashByPath,
      metaByPath,
      caches,
      soundBudget,
    );
    for (const entry of entries) {
      for (const p of entry.closurePaths) reachable.add(p);
      planned.push(entry);
    }
  }
  return { planned, reachable };
};

const computeFilesDigest = (
  files: readonly DirectoryFile[],
  fileHashByPath: ReadonlyMap<string, string>,
): string =>
  digest(
    json(
      files
        .map((f) => [f.path, fileHashByPath.get(f.path)!] as const)
        .sort((a, b) => compareText(a[0], b[0])),
    ),
  );

const assertModularityCached = (
  files: readonly DirectoryFile[],
  fileHashByPath: ReadonlyMap<string, string>,
  filesDigest: string,
  cache: DiskCacheContext,
): void => {
  const key = `mod-${filesDigest}-${cache.fingerprint}`;
  if (readCacheJson(cache, key, cacheShape.success)?.ok) return;
  const ok = checkModularityIncremental(
    files,
    fileHashByPath,
    cache,
    () => checkWorkspaceModularity(files).ok,
  );
  if (!ok) {
    const result = checkWorkspaceModularity(files);
    const errors = result.diagnostics
      .filter((d) => d.severity === 'error')
      .map((d) => ({
        code: d.code,
        file: d.file,
        message: d.message,
        ...(d.hint !== undefined ? { hint: d.hint } : {}),
        location: { file: d.file, line: d.span.start.line, column: d.span.start.column },
      }));
    throw failureFromDiagnostics(errors);
  }
  writeCacheJson(cache, key, { ok: true });
};

const resolveBuildIdentityCached = (
  configuration: string,
  config: DirectoryWorkspace,
  files: readonly DirectoryFile[],
  filesDigest: string,
  settings: AshfoxSettings,
  hasWorld: boolean,
  hasStructure: boolean,
  cache: DiskCacheContext,
): { readonly sourceHash: string; readonly buildKey: string } => {
  const key = `buildid-${digest(json([configuration, settings, hasWorld, hasStructure]))}-${filesDigest}-${cache.fingerprint}`;
  const hit = readCacheJson(cache, key, cacheJson.buildIdentity);
  if (hit) return hit;
  const identity = computeDirectoryBuildIdentity(config, files, settings, hasWorld, hasStructure);
  writeCacheJson(cache, key, identity);
  return identity;
};

const assertAllSourcesReachable = (
  files: readonly DirectoryFile[],
  reachable: ReadonlySet<string>,
): void => {
  const unreachable = files.find((f) => !reachable.has(f.path));
  if (unreachable) {
    const message = `Workspace source "${unreachable.path}" is not reachable from any declared entry`;
    throw new BuildFailure('source.unused', message, 1, [
      { severity: 'error', code: 'source.unused', file: unreachable.path, message },
    ]);
  }
};

export const planWorkspaceExecution = (
  snapshot: Snapshot,
  cache: DiskCacheContext,
  sdk: readonly SdkTarget[] = [],
  settings?: AshfoxSettingsOverride,
): WorkspaceExecutionPlan => {
  const config = readDirectoryWorkspace(snapshot.configuration);
  // The sealed snapshot owns the complete import closure, including absent sources.
  const files = snapshot.files;
  const filesByPath = validateDeclaredSnapshotFiles(config, files);
  const fileHashByPath = new Map(files.map((f) => [f.path, digest(f.source)]));
  const filesDigest = computeFilesDigest(files, fileHashByPath);
  assertModularityCached(files, fileHashByPath, filesDigest, cache);
  const rawEntries = workspaceEntryDeclarations(config);
  if (!rawEntries.length) {
    throw new BuildFailure('source.entry', 'Workspace must declare an entry', 1, [
      { severity: 'error', code: 'source.entry', message: 'Workspace must declare an entry' },
    ]);
  }
  const modules = createBuildModuleGraph(filesByPath, filesByPath.packages!);
  const metaByPath = loadSourceMetadata(files, cache, modules.inspect);
  assertWorkspaceLayout(
    config,
    metaByPath,
    rawEntries.map((e) => e.path),
  );
  const hooks = createHookSourceCache(files, fileHashByPath, cache);
  const resolved = resolveAllPlannedEntries(
    config,
    rawEntries,
    filesByPath,
    fileHashByPath,
    metaByPath,
    { disk: cache, hooks, modules },
  );

  const byEntry = new Map(resolved.planned.map((e) => [entrySelectorKey(e.entry), e]));
  const bound = { ...config, packages: filesByPath.packages! };
  const { impacts, fontSources } = planPackBindings(
    bound,
    byEntry,
    filesByPath,
    resolved.reachable,
  );
  assertAllSourcesReachable(files, resolved.reachable);
  const hookSchemas = sdk.length > 0 ? hooks.collectSchemas() : [];
  const identity = resolveBuildIdentityCached(
    snapshot.configuration,
    bound,
    files,
    filesDigest,
    resolveSettings(config.settings, settings),
    resolved.planned.some((e) => e.kind === 'world'),
    resolved.planned.some((e) => e.kind === 'structure'),
    cache,
  );
  hooks.commit();
  return {
    ok: true,
    config,
    files,
    ...identity,
    entries: resolved.planned,
    fileHashByPath,
    impacts,
    fontSources,
    hookSchemas,
  };
};
