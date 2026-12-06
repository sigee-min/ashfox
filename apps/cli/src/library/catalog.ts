import * as fs from 'node:fs';
import * as path from 'node:path';
import { BuildFailure } from '@ashfox/asset-build';
import {
  describeVirtualModule,
  inspectNativeSource,
  isStdLibraryLogicalPath,
  joinPackagePath,
  listVirtualLibraries,
  readDirectoryWorkspace,
  resolveWorkspaceImport,
  virtualLibrarySpecifierFromPath,
  type DirectoryWorkspace,
  type NativeSourceMetadata,
  type VirtualModuleDescription,
} from '@ashfox/engine-core';
import { toModuleSummary, type LibraryModuleSummary } from './format';

const compareText = (a: string, b: string): number => (a < b ? -1 : a > b ? 1 : 0);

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

const readBundledStdMeta = (
  logicalPath: string,
  stdBySpec: ReadonlyMap<string, VirtualModuleDescription>,
): NativeSourceMetadata | null => {
  if (!isStdLibraryLogicalPath(logicalPath)) return null;
  const spec = virtualLibrarySpecifierFromPath(logicalPath);
  const desc = spec ? stdBySpec.get(spec) : undefined;
  return desc ? { kind: 'module', id: desc.unitId, imports: desc.imports, outputs: [] } : null;
};

const createWorkspaceMetaLoader = (
  wsDir: string,
  stdBySpec: ReadonlyMap<string, VirtualModuleDescription>,
) => {
  const cache = new Map<string, NativeSourceMetadata | null>();
  return (logicalPath: string): NativeSourceMetadata | null => {
    if (cache.has(logicalPath)) return cache.get(logicalPath)!;
    const absPath = path.resolve(wsDir, logicalPath);
    const meta = fs.existsSync(absPath)
      ? inspectNativeSource(fs.readFileSync(absPath, 'utf8'), logicalPath)
      : readBundledStdMeta(logicalPath, stdBySpec);
    cache.set(logicalPath, meta);
    return meta;
  };
};

const visitImportTarget = (
  target: string | null,
  seen: Set<string>,
  queue: string[],
  stdSpecs: Set<string>,
): void => {
  if (!target) return;
  if (isStdLibraryLogicalPath(target)) {
    const stdSpec = virtualLibrarySpecifierFromPath(target);
    if (stdSpec) stdSpecs.add(stdSpec);
  }
  if (seen.has(target)) return;
  seen.add(target);
  queue.push(target);
};

const traceEntryStdSpecifiers = (
  entryLogical: string,
  packages: DirectoryWorkspace['packages'],
  loadMeta: (logicalPath: string) => NativeSourceMetadata | null,
): readonly string[] => {
  const entryMeta = loadMeta(entryLogical);
  if (!entryMeta) return [];
  const allowPkg = entryMeta.kind === 'model';
  const seen = new Set<string>([entryLogical]);
  const queue = [entryLogical];
  const stdSpecs = new Set<string>();
  while (queue.length > 0) {
    const cur = queue.pop()!;
    const meta = loadMeta(cur);
    if (!meta) continue;
    for (const spec of meta.imports) {
      visitImportTarget(
        resolveWorkspaceImport(packages, cur, spec, allowPkg),
        seen,
        queue,
        stdSpecs,
      );
    }
  }
  return [...stdSpecs];
};

const addWorkspaceUsage = (
  wsPath: string,
  stdBySpec: ReadonlyMap<string, VirtualModuleDescription>,
  usedByMap: Map<string, Map<string, LibraryCatalogUsedBy>>,
): void => {
  const absWsPath = path.resolve(wsPath);
  if (!fs.existsSync(absWsPath)) {
    throw new BuildFailure('library.workspace-not-found', `Workspace file not found: ${wsPath}`, 2);
  }
  const config = readDirectoryWorkspace(fs.readFileSync(absWsPath, 'utf8'));
  const wsDir = path.dirname(absWsPath);
  const wsRel = path.relative(process.cwd(), absWsPath).replace(/\\/g, '/');
  const loadMeta = createWorkspaceMetaLoader(wsDir, stdBySpec);
  for (const pkg of config.packages) {
    for (const entry of pkg.manifest.entries) {
      const entryLogical = joinPackagePath(pkg.root, entry.path);
      const sourcePath = path
        .relative(process.cwd(), path.resolve(wsDir, entryLogical))
        .replace(/\\/g, '/');
      const ref: LibraryCatalogUsedBy = {
        workspace: wsRel,
        packageName: pkg.name,
        entryName: entry.name,
        sourcePath,
      };
      const key = `${ref.sourcePath}\u0000${ref.packageName}\u0000${ref.entryName}`;
      for (const stdSpec of traceEntryStdSpecifiers(entryLogical, config.packages, loadMeta)) {
        const refs = usedByMap.get(stdSpec) ?? new Map<string, LibraryCatalogUsedBy>();
        refs.set(key, ref);
        usedByMap.set(stdSpec, refs);
      }
    }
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
  for (const wsPath of workspaces) addWorkspaceUsage(wsPath, stdBySpec, usedByMap);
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
