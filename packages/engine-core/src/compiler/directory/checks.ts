import { compareText, utf8ContractByteLength } from '@ashfox/internal-contracts';
import type { DirectoryFile, DirectoryWorkspace } from '../../project/directory/contract';
import { isDirectorySource } from '../../project/directory/read';
import { isSourcePath } from '../../project/workspace/path';
import {
  isStdLibraryLogicalPath,
  mergeVirtualLibraryFiles,
  virtualLibrarySpecifierFromPath,
} from '../../project/stdlib/resolve';
import { SourceFailureError } from '../../project/source/failure';
import type { WorkspaceEntrySelector } from '../../project/workspace';

export type DirectoryEntry = { readonly entry: WorkspaceEntrySelector; readonly path: string };

const joinPath = (root: string, path: string): string => [root, path].filter(Boolean).join('/');

export const entryKey = (entry: {
  readonly packageName: string;
  readonly entryName: string;
}): string => JSON.stringify([entry.packageName, entry.entryName]);

export const sortDirectoryProducts = <
  T extends { readonly entry: { readonly packageName: string; readonly entryName: string } },
>(
  products: T[],
): T[] => products.sort((a, b) => compareText(entryKey(a.entry), entryKey(b.entry)));

export const MAX_WORKSPACE_FILES = 512;
export const MAX_STD_FILES = 1024;
export const MAX_WORKSPACE_SOURCE_BYTES = 8 * 1024 * 1024;

const budgetExceeded = (): never => {
  throw new SourceFailureError([
    {
      code: 'source.budget',
      file: '.ashfoxworkspace',
      message: 'Workspace source budget exceeded',
    },
  ]);
};

export const assertSourceBudget = (
  files: readonly DirectoryFile[],
  bundledLibraries?: ReadonlyMap<string, string>,
): ((bundledSource: string) => void) => {
  if (files.length > MAX_WORKSPACE_FILES + MAX_STD_FILES) budgetExceeded();
  const bundledSourceAt = (path: string): string | undefined => {
    const specifier = virtualLibrarySpecifierFromPath(path);
    return specifier === null ? undefined : bundledLibraries?.get(specifier);
  };
  if (files.length > MAX_WORKSPACE_FILES) {
    // Reject a provably oversized workspace before reading any source bodies.
    let workspaceFiles = 0;
    for (const { path } of files) {
      if (bundledSourceAt(path) !== undefined) continue;
      workspaceFiles += 1;
      if (workspaceFiles > MAX_WORKSPACE_FILES) budgetExceeded();
    }
  }

  const remainingFiles = { workspace: MAX_WORKSPACE_FILES, stdlib: MAX_STD_FILES };
  let remainingBytes = MAX_WORKSPACE_SOURCE_BYTES;
  const consume = (source: string, budget: keyof typeof remainingFiles): void => {
    if (remainingFiles[budget] === 0) budgetExceeded();
    const bytes = utf8ContractByteLength(source, remainingBytes);
    if (bytes > remainingBytes) budgetExceeded();
    remainingFiles[budget] -= 1;
    remainingBytes -= bytes;
  };
  for (const file of files) {
    const source = file.source;
    consume(source, source === bundledSourceAt(file.path) ? 'stdlib' : 'workspace');
  }
  return (bundledSource) => consume(bundledSource, 'stdlib');
};

/** Index of the closed source set, including referenced virtual modules when provided. */
export const declaredFiles = (
  config: DirectoryWorkspace,
  files: readonly DirectoryFile[],
  virtualLibraries?: ReadonlyMap<string, string>,
  bundledLibraries: ReadonlyMap<string, string> | undefined = virtualLibraries,
): ReadonlyMap<string, DirectoryFile> => {
  // A closed snapshot can provide bundled bytes for comparison without enabling import discovery.
  const consumeBundled = assertSourceBudget(files, bundledLibraries);
  const effectiveFiles = mergeVirtualLibraryFiles(files, virtualLibraries, (path, source) => {
    consumeBundled(source);
    return { path, source };
  });
  const declared = new Set(
    config.packages.flatMap((p) =>
      [...p.manifest.entries, ...p.manifest.modules].map((e) => joinPath(p.root, e.path)),
    ),
  );
  const seen = new Set<string>();
  const filesByPath = new Map<string, DirectoryFile>();
  for (const f of effectiveFiles) {
    const folded = f.path.toLowerCase();
    const accepted =
      isSourcePath(f.path) &&
      !seen.has(folded) &&
      (isStdLibraryLogicalPath(f.path) ||
        (declared.has(f.path) && isDirectorySource(config, f.path)));
    if (!accepted)
      throw new SourceFailureError([
        {
          code: 'source.invalid',
          file: f.path,
          message: 'Undeclared, ignored or duplicate source: ' + f.path,
        },
      ]);
    seen.add(folded);
    filesByPath.set(f.path, f);
  }
  for (const p of declared)
    if (!filesByPath.has(p))
      throw new SourceFailureError([
        { code: 'source.missing', file: p, message: 'Missing source: ' + p },
      ]);
  return filesByPath;
};

export const declaredEntries = (config: DirectoryWorkspace): readonly DirectoryEntry[] => {
  const entries = config.packages.flatMap((p) =>
    p.manifest.entries.map((e) => ({
      entry: { packageName: p.name, entryName: e.name },
      path: joinPath(p.root, e.path),
    })),
  );
  if (!entries.length) throw new Error('Workspace must declare an entry');
  return entries;
};
