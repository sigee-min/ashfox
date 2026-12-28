import * as fs from 'node:fs';
import * as path from 'node:path';
import {
  BuildFailure,
  isWorkspaceConfigFile,
  readSnapshot,
  resolveWorkspaceEntryClosures,
} from '@ashfox/asset-build';
import { compareText } from '@ashfox/internal-contracts';
import {
  describeVirtualModule,
  listVirtualLibraries,
  virtualLibrarySpecifierFromPath,
} from '@ashfox/engine-core';
import { toModuleDetail, type LibraryCatalogEntry, type LibraryCatalogUsedBy } from './format';

interface UsedByRecord {
  readonly ref: LibraryCatalogUsedBy;
  readonly canonicalWorkspace: string;
  readonly canonicalSourcePath: string;
}

const toWorkspaceRelative = (cwdReal: string, targetPath: string): string =>
  path.relative(cwdReal, targetPath).split(path.sep).join('/');

const compareUsedBy = (a: UsedByRecord, b: UsedByRecord): number =>
  compareText(a.ref.sourcePath, b.ref.sourcePath) ||
  compareText(a.canonicalSourcePath, b.canonicalSourcePath) ||
  compareText(a.ref.workspace, b.ref.workspace) ||
  compareText(a.canonicalWorkspace, b.canonicalWorkspace) ||
  compareText(a.ref.packageName, b.ref.packageName) ||
  compareText(a.ref.entryName, b.ref.entryName);

const recordWorkspaceUsage = (
  wsPath: string,
  cwdReal: string,
  seenWorkspaces: Set<string>,
  usedByMap: Map<string, Map<string, UsedByRecord>>,
): void => {
  const absWsPath = path.resolve(wsPath);
  if (!fs.existsSync(absWsPath))
    throw new BuildFailure('library.workspace-not-found', `Workspace file not found: ${wsPath}`, 2);
  if (!isWorkspaceConfigFile(path.basename(absWsPath)))
    throw new BuildFailure(
      'workspace.filename',
      'Expected .ashfoxworkspace or .ashfoxworkspace.mjs',
      2,
    );
  const snapshot = readSnapshot(absWsPath);
  if (seenWorkspaces.has(snapshot.input)) return;
  seenWorkspaces.add(snapshot.input);
  const closures = resolveWorkspaceEntryClosures(snapshot);
  const wsRel = toWorkspaceRelative(cwdReal, snapshot.input);
  for (const item of closures) {
    const canonicalSourcePath = path.resolve(snapshot.root, item.entryPath);
    const ref: LibraryCatalogUsedBy = {
      workspace: wsRel,
      packageName: item.packageName,
      entryName: item.entryName,
      sourcePath: toWorkspaceRelative(cwdReal, canonicalSourcePath),
    };
    const key = `${snapshot.input}\u0000${canonicalSourcePath}\u0000${ref.packageName}\u0000${ref.entryName}`;
    const record: UsedByRecord = { ref, canonicalWorkspace: snapshot.input, canonicalSourcePath };
    for (const logicalPath of item.closure) {
      const specifier = virtualLibrarySpecifierFromPath(logicalPath);
      if (
        !specifier ||
        snapshot.config.packages.some((pkg) => specifier.startsWith(pkg.name + '/'))
      )
        continue;
      const refs = usedByMap.get(specifier) ?? new Map<string, UsedByRecord>();
      refs.set(key, record);
      usedByMap.set(specifier, refs);
    }
  }
};

/** Builds the complete library catalog and optional workspace `usedBy` graph in one pass. */
export const buildLibraryCatalog = (
  entries: ReadonlyMap<string, string>,
  workspaces: readonly string[],
): readonly LibraryCatalogEntry[] => {
  const cwdReal = fs.realpathSync(process.cwd());
  const seenWorkspaces = new Set<string>();
  const usedByMap = new Map<string, Map<string, UsedByRecord>>();
  for (const wsPath of workspaces) recordWorkspaceUsage(wsPath, cwdReal, seenWorkspaces, usedByMap);
  return listVirtualLibraries(entries).map(({ specifier }) => {
    const { source, ...detail } = toModuleDetail(
      describeVirtualModule(specifier, entries.get(specifier)!),
    );
    const usedBy = [...(usedByMap.get(detail.specifier)?.values() ?? [])]
      .sort(compareUsedBy)
      .map((record) => record.ref);
    return { ...detail, usedBy, source };
  });
};
