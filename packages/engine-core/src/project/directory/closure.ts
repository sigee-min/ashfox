import { compareText } from '@ashfox/internal-contracts';
import { resolveImportPath } from '../stdlib/resolve';
import { defaultPaths } from '../stdlib/defaults';
import { packageTarget } from '../workspace/graph/libraries';
import type { WorkspaceEntrySelector } from '../workspace';
import type { DirectoryWorkspace } from './contract';
import type { DeclaredAssetKind } from './previewDecl';

export const joinPackagePath = (root: string, rel: string): string =>
  [root, rel].filter(Boolean).join('/');

/** What a source declares that an entry closure follows. */
export interface ClosureMetadata {
  readonly kind: 'model' | 'sprite' | 'sound' | 'structure' | 'vfx' | 'world' | 'module';
  readonly id: string;
  readonly imports: readonly string[];
  readonly needsStructureDesigns?: boolean;
  readonly surfaceImports?: readonly string[];
}

type Packages = DirectoryWorkspace['packages'];
type Metadata = ReadonlyMap<string, ClosureMetadata>;

interface EntryDeclaration {
  readonly entry: WorkspaceEntrySelector;
  readonly path: string;
}

interface DeclarationIndex {
  readonly entries: readonly EntryDeclaration[];
  readonly modules: ReadonlyMap<string, string>;
}

// Package declarations are immutable, so different source snapshots share their index.
const indexes = new WeakMap<Packages, DeclarationIndex>();

const declarations = (packages: Packages): DeclarationIndex => {
  const cached = indexes.get(packages);
  if (cached) return cached;
  const entries: EntryDeclaration[] = [];
  const modules = new Map<string, string>();
  for (const { name: packageName, root, manifest } of packages) {
    for (const item of manifest.entries) {
      const path = joinPackagePath(root, item.path);
      entries.push({ entry: { packageName, entryName: item.name }, path });
    }
    for (const { subpath, path } of manifest.modules) {
      const fullPath = joinPackagePath(root, path);
      const specifier = subpath === '.' ? packageName : packageName + subpath.slice(1);
      modules.set(specifier, fullPath);
    }
  }
  const index: DeclarationIndex = { entries, modules };
  indexes.set(packages, index);
  return index;
};

export const workspaceEntryDeclarations = (
  config: DirectoryWorkspace,
): readonly EntryDeclaration[] => declarations(config.packages).entries;

export const resolveWorkspaceImport = (
  packages: Packages,
  ownerPath: string,
  specifier: string,
): string | null => {
  if (specifier.startsWith('./') || specifier.startsWith('../')) {
    return resolveImportPath(ownerPath, specifier);
  }
  if (ownerPath === '.ashfoxworkspace')
    return declarations(packages).modules.get(specifier) ?? null;
  return packageTarget(packages, ownerPath, specifier);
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
  readonly meta: ClosureMetadata;
}

interface PendingSource {
  source: ClosureSource;
  above: PendingSource | undefined;
  below: PendingSource | undefined;
}

// A repeated edge promotes the pending source to the top, exactly as a second
// push would. The latest edge determines diagnostic order.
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
  owner: ClosureMetadata,
  kind: ClosureMetadata['kind'],
  designs = false,
): readonly string[] => {
  if (kind === 'structure' && !designs && owner.surfaceImports) return owner.surfaceImports;
  return owner.imports;
};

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
  queue.push({ path: entryPath, meta: entry });
  for (let next = queue.pop(); next; next = queue.pop()) {
    const { path: cur, meta: owner } = next;
    for (const path of defaultPaths(packages, owner.kind, cur)) {
      const meta = metaByPath.get(path);
      if (meta) queue.push({ path, meta });
    }
    for (const spec of entrySourceImports(owner, entry.kind, entry.needsStructureDesigns)) {
      const target = resolveWorkspaceImport(packages, cur, spec);
      const meta = target ? metaByPath.get(target) : undefined;
      if (!target || !meta) {
        return {
          ok: false,
          failure: {
            code: 'source.import',
            file: cur,
            specifier: spec,
            message:
              `Unresolved import "${spec}" from "${cur}"` +
              (spec.startsWith('.')
                ? ''
                : '. Declare the provider in libraries, include the entry and build its workspace.'),
          },
        };
      }
      queue.push({ path: target, meta });
    }
  }
  return { ok: true, kind: entry.kind, paths: [...queue.seen].sort(compareText) };
};
