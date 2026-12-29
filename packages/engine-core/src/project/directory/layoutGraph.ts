import { DEFAULT_WORKSPACE_LIMITS } from '../workspace/limits';
import { SourceFailureError } from '../source/failure';
import type { DirectoryWorkspace } from './contract';
import { libraryPackages } from '../workspace/graph/libraries';
import { resolveWorkspaceImport } from './closure';
import {
  type LayoutSource,
  type CanonicalLayoutViolation,
  validateLayoutFiles,
  entryBucketViolation,
  sharedModuleViolation,
} from './canonicalLayout';

const recordEntryModuleImport = (
  entryPath: string,
  target: string | null,
  seen: Set<string>,
  queue: string[],
  metaByPath: ReadonlyMap<string, LayoutSource>,
  importersByModule: Map<string, Set<string>>,
): void => {
  if (!target || seen.has(target)) return;
  seen.add(target);
  const targetMeta = metaByPath.get(target);
  if (!targetMeta) return;
  if (targetMeta.kind === 'module') {
    const owners = importersByModule.get(target) ?? new Set<string>();
    owners.add(entryPath);
    importersByModule.set(target, owners);
  }
  queue.push(target);
};

const collectEntryModuleImporters = (
  entryPath: string,
  metaByPath: ReadonlyMap<string, LayoutSource>,
  importersByModule: Map<string, Set<string>>,
  packages: DirectoryWorkspace['packages'],
): void => {
  const queue = [entryPath];
  const seen = new Set<string>();
  while (queue.length > 0) {
    const cur = queue.pop()!;
    const meta = metaByPath.get(cur);
    if (!meta || meta.kind === 'world') continue;
    for (const spec of meta.imports) {
      recordEntryModuleImport(
        entryPath,
        resolveWorkspaceImport(packages, cur, spec),
        seen,
        queue,
        metaByPath,
        importersByModule,
      );
    }
  }
};

/** Validates canonical boilerplate layout rules across all inspected files and entry paths. */
export const validateWorkspaceLayout = (
  config: DirectoryWorkspace,
  metaByPath: ReadonlyMap<string, LayoutSource>,
  entryPaths: readonly string[],
): CanonicalLayoutViolation | null => {
  if (config.name === 'standalone') return null;
  return (
    validateLayoutFiles(metaByPath, (meta) => meta) ??
    validateLayoutGraph(metaByPath, entryPaths, libraryPackages(config, metaByPath.keys()))
  );
};

export const validateLayoutGraph = (
  metaByPath: ReadonlyMap<string, LayoutSource>,
  entryPaths: readonly string[],
  packages: DirectoryWorkspace['packages'],
): CanonicalLayoutViolation | null => {
  let edges = 0;
  for (const [file, meta] of metaByPath) {
    edges += meta.imports.length;
    if (edges > DEFAULT_WORKSPACE_LIMITS.maxImportEdges)
      throw new SourceFailureError([
        {
          code: 'workspace.budget.import_edges',
          file,
          message: `${file}: ${edges} import edges, maximum ${DEFAULT_WORKSPACE_LIMITS.maxImportEdges}`,
        },
      ]);
  }
  const importersByModule = new Map<string, Set<string>>();
  for (const entryPath of new Set(entryPaths)) {
    const meta = metaByPath.get(entryPath);
    if (!meta || meta.kind === 'module') continue;
    const bucketViolation = entryBucketViolation(entryPath, meta.kind);
    if (bucketViolation) return bucketViolation;
    collectEntryModuleImporters(entryPath, metaByPath, importersByModule, packages);
  }
  for (const [modPath, owners] of importersByModule) {
    const sharedViolation = sharedModuleViolation(modPath, owners.size);
    if (sharedViolation) return sharedViolation;
  }
  return null;
};
