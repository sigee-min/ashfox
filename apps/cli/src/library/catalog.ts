import * as fs from 'node:fs';
import * as path from 'node:path';
import {
  BuildFailure,
  readSnapshot,
  requireEntryClosure,
  validateDeclaredSnapshotFiles,
  validateModelEntryGraph,
  type Snapshot,
} from '@ashfox/asset-build';
import { compareText } from '@ashfox/internal-contracts';
import {
  describeVirtualModule,
  inspectNativeSource,
  isStdLibraryLogicalPath,
  joinPackagePath,
  listVirtualLibraries,
  validateWorkspaceLayout,
  virtualLibrarySpecifierFromPath,
  type NativeSourceMetadata,
} from '@ashfox/engine-core';
import { toModuleDetail, type LibraryModuleDetail } from './format';

const WORKSPACE_CONFIG_FILES = new Set(['.ashfoxworkspace', '.ashfoxworkspace.mjs']);

interface LibraryCatalogUsedBy {
  readonly workspace: string;
  readonly packageName: string;
  readonly entryName: string;
  readonly sourcePath: string;
}

interface LibraryCatalogEntry extends LibraryModuleDetail {
  readonly usedBy: readonly LibraryCatalogUsedBy[];
}

interface ValidatedEntryClosure {
  readonly packageName: string;
  readonly entryName: string;
  readonly entryLogical: string;
  readonly closure: readonly string[];
}

const readWorkspaceSnapshot = (wsPath: string): Snapshot => {
  const absWsPath = path.resolve(wsPath);
  if (!fs.existsSync(absWsPath)) {
    throw new BuildFailure('library.workspace-not-found', `Workspace file not found: ${wsPath}`, 2);
  }
  if (!WORKSPACE_CONFIG_FILES.has(path.basename(absWsPath))) {
    throw new BuildFailure(
      'workspace.filename',
      'Expected .ashfoxworkspace or .ashfoxworkspace.mjs',
      2,
    );
  }
  return readSnapshot(absWsPath);
};

const assertAllSourcesReachable = (
  snapshot: Snapshot,
  closures: readonly ValidatedEntryClosure[],
): void => {
  const reachable = new Set<string>();
  for (const item of closures) {
    for (const logicalPath of item.closure) reachable.add(logicalPath);
  }
  const unreachable = snapshot.files.find((file) => !reachable.has(file.path));
  if (!unreachable) return;
  const message = `Workspace source "${unreachable.path}" is not reachable from any declared entry`;
  throw new BuildFailure('source.unused', message, 1, [
    { severity: 'error', code: 'source.unused', file: unreachable.path, message },
  ]);
};

const resolveValidatedEntryClosures = (snapshot: Snapshot): readonly ValidatedEntryClosure[] => {
  const filesByPath = validateDeclaredSnapshotFiles(snapshot.config, snapshot.files);
  const entries = snapshot.config.packages.flatMap((pkg) =>
    pkg.manifest.entries.map((entry) => ({
      packageName: pkg.name,
      entryName: entry.name,
      entryLogical: joinPackagePath(pkg.root, entry.path),
    })),
  );
  if (entries.length === 0) {
    const message = 'Workspace must declare an entry';
    throw new BuildFailure('source.entry', message, 1, [
      {
        severity: 'error',
        code: 'source.entry',
        file: snapshot.input,
        message,
      },
    ]);
  }
  const metaByPath = new Map<string, NativeSourceMetadata>();
  for (const file of snapshot.files) {
    metaByPath.set(file.path, inspectNativeSource(file.source, file.path));
  }
  const layoutViolation = validateWorkspaceLayout(
    snapshot.config,
    metaByPath,
    entries.map((item) => item.entryLogical),
  );
  if (layoutViolation) {
    throw new BuildFailure(layoutViolation.code, layoutViolation.message, 1, [
      {
        severity: 'error',
        code: layoutViolation.code,
        file: layoutViolation.path,
        message: layoutViolation.message,
      },
    ]);
  }
  const resolved = entries.map((item) => ({
    ...item,
    closure: requireEntryClosure(item.entryLogical, snapshot.config.packages, metaByPath).paths,
  }));
  assertAllSourcesReachable(snapshot, resolved);
  for (const item of resolved) {
    if (metaByPath.get(item.entryLogical)?.kind !== 'model') continue;
    validateModelEntryGraph(
      snapshot.config,
      { packageName: item.packageName, entryName: item.entryName },
      item.entryLogical,
      item.closure.map((logicalPath) => filesByPath.get(logicalPath)!),
    );
  }
  return resolved;
};

