import {
  collectEntryClosure,
  libraryPackages,
  hasSettingsOverride,
  mergeSettingsOverrides,
  validateSettingsLayer,
  workspaceEntryDeclarations,
  declaredFiles,
  elaborateModelVariants,
  sourceFailures,
  type SourceFailure,
  inspectNativeSource,
  joinPackagePath,
  readDirectoryWorkspace,
  sliceWorkspace,
  prepareDirectoryModelGraph,
  validateWorkspaceLayout,
  type AshfoxSettingsOverride,
  type DeclaredAssetKind,
  type DirectoryFile,
  type DirectoryWorkspace,
  type ElaboratedVariantSource,
  type ModelDamageStateMeta,
  type NativeSourceMetadata,
  type WorkspaceEntrySelector,
} from '@ashfox/engine-core/exports/nonWorld';
import { BuildFailure, type Snapshot, type DiskCacheContext } from '../bundle/contract';
import { failureFromDiagnostics, toBuildFailure } from '../bundle/failure';
import { digest, json } from '../shared/digest';
import { cacheJson } from './cacheSchema';
import { createDiskCache, readCacheJson, writeCacheJson, type NodeBuildOptions } from './diskCache';
import { loadLibraryCatalog } from './stdlib';

export { joinPackagePath, type DeclaredAssetKind as AssetEntryKind, type NativeSourceMetadata };

export const entrySelectorKey = (entry: WorkspaceEntrySelector): string =>
  JSON.stringify([entry.packageName, entry.entryName]);

// Keep explicit overrides only so downstream world water resolution distinguishes
// unset leaves from explicit overrides that happen to equal built-in defaults.
export const resolveBuildOptions = (
  snapshot: Snapshot,
  options?: NodeBuildOptions,
): Omit<NodeBuildOptions, 'settings'> & {
  readonly settings?: AshfoxSettingsOverride;
} => {
  const { settings, ...rest } = options ?? {};
  const effective = mergeSettingsOverrides(
    validateSettingsLayer(snapshot.config.settings, 'workspace.settings'),
    validateSettingsLayer(settings, 'settings'),
  );
  return hasSettingsOverride(effective) ? { ...rest, settings: effective } : rest;
};

/**
 * Per-file source metadata, indexed by content key. The index is rebuilt from the current
 * snapshot's keys only, so it stays bounded by the workspace instead of growing per edit.
 */
const inspectFile = (
  file: DirectoryFile,
  errors: SourceFailure[],
  inspect = inspectNativeSource,
) => {
  try {
    return inspect(file.source, file.path);
  } catch (error) {
    const failures = sourceFailures(error);
    if (!failures) throw error;
    errors.push(...failures);
    return undefined;
  }
};
export const loadSourceMetadata = (
  files: readonly DirectoryFile[],
  cache?: DiskCacheContext,
  inspect = inspectNativeSource,
): ReadonlyMap<string, NativeSourceMetadata> => {
  const indexKey = cache ? `meta-${cache.fingerprint}` : '';
  const cached = cache?.enabled
    ? (readCacheJson(cache, indexKey, cacheJson.sourceMetadata) ?? {})
    : {};
  const nextIndex: Record<string, NativeSourceMetadata> = {};
  const result = new Map<string, NativeSourceMetadata>();
  const errors: SourceFailure[] = [];
  let dirty = false;
  for (const file of files) {
    const fileKey = digest(`${file.path}\u0000${file.source}`);
    let meta = Object.hasOwn(cached, fileKey) ? cached[fileKey] : undefined;
    if (!meta) {
      meta = inspectFile(file, errors, inspect);
      if (!meta) continue;
      dirty = true;
    }
    nextIndex[fileKey] = meta;
    result.set(file.path, meta);
  }
  if (errors.length) throw failureFromDiagnostics(errors);
  dirty ||= Object.keys(cached).length !== Object.keys(nextIndex).length;
  if (dirty && cache?.enabled) writeCacheJson(cache, indexKey, nextIndex);
  return result;
};

export const assertWorkspaceLayout = (
  config: DirectoryWorkspace,
  metaByPath: ReadonlyMap<string, NativeSourceMetadata>,
  entryPaths: readonly string[],
): void => {
  const violation = validateWorkspaceLayout(config, metaByPath, entryPaths);
  if (violation) {
    const { code, path: file, message } = violation;
    throw failureFromDiagnostics([{ code, file, message }]);
  }
};

