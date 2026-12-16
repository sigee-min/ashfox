import { tagMatcher } from '../program/syntax/tagQuery';
import { compareText } from '@ashfox/internal-contracts';
import {
  isVirtualLibrarySpecifier,
  resolveImportPath,
  virtualLibraryLogicalPath,
} from '../stdlib/resolve';
import type { WorkspaceEntrySelector } from '../workspace';
import type { DirectoryWorkspace } from './contract';
import type { DeclaredAssetKind } from './previewDecl';
import { standardFloraRoots } from './worldFlora';
import type { NativeSourceMetadata } from './source';

export const joinPackagePath = (root: string, rel: string): string =>
  [root, rel].filter(Boolean).join('/');

type Packages = DirectoryWorkspace['packages'];
type Metadata = ReadonlyMap<string, NativeSourceMetadata>;

interface EntryDeclaration {
  readonly entry: WorkspaceEntrySelector;
  readonly path: string;
}

interface DeclarationIndex {
  readonly entries: readonly EntryDeclaration[];
  readonly modules: ReadonlyMap<string, string>;
  readonly paths: readonly string[];
  readonly worldRoots: WeakMap<Metadata, readonly ClosureSource[]>;
}

// Package declarations are immutable. Different source snapshots can share them but
// must select their own prop variants and available flora.
const indexes = new WeakMap<Packages, DeclarationIndex>();

const declarations = (packages: Packages): DeclarationIndex => {
  const cached = indexes.get(packages);
  if (cached) return cached;
  const entries: EntryDeclaration[] = [];
  const modules = new Map<string, string>();
  const paths: string[] = [];
  for (const { name: packageName, root, manifest } of packages) {
    for (const item of manifest.entries) {
      const path = joinPackagePath(root, item.path);
      entries.push({ entry: { packageName, entryName: item.name }, path });
      paths.push(path);
    }
    for (const { subpath, path } of manifest.modules) {
      const fullPath = joinPackagePath(root, path);
      const specifier = subpath === '.' ? packageName : packageName + subpath.slice(1);
      modules.set(specifier, fullPath);
      paths.push(fullPath);
    }
  }
  const index: DeclarationIndex = { entries, modules, paths, worldRoots: new WeakMap() };
  indexes.set(packages, index);
  return index;
};

export const workspaceEntryDeclarations = (
  config: DirectoryWorkspace,
): readonly EntryDeclaration[] => declarations(config.packages).entries;

export const resolvePackageImport = (packages: Packages, specifier: string): string | null =>
  declarations(packages).modules.get(specifier) ?? null;

/**
 * Resolves a virtual `"std/..."`, relative (`./` / `../`), or (when `allowPackage`) workspace
 * package import specifier from `ownerPath`.
 */
export const resolveWorkspaceImport = (
  packages: Packages,
  ownerPath: string,
  specifier: string,
  allowPackage: boolean,
): string | null => {
  if (isVirtualLibrarySpecifier(specifier)) return virtualLibraryLogicalPath(specifier);
  if (specifier.startsWith('./') || specifier.startsWith('../')) {
    return resolveImportPath(ownerPath, specifier);
  }
  return allowPackage ? resolvePackageImport(packages, specifier) : null;
};

type ClosureFailure =
  | {
      readonly code: 'source.missing' | 'source.entry';
      readonly file: string;
      readonly message: string;
    }
  | {
      readonly code: 'source.import';
      readonly file: string;
      readonly specifier: string;
      readonly message: string;
    };

type EntryClosure =
  | {
      readonly ok: true;
      readonly kind: DeclaredAssetKind;
      readonly paths: readonly string[];
    }
  | { readonly ok: false; readonly failure: ClosureFailure };

interface ClosureSource {
  readonly path: string;
  readonly meta: NativeSourceMetadata;
  readonly allowPkg: boolean;
}

interface PendingSource {
  source: ClosureSource;
  above: PendingSource | undefined;
  below: PendingSource | undefined;
}

// A repeated edge promotes the pending source to the top, exactly as a second
// push would. The latest edge determines package access and diagnostic order.
class ClosureStack {
  private top: PendingSource | undefined;
  private readonly pending = new Map<string, PendingSource>();
  readonly seen = new Set<string>();

  push(source: ClosureSource): void {
    if (this.seen.has(source.path)) return;
    let node = this.pending.get(source.path);
    if (node) {
      node.source = source;
      if (!node.above) return;
      node.above.below = node.below;
      if (node.below) node.below.above = node.above;
    } else {
      node = { source, above: undefined, below: undefined };
      this.pending.set(source.path, node);
    }
    node.above = undefined;
    node.below = this.top;
    if (this.top) this.top.above = node;
    this.top = node;
  }

