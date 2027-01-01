import {
  collectEntryClosure,
  libraryPackages,
  hasSettingsOverride,
  mergeSettingsOverrides,
  validateSettingsLayer,
  workspaceEntryDeclarations,
  declaredFiles,
  planModelVariants,
  emitModelVariants,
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
import { failureFromDiagnostics } from '../bundle/failure';
import { digest, json } from '../shared/digest';
import { cacheJson } from './cacheSchema';
import type { Guard } from './cacheShape';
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
 * Immutable per-file results, indexed by content key. The index is rebuilt from the current
 * snapshot's keys only, so it stays bounded by the workspace instead of growing per edit.
 */
export const indexFiles = <T>(
  files: readonly DirectoryFile[],
  cache: DiskCacheContext | undefined,
  name: string,
  valid: Guard<Record<string, T>>,
  compute: (file: DirectoryFile) => T | undefined,
): ReadonlyMap<string, T> => {
  const indexKey = `${name}-${cache?.fingerprint}`;
  const cached = (cache && readCacheJson(cache, indexKey, valid)) ?? {};
  const nextIndex: Record<string, T> = {};
  const values = new Map<string, T>();
  let dirty = false;
  for (const file of files) {
    const fileKey = cache?.enabled ? digest(`${file.path}\u0000${file.source}`) : file.path;
    const hit = Object.hasOwn(cached, fileKey) ? cached[fileKey] : undefined;
    const value = hit ?? compute(file);
    if (value === undefined) continue;
    dirty ||= hit === undefined;
    nextIndex[fileKey] = value;
    values.set(file.path, value);
  }
  dirty ||= Object.keys(cached).length !== values.size;
  if (dirty && cache) writeCacheJson(cache, indexKey, nextIndex);
  return values;
};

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
  const errors: SourceFailure[] = [];
  const metadata = indexFiles(files, cache, 'meta', cacheJson.sourceMetadata, (file) =>
    inspectFile(file, errors, inspect),
  );
  if (errors.length) throw failureFromDiagnostics(errors);
  return metadata;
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
): ReturnType<typeof declaredFiles> =>
  declaredFiles(config, files, undefined, loadLibraryCatalog(config));

const buildSubConfigJson = (
  config: DirectoryWorkspace,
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

interface EntrySlice {
  readonly entry: WorkspaceEntrySelector;
  readonly variantPath?: string;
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

const buildVariantSlice = (
  config: DirectoryWorkspace,
  item: { readonly entry: WorkspaceEntrySelector; readonly path: string },
  closurePaths: readonly string[],
  filesByPath: ReadonlyMap<string, DirectoryFile>,
  variant: ElaboratedVariantSource,
): EntrySlice => {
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
              entries: [{ name: variant.modelId, path: variantRel }],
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
    subConfigJson: buildSubConfigJson(vConfig, variantFull, new Set(nextClosure)),
    ...(variant.damageState ? { damageState: variant.damageState } : {}),
  };
};

export const workspaceVariants = (
  entries: ReturnType<typeof workspaceEntryDeclarations>,
  files: ReadonlyMap<string, DirectoryFile>,
  metadata: ReadonlyMap<string, NativeSourceMetadata>,
) => {
  const plans = new Map<string, NonNullable<ReturnType<typeof planModelVariants>>>();
  for (const { path } of entries) {
    const source = files.get(path)?.source;
    if (metadata.get(path)?.kind !== 'model' || !source || !/\bvariant\b/.test(source)) continue;
    const plan = planModelVariants(source, path);
    if (plan) plans.set(path, plan);
  }
  return plans.size
    ? emitModelVariants(
        plans,
        [...files.values()].filter((f) => !plans.has(f.path)),
        entries.length - plans.size,
      )
    : new Map<string, readonly ElaboratedVariantSource[]>();
};

export const sliceWorkspaceEntry = (
  config: DirectoryWorkspace,
  item: { readonly entry: WorkspaceEntrySelector; readonly path: string },
  variants: readonly ElaboratedVariantSource[] = [],
  closurePaths: readonly string[],
  filesByPath: ReadonlyMap<string, DirectoryFile>,
): readonly EntrySlice[] => {
  if (variants.length)
    return variants.map((variant) =>
      buildVariantSlice(config, item, closurePaths, filesByPath, variant),
    );
  return [
    {
      entry: item.entry,
      files: closurePaths.map((path) => filesByPath.get(path)!),
      subConfigJson: buildSubConfigJson(config, item.path, new Set(closurePaths)),
    },
  ];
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
  const variants = workspaceVariants(entries, filesByPath, metaByPath);
  const closures = entries.map((item) => {
    const closure = requireEntryClosure(item.path, filesByPath.packages!, metaByPath).paths;
    for (const p of closure) reachable.add(p);
    return {
      packageName: item.entry.packageName,
      entryName: item.entry.entryName,
      entryPath: item.path,
      closure,
    };
  });
  assertAllSourcesReachable(snapshot.files, reachable);
  for (const { entryPath, packageName, entryName, closure } of closures) {
    if (metaByPath.get(entryPath)?.kind !== 'model') continue;
    const item = { entry: { packageName, entryName }, path: entryPath };
    for (const slice of sliceWorkspaceEntry(
      snapshot.config,
      item,
      variants.get(item.path),
      closure,
      filesByPath,
    )) {
      prepareDirectoryModelGraph(
        readDirectoryWorkspace(slice.subConfigJson),
        slice.files,
        new Set(slice.files.map((f) => f.path)),
      ).validate();
    }
  }
  return closures;
};

export const requireEntryClosure = (
  entryPath: string,
  packages: DirectoryWorkspace['packages'],
  metaByPath: ReadonlyMap<string, NativeSourceMetadata>,
) => {
  const closure = collectEntryClosure(entryPath, packages, metaByPath);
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
  const packages = libraryPackages(snapshot.config, metaByPath.keys());
  for (const rel of entryPaths) {
    if (!declared.has(rel))
      throw failureFromDiagnostics([
        { code: 'source.entry', file: rel, message: `Undeclared entry: ${rel}` },
      ]);
    const closure = requireEntryClosure(rel, packages, metaByPath);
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
