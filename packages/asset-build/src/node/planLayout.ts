import {
  collectEntryClosure,
  elaborateModelVariants,
  hasSettingsOverride,
  inspectNativeSource,
  isDirectorySource,
  isStdLibraryLogicalPath,
  joinPackagePath,
  readDirectoryWorkspace,
  resolveSettings,
  sliceWorkspace,
  validateDirectoryModelGraph,
  type DeclaredAssetKind,
  type DirectoryFile,
  type DirectoryWorkspace,
  type ElaboratedVariantSource,
  type ModelDamageStateMeta,
  type NativeSourceMetadata,
  type WorkspaceEntrySelector,
} from '@ashfox/engine-core';
import { encodeUtf8 } from '@ashfox/internal-contracts';
import { BuildFailure, type Snapshot } from '../bundle/contract';
import { failureFromDiagnostics } from '../bundle/failure';
import { digest, json } from '../shared/digest';
import { cacheJson } from './cacheSchema';
import {
  createDiskCache,
  readCacheJson,
  writeCacheJson,
  type DiskCacheContext,
  type NodeBuildOptions,
} from './diskCache';

export { joinPackagePath, type DeclaredAssetKind as AssetEntryKind, type NativeSourceMetadata };

export const entrySelectorKey = (entry: WorkspaceEntrySelector): string =>
  JSON.stringify([entry.packageName, entry.entryName]);

/** Resolves defaults, workspace settings, and external overrides before cache and worker dispatch. */
export const resolveBuildOptions = (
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

/**
 * Per-file source metadata, indexed by content key. The index is rebuilt from the current
 * snapshot's keys only, so it stays bounded by the workspace instead of growing per edit.
 */
export const loadSourceMetadata = (
  files: readonly DirectoryFile[],
  cache?: DiskCacheContext,
): ReadonlyMap<string, NativeSourceMetadata> => {
  const indexKey = cache ? `meta-${cache.fingerprint}` : '';
  const cached = cache?.enabled
    ? (readCacheJson(cache, indexKey, cacheJson.sourceMetadata) ?? {})
    : {};
  const nextIndex: Record<string, NativeSourceMetadata> = {};
  const result = new Map<string, NativeSourceMetadata>();
  let dirty = false;
  for (const file of files) {
    const fileKey = digest(`${file.path}\u0000${file.source}`);
    let meta = Object.hasOwn(cached, fileKey) ? cached[fileKey] : undefined;
    if (!meta) {
      meta = inspectNativeSource(file.source, file.path);
      dirty = true;
    }
    nextIndex[fileKey] = meta;
    result.set(file.path, meta);
  }
  dirty ||= Object.keys(cached).length !== Object.keys(nextIndex).length;
  if (dirty && cache?.enabled) writeCacheJson(cache, indexKey, nextIndex);
  return result;
};

export const validateDeclaredSnapshotFiles = (
  config: DirectoryWorkspace,
  files: readonly DirectoryFile[],
): ReadonlyMap<string, DirectoryFile> => {
  const totalBytes = files.reduce((sum, f) => sum + encodeUtf8(f.source).length, 0);
  if (files.length > 512 || totalBytes > 8 * 1024 * 1024) {
    throw new BuildFailure('source.budget', 'Workspace source budget exceeded', 1, [
      { severity: 'error', code: 'source.budget', message: 'Workspace source budget exceeded' },
    ]);
  }
  const declared = new Set(
    config.packages.flatMap((p) =>
      [...p.manifest.entries, ...p.manifest.modules].map((e) => joinPackagePath(p.root, e.path)),
    ),
  );
  const seen = new Set<string>();
  for (const f of files) {
    const isStd = isStdLibraryLogicalPath(f.path);
    const valid =
      !f.path.startsWith('/') &&
      !seen.has(f.path.toLowerCase()) &&
      (isStd || (isDirectorySource(config, f.path) && declared.has(f.path)));
    if (!valid) {
      const message = `Undeclared, ignored or duplicate source: ${f.path}`;
      throw new BuildFailure('source.invalid', message, 1, [
        { severity: 'error', code: 'source.invalid', file: f.path, message },
      ]);
    }
    seen.add(f.path.toLowerCase());
  }
  const byPath = new Map(files.map((f) => [f.path, f]));
  for (const p of declared) {
    if (!byPath.has(p)) {
      const message = `Missing source: ${p}`;
      throw new BuildFailure('source.missing', message, 1, [
        { severity: 'error', code: 'source.missing', file: p, message },
      ]);
    }
  }
  return byPath;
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
export const validateModelEntryGraph = (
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
    validateDirectoryModelGraph(readDirectoryWorkspace(slice.subConfigJson), slice.files);
  }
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
  for (const rel of entryPaths) {
    const owner = snapshot.config.packages.find((p) =>
      p.manifest.entries.some((e) => joinPackagePath(p.root, e.path) === rel),
    );
    if (!owner)
      throw failureFromDiagnostics([
        { code: 'source.entry', file: rel, message: `Undeclared entry: ${rel}` },
      ]);
    const closure = requireEntryClosure(rel, snapshot.config.packages, metaByPath);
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
