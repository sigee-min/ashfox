import * as fs from 'node:fs';
import * as path from 'node:path';
import { BuildFailure, readSnapshot, type Snapshot } from '@ashfox/asset-build';
import { compareText } from '@ashfox/internal-contracts';
import {
  collectEntryClosure,
  describeVirtualModule,
  inspectNativeSource,
  isDirectorySource,
  isStdLibraryLogicalPath,
  joinPackagePath,
  listVirtualLibraries,
  validateWorkspaceLayout,
  virtualLibrarySpecifierFromPath,
  type DirectoryFile,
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

const validateSnapshotDeclaredFiles = (
  config: DirectoryWorkspace,
  files: readonly DirectoryFile[],
): void => {
  const declared = new Set(
    config.packages.flatMap((pkg) =>
      [...pkg.manifest.entries, ...pkg.manifest.modules].map((item) =>
        joinPackagePath(pkg.root, item.path),
      ),
    ),
  );
  const seen = new Set<string>();
  for (const file of files) {
    const key = file.path.toLowerCase();
    const valid =
      !file.path.startsWith('/') &&
      !seen.has(key) &&
      (isStdLibraryLogicalPath(file.path) ||
        (isDirectorySource(config, file.path) && declared.has(file.path)));
    if (!valid) {
      const message = `Undeclared, ignored or duplicate source: ${file.path}`;
      throw new BuildFailure('source.invalid', message, 1, [
        { severity: 'error', code: 'source.invalid', file: file.path, message },
      ]);
    }
    seen.add(key);
  }
  const byPath = new Map(files.map((file) => [file.path, file]));
  for (const declaredPath of declared) {
    if (!byPath.has(declaredPath)) {
      const message = `Missing source: ${declaredPath}`;
      throw new BuildFailure('source.missing', message, 1, [
        {
          severity: 'error',
          code: 'source.missing',
          file: declaredPath,
          message,
        },
      ]);
    }
  }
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

const resolveValidatedEntryClosures = (snapshot: Snapshot): readonly ValidatedEntryClosure[] => {
  validateSnapshotDeclaredFiles(snapshot.config, snapshot.files);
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
  const reachable = new Set<string>();
  const resolved = entries.map((item) => {
    const closure = resolveEntryClosure(item.entryLogical, snapshot.config.packages, metaByPath);
    for (const logicalPath of closure) reachable.add(logicalPath);
    return { ...item, closure };
  });
  const unreachable = snapshot.files.find((file) => !reachable.has(file.path));
  if (unreachable) {
    const message = `Workspace source "${unreachable.path}" is not reachable from any declared entry`;
    throw new BuildFailure('source.unused', message, 1, [
      {
        severity: 'error',
        code: 'source.unused',
        file: unreachable.path,
        message,
      },
    ]);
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
