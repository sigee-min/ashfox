import * as fs from 'node:fs';
import * as path from 'node:path';
import {
  BuildFailure,
  readSnapshot,
  validateDeclaredSnapshotFiles,
  validateModelEntryGraph,
  type Snapshot,
} from '@ashfox/asset-build';
import { compareText } from '@ashfox/internal-contracts';
import {
  collectEntryClosure,
  describeVirtualModule,
  inspectNativeSource,
  isStdLibraryLogicalPath,
  joinPackagePath,
  listVirtualLibraries,
  validateWorkspaceLayout,
  virtualLibrarySpecifierFromPath,
  type DirectoryWorkspace,
  type NativeSourceMetadata,
  type VirtualModuleDescription,
} from '@ashfox/engine-core';
import { toModuleSummary, type LibraryModuleSummary } from './format';

const WORKSPACE_CONFIG_FILES = new Set(['.ashfoxworkspace', '.ashfoxworkspace.mjs']);

interface LibraryCatalogUsedBy {
  readonly workspace: string;
  readonly packageName: string;
  readonly entryName: string;
  readonly sourcePath: string;
}

interface LibraryCatalogEntry extends LibraryModuleSummary {
  readonly logicalPath: string;
  readonly imports: readonly string[];
  readonly detailedExports: VirtualModuleDescription['exports'];
  readonly detailedParams: VirtualModuleDescription['params'];
  readonly usedBy: readonly LibraryCatalogUsedBy[];
  readonly source: string;
}

interface ValidatedEntryClosure {
  readonly packageName: string;
  readonly entryName: string;
  readonly entryLogical: string;
  readonly closure: readonly string[];
}

const readWorkspaceSnapshot = (
  wsPath: string,
): { readonly absWsPath: string; readonly snapshot: Snapshot } => {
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
  return { absWsPath, snapshot: readSnapshot(absWsPath) };
};

const resolveEntryClosure = (
  entryLogical: string,
  packages: DirectoryWorkspace['packages'],
  metaByPath: ReadonlyMap<string, NativeSourceMetadata>,
): readonly string[] => {
  const meta = metaByPath.get(entryLogical);
  if (!meta || meta.kind === 'module') {
    const message = `Entry "${entryLogical}" must declare a compiled asset`;
    throw new BuildFailure('source.entry', message, 1, [
      { severity: 'error', code: 'source.entry', file: entryLogical, message },
    ]);
  }
  const closure = collectEntryClosure(entryLogical, meta.kind, packages, metaByPath);
  if (!closure) {
    const message = `Unresolved import in entry "${entryLogical}"`;
    throw new BuildFailure('source.import', message, 1, [
      { severity: 'error', code: 'source.import', file: entryLogical, message },
    ]);
  }
  return closure;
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
    closure: resolveEntryClosure(item.entryLogical, snapshot.config.packages, metaByPath),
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

const recordEntryUsage = (
  wsDir: string,
  wsRel: string,
  item: ValidatedEntryClosure,
  usedByMap: Map<string, Map<string, LibraryCatalogUsedBy>>,
): void => {
  const sourcePath = path
    .relative(process.cwd(), path.resolve(wsDir, item.entryLogical))
    .replace(/\\/g, '/');
  const ref: LibraryCatalogUsedBy = {
    workspace: wsRel,
    packageName: item.packageName,
    entryName: item.entryName,
    sourcePath,
  };
  const key = `${ref.sourcePath}\u0000${ref.packageName}\u0000${ref.entryName}`;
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
  usedByMap: Map<string, Map<string, LibraryCatalogUsedBy>>,
): void => {
  const { absWsPath, snapshot } = readWorkspaceSnapshot(wsPath);
  const wsDir = path.dirname(absWsPath);
  const wsRel = path.relative(process.cwd(), absWsPath).replace(/\\/g, '/');
  for (const item of resolveValidatedEntryClosures(snapshot)) {
    recordEntryUsage(wsDir, wsRel, item, usedByMap);
  }
};

const compareUsedBy = (a: LibraryCatalogUsedBy, b: LibraryCatalogUsedBy): number =>
  compareText(a.sourcePath, b.sourcePath) ||
  compareText(a.packageName, b.packageName) ||
  compareText(a.entryName, b.entryName);

/** Builds the complete standard-library catalog and optional workspace `usedBy` graph in one pass. */
export const buildLibraryCatalog = (
  entries: ReadonlyMap<string, string>,
  workspaces: readonly string[],
): readonly LibraryCatalogEntry[] => {
  const descriptors = listVirtualLibraries(entries);
  const stdBySpec = new Map<string, VirtualModuleDescription>();
  for (const descriptor of descriptors) {
    stdBySpec.set(
      descriptor.specifier,
      describeVirtualModule(descriptor.specifier, entries.get(descriptor.specifier) ?? ''),
    );
  }
  const usedByMap = new Map<string, Map<string, LibraryCatalogUsedBy>>();
  for (const wsPath of workspaces) addWorkspaceUsage(wsPath, usedByMap);
  return descriptors.map((descriptor) => {
    const desc = stdBySpec.get(descriptor.specifier)!;
    const usedBy = [...(usedByMap.get(desc.specifier)?.values() ?? [])].sort(compareUsedBy);
    return {
      ...toModuleSummary(desc),
      logicalPath: desc.logicalPath,
      imports: desc.imports,
      detailedExports: desc.exports,
      detailedParams: desc.params,
      usedBy,
      source: desc.source,
    };
  });
};
