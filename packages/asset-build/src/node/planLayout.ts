import {
  collectEntryClosure,
  inspectNativeSource,
  isDirectorySource,
  isStdLibraryLogicalPath,
  joinPackagePath,
  readDirectoryWorkspace,
  sliceWorkspace,
  validateDirectoryModelGraph,
  type DeclaredAssetKind,
  type DirectoryFile,
  type DirectoryWorkspace,
  type NativeSourceMetadata,
  type WorkspaceEntrySelector,
} from '@ashfox/engine-core';
import { encodeUtf8 } from '@ashfox/internal-contracts';
import { BuildFailure, type Snapshot } from '../bundle/contract';
import { digest, json } from '../shared/digest';
import { readCacheJson, writeCacheJson, type DiskCacheContext } from './diskCache';

export { joinPackagePath, type DeclaredAssetKind as AssetEntryKind, type NativeSourceMetadata };

export const entrySelectorKey = (entry: WorkspaceEntrySelector): string =>
  JSON.stringify([entry.packageName, entry.entryName]);

/**
 * Per-file source metadata, indexed by content key. The index is rebuilt from the current
 * snapshot's keys only, so it stays bounded by the workspace instead of growing per edit.
 */
export const loadSourceMetadata = (
  files: readonly DirectoryFile[],
  cache: DiskCacheContext,
): ReadonlyMap<string, NativeSourceMetadata> => {
  const indexKey = `meta-${cache.fingerprint}`;
  const cached = cache.enabled
    ? (readCacheJson<Record<string, NativeSourceMetadata>>(cache, indexKey) ?? {})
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
  if (dirty && cache.enabled) writeCacheJson(cache, indexKey, nextIndex);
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

/** Validates a model entry's sliced workspace through the same sealed graph used by compilation. */
export const validateModelEntryGraph = (
  config: DirectoryWorkspace,
  entry: WorkspaceEntrySelector,
  ownerPath: string,
  files: readonly DirectoryFile[],
): void => {
  const subConfigJson = buildSubConfigJson(
    config,
    entry,
    ownerPath,
    new Set(files.map((file) => file.path)),
  );
  validateDirectoryModelGraph(readDirectoryWorkspace(subConfigJson), files);
};

/** Narrows a workspace snapshot to one or more declared entry paths and their transitive closures. */
export const narrowSnapshotToEntries = (
  snapshot: Snapshot,
  entryPaths: readonly string[],
): Snapshot | null => {
  if (entryPaths.length === 0) return null;
  const metaByPath = new Map<string, NativeSourceMetadata>();
  for (const file of snapshot.files) {
    metaByPath.set(file.path, inspectNativeSource(file.source, file.path));
  }
  const keepEntryPaths = new Set<string>();
  const usedPaths = new Set<string>();
  for (const rel of entryPaths) {
    const owner = snapshot.config.packages.find((p) =>
      p.manifest.entries.some((e) => joinPackagePath(p.root, e.path) === rel),
    );
    const meta = metaByPath.get(rel);
    if (!owner || !meta || meta.kind === 'module') return null;
    const closure = collectEntryClosure(rel, meta.kind, snapshot.config.packages, metaByPath);
    if (!closure) return null;
    keepEntryPaths.add(rel);
    for (const p of closure) usedPaths.add(p);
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