export const validateDeclaredSnapshotFiles = (
  config: DirectoryWorkspace,
  files: readonly DirectoryFile[],
): ReturnType<typeof declaredFiles> => {
  try {
    return declaredFiles(config, files, undefined, loadLibraryCatalog(config));
  } catch (error) {
    const failure = toBuildFailure(error);
    // A workspace-wide budget diagnostic has no file in the Node report.
    if (failure.code === 'source.budget')
      throw new BuildFailure(failure.code, failure.message, failure.exitCode, [
        { severity: 'error', code: failure.code, message: failure.message },
      ]);
    throw failure;
  }
};

export const buildSubConfigJson = (
  config: DirectoryWorkspace,
  _ownerEntry: WorkspaceEntrySelector,
  ownerPath: string,
  closureSet: ReadonlySet<string>,
): string =>
  sliceWorkspace({
    config,
    keepEntryPaths: new Set([ownerPath]),
    keepModulePaths: closureSet,
    dropEmptyPackages: true,
    includeUndeclaredDeps: true,
  }).configJson;

export interface VariantEntrySlice {
  readonly entry: WorkspaceEntrySelector;
  readonly variantPath: string;
  readonly files: readonly DirectoryFile[];
  readonly subConfigJson: string;
  readonly damageState?: ModelDamageStateMeta;
}

const variantPaths = (
  pkgRoot: string,
  fullPath: string,
  modelId: string,
): readonly [string, string] => {
  const rel =
    pkgRoot && fullPath.startsWith(`${pkgRoot}/`) ? fullPath.slice(pkgRoot.length + 1) : fullPath;
  const slash = rel.lastIndexOf('/');
  const dir = slash >= 0 ? rel.slice(0, slash + 1) : '';
  const variantRel = `${dir}__variant_${modelId}.ashfox`;
  return [variantRel, joinPackagePath(pkgRoot, variantRel)];
};

const buildVariantEntrySlice = (
  config: DirectoryWorkspace,
  item: { readonly entry: WorkspaceEntrySelector; readonly path: string },
  closurePaths: readonly string[],
  filesByPath: ReadonlyMap<string, DirectoryFile>,
  variant: ElaboratedVariantSource,
): VariantEntrySlice => {
  const pkg = config.packages.find((p) => p.name === item.entry.packageName)!;
  const [variantRel, variantFull] = variantPaths(pkg.root, item.path, variant.modelId);
  const selector = { packageName: pkg.name, entryName: variant.modelId };
  const vConfig: DirectoryWorkspace = {
    ...config,
    packages: config.packages.map((p) =>
      p.name === pkg.name
        ? {
            ...p,
            manifest: {
              ...p.manifest,
              entries: [
                ...p.manifest.entries.filter((e) => e.name !== item.entry.entryName),
                { name: variant.modelId, path: variantRel },
              ],
            },
          }
        : p,
    ),
  };
  const nextClosure = closurePaths.map((p) => (p === item.path ? variantFull : p));
  const files = nextClosure.map((p) =>
    p === variantFull ? { path: variantFull, source: variant.source } : filesByPath.get(p)!,
  );
  return {
    entry: selector,
    variantPath: variantFull,
    files,
    subConfigJson: buildSubConfigJson(vConfig, selector, variantFull, new Set(nextClosure)),
    ...(variant.damageState ? { damageState: variant.damageState } : {}),
  };
};

/** Expands a model into independent compiler slices, preserving the declared closure for callers. */
export const sliceModelEntryVariants = (
  config: DirectoryWorkspace,
  item: { readonly entry: WorkspaceEntrySelector; readonly path: string },
  closurePaths: readonly string[],
  filesByPath: ReadonlyMap<string, DirectoryFile>,
): readonly VariantEntrySlice[] => {
  const src = filesByPath.get(item.path)?.source;
  if (!src || !/\bvariant\b/.test(src)) return [];
  return elaborateModelVariants(src, item.path).map((variant) =>
    buildVariantEntrySlice(config, item, closurePaths, filesByPath, variant),
  );
};

/** Validates a model entry's sliced workspace through the same sealed graph used by compilation. */
const validateModelEntryGraph = (
  config: DirectoryWorkspace,
  entry: WorkspaceEntrySelector,
  ownerPath: string,
  files: readonly DirectoryFile[],
): void => {
  const closurePaths = files.map((file) => file.path);
  const variants = sliceModelEntryVariants(
    config,
    { entry, path: ownerPath },
    closurePaths,
    new Map(files.map((file) => [file.path, file])),
  );
  const slices = variants.length
    ? variants
    : [
        {
          subConfigJson: buildSubConfigJson(config, entry, ownerPath, new Set(closurePaths)),
          files,
        },
      ];
  for (const slice of slices) {
    prepareDirectoryModelGraph(
      readDirectoryWorkspace(slice.subConfigJson),
      slice.files,
      new Set(slice.files.map((f) => f.path)),
    ).validate();
  }
};

