import { resolveWorkspaceImport } from '../../project/directory/closure';
import type { DirectoryFile, DirectoryWorkspace } from '../../project/directory/contract';
import { inspectLayoutSource, type NativeSourceMetadata } from '../../project/directory/source';
import { validateLayoutGraph } from '../../project/directory/layoutGraph';
import { validateLayoutFiles } from '../../project/directory/canonicalLayout';
import type { DirectoryWorkspaceCache } from './cache';

export const inspectCachedSource = (
  source: string,
  filePath: string,
  cache?: DirectoryWorkspaceCache,
): NativeSourceMetadata => {
  const cached = cache?.inspected.get(filePath);
  if (cached) return cached;
  const meta = inspectLayoutSource(source, filePath, cache);
  cache?.inspected.set(filePath, meta);
  return meta;
};

/** Enforces canonical boilerplate directory layout at compile time for multi-asset workspaces. */
export const validateCanonicalLayout = (
  config: DirectoryWorkspace,
  filesByPath: ReadonlyMap<string, DirectoryFile>,
  entryPaths: readonly string[],
  cache?: DirectoryWorkspaceCache,
): void => {
  if (config.name === 'standalone') return;
  const inspected = new Map<string, NativeSourceMetadata>();
  const fileViolation = validateLayoutFiles(filesByPath, (file, path) => {
    const meta = inspectCachedSource(file.source, path, cache);
    inspected.set(path, meta);
    return meta;
  });
  const violation = fileViolation ?? validateLayoutGraph(inspected, entryPaths, config.packages);
  if (violation) throw new Error(`${violation.path}: ${violation.code}: ${violation.message}`);
};

/** Files the world's imports reach; package imports resolve inside imported model closures. */
export const collectImportDependencyPaths = (
  filesByPath: ReadonlyMap<string, DirectoryFile>,
  roots: readonly string[],
  packages: DirectoryWorkspace['packages'],
  cache?: DirectoryWorkspaceCache,
): Set<string> => {
  const seen = new Set<string>();
  const queue = [...roots];
  while (queue.length > 0) {
    const cur = queue.pop()!;
    const file = seen.has(cur) ? undefined : filesByPath.get(cur);
    if (!file) continue;
    seen.add(cur);
    for (const spec of inspectCachedSource(file.source, cur, cache).imports) {
      const target = resolveWorkspaceImport(packages, cur, spec, true);
      if (target && !seen.has(target)) queue.push(target);
    }
  }
  return seen;
};