  pop(): ClosureSource | undefined {
    if (!this.top) return undefined;
    const { source, below } = this.top;
    this.top = below;
    if (below) below.above = undefined;
    this.pending.delete(source.path);
    this.seen.add(source.path);
    return source;
  }
}

export const entrySourceImports = (
  owner: NativeSourceMetadata,
  kind: NativeSourceMetadata['kind'],
  designs = false,
): readonly string[] => {
  if (kind === 'structure' && !designs && owner.surfaceImports) return owner.surfaceImports;
  if (kind === 'structure') return owner.structureImports ?? owner.imports;
  if (kind === 'model') return owner.cameraImports ?? owner.imports;
  return owner.imports;
};

const enqueueClosureImports = (
  { path: cur, meta: owner, allowPkg }: ClosureSource,
  packages: Packages,
  metaByPath: Metadata,
  queue: ClosureStack,
  entry: NativeSourceMetadata,
): ClosureFailure | null => {
  for (const spec of entrySourceImports(owner, entry.kind, entry.needsStructureDesigns)) {
    const target = resolveWorkspaceImport(packages, cur, spec, allowPkg);
    const meta = target ? metaByPath.get(target) : undefined;
    if (!target || !meta) {
      return {
        code: 'source.import',
        file: cur,
        specifier: spec,
        message: `Unresolved import "${spec}" from "${cur}"`,
      };
    }
    queue.push({
      path: target,
      meta,
      allowPkg: allowPkg || meta.kind === 'model',
    });
  }
  return null;
};

const worldRoots = (packages: Packages, metaByPath: Metadata): readonly ClosureSource[] => {
  const index = declarations(packages);
  const cached = index.worldRoots.get(metaByPath);
  if (cached) return cached;
  const roots: ClosureSource[] = [];
  const fixtures = new Set([...metaByPath.values()].flatMap((m) => m.fixtureIds ?? []));
  for (const path of index.paths) {
    const meta = metaByPath.get(path);
    if (
      meta?.kind === 'model' &&
      (fixtures.has(meta.id) || meta.variantIds?.some((id) => fixtures.has(id)))
    )
      roots.push({ path, meta, allowPkg: true });
  }
  for (const path of standardFloraRoots()) {
    const meta = metaByPath.get(path);
    if (meta) roots.push({ path, meta, allowPkg: false });
  }
  index.worldRoots.set(metaByPath, roots);
  return roots;
};

const growthDependencies = (
  queries: NonNullable<NativeSourceMetadata['growthQueries']>,
  entryPath: string,
  metaByPath: Metadata,
  queue: ClosureStack,
) => {
  const selectors = queries.map(({ kind, query }) => ({ kind, matches: tagMatcher(query) }));
  return (records: NonNullable<NativeSourceMetadata['growthRecords']>) => {
    for (const row of records) {
      if (!selectors.some((q) => q.kind === row.kind && q.matches(row.tags))) continue;
      const path = resolveImportPath(entryPath, growthPath(row.kind, row.id));
      const meta = path && metaByPath.get(path);
      if (path && meta) queue.push({ path, meta, allowPkg: false });
    }
  };
};
import { growthPath } from '../world/contract';
/**
 * Computes the sorted reachable file closure for an entry, preserving the source-owned
 * diagnostic when the entry or any transitive import is missing or invalid.
 * Package imports resolve inside model closures, including imported resident archetypes.
 */
export const collectEntryClosure = (
  entryPath: string,
  packages: Packages,
  metaByPath: Metadata,
): EntryClosure => {
  const entry = metaByPath.get(entryPath);
  if (!entry) {
    return {
      ok: false,
      failure: {
        code: 'source.missing',
        file: entryPath,
        message: `Missing source: ${entryPath}`,
      },
    };
  }
  if (entry.kind === 'module') {
    return {
      ok: false,
      failure: {
        code: 'source.entry',
        file: entryPath,
        message: `Entry "${entryPath}" must declare a compiled asset`,
      },
    };
  }
  const queue = new ClosureStack();
  queue.push({ path: entryPath, meta: entry, allowPkg: entry.kind === 'model' });
  if (entry.kind === 'world') {
    for (const root of worldRoots(packages, metaByPath)) queue.push(root);
  }
  const enqueueGrowth =
    entry.growthQueries && growthDependencies(entry.growthQueries, entryPath, metaByPath, queue);
  for (let next = queue.pop(); next; next = queue.pop()) {
    const failure = enqueueClosureImports(next, packages, metaByPath, queue, entry);
    if (failure) return { ok: false, failure };
    if (next.meta.growthRecords) enqueueGrowth?.(next.meta.growthRecords);
  }
  return { ok: true, kind: entry.kind, paths: [...queue.seen].sort(compareText) };
};