export const requireWorkspaceEntries = (
  config: DirectoryWorkspace,
  file?: string,
): readonly { readonly entry: WorkspaceEntrySelector; readonly path: string }[] => {
  const entries = workspaceEntryDeclarations(config);
  if (entries.length === 0) {
    const message = 'Workspace must declare an entry';
    throw new BuildFailure('source.entry', message, 1, [
      { severity: 'error', code: 'source.entry', ...(file ? { file } : {}), message },
    ]);
  }
  return entries;
};

export const assertAllSourcesReachable = (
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

/** Validates a workspace snapshot and returns each declared entry's transitive source closure. */
export const resolveWorkspaceEntryClosures = (snapshot: Snapshot) => {
  const filesByPath = validateDeclaredSnapshotFiles(snapshot.config, snapshot.files);
  const entries = requireWorkspaceEntries(snapshot.config, snapshot.input);
  const metaByPath = loadSourceMetadata(snapshot.files);
  assertWorkspaceLayout(
    snapshot.config,
    metaByPath,
    entries.map((item) => item.path),
  );
  const reachable = new Set<string>();
  const closures = entries.map((item) => {
    const closure = requireEntryClosure(item.path, snapshot.config, metaByPath).paths;
    for (const p of closure) reachable.add(p);
    return {
      packageName: item.entry.packageName,
      entryName: item.entry.entryName,
      entryPath: item.path,
      closure,
    };
  });
  assertAllSourcesReachable(snapshot.files, reachable);
  for (const item of closures) {
    if (metaByPath.get(item.entryPath)?.kind === 'model') {
      validateModelEntryGraph(
        snapshot.config,
        { packageName: item.packageName, entryName: item.entryName },
        item.entryPath,
        item.closure.map((p) => filesByPath.get(p)!),
      );
    }
  }
  return closures;
};

export const requireEntryClosure = (
  entryPath: string,
  config: DirectoryWorkspace,
  metaByPath: ReadonlyMap<string, NativeSourceMetadata>,
) => {
  const closure = collectEntryClosure(
    entryPath,
    libraryPackages(config, metaByPath.keys()),
    metaByPath,
  );
  if (!closure.ok) {
    const { code, file, message } = closure.failure;
    throw failureFromDiagnostics([{ code, file, message }]);
  }
  return closure;
};

/**
 * Narrows a workspace snapshot to declared entries and their transitive closures.
 * A build toolchain shares its metadata index with the bundle planner; one-shot observation
 * callers omit it to avoid writing a disk cache.
 */
export const narrowSnapshotToEntries = (
  snapshot: Snapshot,
  entryPaths: readonly string[],
  toolchain?: string,
): Snapshot => {
  if (entryPaths.length === 0) throw new BuildFailure('source.entry', 'No entry selected');
  const cache =
    toolchain === undefined
      ? undefined
      : createDiskCache(snapshot.root, toolchain, resolveBuildOptions(snapshot));
  const metaByPath = loadSourceMetadata(snapshot.files, cache);
  const keepEntryPaths = new Set<string>();
  const usedPaths = new Set<string>();
  const declared = new Set(workspaceEntryDeclarations(snapshot.config).map((item) => item.path));
  for (const rel of entryPaths) {
    if (!declared.has(rel))
      throw failureFromDiagnostics([
        { code: 'source.entry', file: rel, message: `Undeclared entry: ${rel}` },
      ]);
    const closure = requireEntryClosure(rel, snapshot.config, metaByPath);
    keepEntryPaths.add(rel);
    for (const p of closure.paths) usedPaths.add(p);
  }
  const { configJson } = sliceWorkspace({
    config: snapshot.config,
    keepEntryPaths,
    keepModulePaths: usedPaths,
    dropEmptyPackages: true,
    includeUndeclaredDeps: true,
  });
  const files = snapshot.files.filter((f) => usedPaths.has(f.path));
  return {
    ...snapshot,
    configuration: configJson,
    config: readDirectoryWorkspace(configJson),
    files,
    hash: digest(json({ configuration: configJson, files })),
  };
};
