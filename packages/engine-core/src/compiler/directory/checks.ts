import { compareText, utf8ContractByteLength } from '@ashfox/internal-contracts';
import type { DirectoryFile, DirectoryWorkspace } from '../../project/directory/contract';
import { isDirectorySource } from '../../project/directory/read';
import { isSourcePath } from '../../project/workspace/path';
import { isStdLibraryLogicalPath, mergeVirtualLibraryFiles } from '../../project/stdlib/resolve';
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

const accountSourceBudget = (files: readonly DirectoryFile[]) => {
  if (files.length > MAX_WORKSPACE_FILES) budgetExceeded();
  let remainingFiles = MAX_WORKSPACE_FILES;
  let remainingBytes = MAX_WORKSPACE_SOURCE_BYTES;
  const consume = (file: DirectoryFile): void => {
    if (remainingFiles === 0) budgetExceeded();
    const bytes = utf8ContractByteLength(file.source, remainingBytes);
    if (bytes > remainingBytes) budgetExceeded();
    remainingFiles -= 1;
    remainingBytes -= bytes;
  };
  for (const file of files) consume(file);
  return consume;
};

export const assertSourceBudget = (files: readonly DirectoryFile[]): void => {
  accountSourceBudget(files);
};

/** Index of the closed source set, including referenced virtual modules when provided. */
export const declaredFiles = (
  config: DirectoryWorkspace,
  files: readonly DirectoryFile[],
  virtualLibraries?: ReadonlyMap<string, string>,
): ReadonlyMap<string, DirectoryFile> => {
  // Budget supplied sources before import discovery can read them, then charge each added module.
  const consume = accountSourceBudget(files);
  const effectiveFiles = mergeVirtualLibraryFiles(files, virtualLibraries, (path, source) => {
    const file = { path, source };
    consume(file);
    return file;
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