const toWorkspaceRelative = (cwdReal: string, targetPath: string): string =>
  path.relative(cwdReal, targetPath).replace(/\\/g, '/');

const recordEntryUsage = (
  cwdReal: string,
  wsDir: string,
  wsRel: string,
  item: ValidatedEntryClosure,
  usedByMap: Map<string, Map<string, LibraryCatalogUsedBy>>,
): void => {
  const sourcePath = toWorkspaceRelative(cwdReal, path.resolve(wsDir, item.entryLogical));
  const ref: LibraryCatalogUsedBy = {
    workspace: wsRel,
    packageName: item.packageName,
    entryName: item.entryName,
    sourcePath,
  };
  const key = `${ref.workspace}\u0000${ref.sourcePath}\u0000${ref.packageName}\u0000${ref.entryName}`;
  for (const logicalPath of item.closure) {
    if (!isStdLibraryLogicalPath(logicalPath)) continue;
    const stdSpec = virtualLibrarySpecifierFromPath(logicalPath);
    if (!stdSpec) continue;
    const refs = usedByMap.get(stdSpec) ?? new Map<string, LibraryCatalogUsedBy>();
    refs.set(key, ref);
    usedByMap.set(stdSpec, refs);
  }
};

const addWorkspaceUsage = (
  wsPath: string,
  cwdReal: string,
  seenWorkspaces: Set<string>,
  usedByMap: Map<string, Map<string, LibraryCatalogUsedBy>>,
): void => {
  const snapshot = readWorkspaceSnapshot(wsPath);
  if (seenWorkspaces.has(snapshot.input)) return;
  seenWorkspaces.add(snapshot.input);
  const wsRel = toWorkspaceRelative(cwdReal, snapshot.input);
  for (const item of resolveValidatedEntryClosures(snapshot)) {
    recordEntryUsage(cwdReal, snapshot.root, wsRel, item, usedByMap);
  }
};

const compareUsedBy = (a: LibraryCatalogUsedBy, b: LibraryCatalogUsedBy): number =>
  compareText(a.sourcePath, b.sourcePath) ||
  compareText(a.workspace, b.workspace) ||
  compareText(a.packageName, b.packageName) ||
  compareText(a.entryName, b.entryName);

/** Builds the complete standard-library catalog and optional workspace `usedBy` graph in one pass. */
export const buildLibraryCatalog = (
  entries: ReadonlyMap<string, string>,
  workspaces: readonly string[],
): readonly LibraryCatalogEntry[] => {
  const cwdReal = fs.realpathSync(process.cwd());
  const seenWorkspaces = new Set<string>();
  const usedByMap = new Map<string, Map<string, LibraryCatalogUsedBy>>();
  for (const wsPath of workspaces) addWorkspaceUsage(wsPath, cwdReal, seenWorkspaces, usedByMap);
  return listVirtualLibraries(entries).map(({ specifier }) => {
    const desc = describeVirtualModule(specifier, entries.get(specifier)!);
    // Keep usedBy immediately before source in the released catalog property order.
    const { source, ...detail } = toModuleDetail(desc);
    const usedBy = [...(usedByMap.get(detail.specifier)?.values() ?? [])].sort(compareUsedBy);
    return { ...detail, usedBy, source };
  });
};
