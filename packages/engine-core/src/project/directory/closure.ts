import { compareText } from '@ashfox/internal-contracts';
import {
  isVirtualLibrarySpecifier,
  resolveImportPath,
  virtualLibraryLogicalPath,
} from '../stdlib/resolve';
import type { DirectoryWorkspace } from './contract';
import type { DeclaredAssetKind } from './previewDecl';
import { WORLD_FLORA_SOURCES } from './worldFlora';
import type { NativeSourceMetadata } from './source';
import { worldPropAssetOfModel } from '../world/propIds';

export const joinPackagePath = (root: string, rel: string): string =>
  [root, rel].filter(Boolean).join('/');

/** Resolves a package subpath import (e.g., `"shared/fur"`) against workspace packages. */
export const resolvePackageImport = (
  packages: DirectoryWorkspace['packages'],
  specifier: string,
): string | null => {
  for (const pkg of packages) {
    if (specifier !== pkg.name && !specifier.startsWith(`${pkg.name}/`)) continue;
    const subpath = specifier === pkg.name ? '.' : `./${specifier.slice(pkg.name.length + 1)}`;
    const mod = pkg.manifest.modules.find((m) => m.subpath === subpath);
    return mod ? joinPackagePath(pkg.root, mod.path) : null;
  }
  return null;
};

/**
 * Resolves a virtual `"std/..."`, relative (`./` / `../`), or (when `allowPackage`) workspace
 * package import specifier from `ownerPath`.
 */
export const resolveWorkspaceImport = (
  packages: DirectoryWorkspace['packages'],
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

const enqueueClosureImports = (
  cur: string,
  imports: readonly string[],
  allowPkg: boolean,
  packages: DirectoryWorkspace['packages'],
  metaByPath: ReadonlyMap<string, NativeSourceMetadata>,
  seen: ReadonlySet<string>,
  queue: ClosureSource[],
): ClosureFailure | null => {
  for (const spec of imports) {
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
    if (!seen.has(target))
      queue.push({
        path: target,
        meta,
        allowPkg: allowPkg || meta.kind === 'model',
      });
  }
  return null;
};

/** A model source can provide a catalog prop directly or through an elaborated variant. */
const isWorldPropModel = (meta: NativeSourceMetadata): boolean =>
  meta.kind === 'model' && (meta.variantIds ?? [meta.id]).some(worldPropAssetOfModel);

const enqueueWorldPropModels = (
  packages: DirectoryWorkspace['packages'],
  metaByPath: ReadonlyMap<string, NativeSourceMetadata>,
  seen: ReadonlySet<string>,
  queue: ClosureSource[],
): void => {
  for (const pkg of packages) {
    for (const item of [...pkg.manifest.entries, ...pkg.manifest.modules]) {
      const fullPath = joinPackagePath(pkg.root, item.path);
      if (seen.has(fullPath)) continue;
      const meta = metaByPath.get(fullPath);
      if (meta && isWorldPropModel(meta)) queue.push({ path: fullPath, meta, allowPkg: true });
    }
  }
};

/**
 * Computes the sorted reachable file closure for an entry, preserving the source-owned
 * diagnostic when the entry or any transitive import is missing or invalid.
 * Package imports resolve inside model closures, including imported resident archetypes.
 */
export const collectEntryClosure = (
  entryPath: string,
  packages: DirectoryWorkspace['packages'],
  metaByPath: ReadonlyMap<string, NativeSourceMetadata>,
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
  const seen = new Set<string>();
  const queue: ClosureSource[] = [
    { path: entryPath, meta: entry, allowPkg: entry.kind === 'model' },
  ];
  if (entry.kind === 'world') {
    enqueueWorldPropModels(packages, metaByPath, seen, queue);
    for (const { path } of WORLD_FLORA_SOURCES) {
      const meta = metaByPath.get(path);
      if (meta) queue.push({ path, meta, allowPkg: false });
    }
  }
  while (queue.length > 0) {
    const { path: cur, meta, allowPkg } = queue.pop()!;
    if (seen.has(cur)) continue;
    seen.add(cur);
    const failure = enqueueClosureImports(
      cur,
      meta.imports,
      allowPkg,
      packages,
      metaByPath,
      seen,
      queue,
    );
    if (failure) return { ok: false, failure };
  }
  return { ok: true, kind: entry.kind, paths: [...seen].sort(compareText) };
};
