import { compareText } from '@ashfox/internal-contracts';
import {
  isVirtualLibrarySpecifier,
  resolveImportPath,
  virtualLibraryLogicalPath,
} from '../stdlib/resolve';
import type { DirectoryWorkspace } from './contract';
import type { DeclaredAssetKind } from './previewDecl';
import type { NativeSourceMetadata } from './source';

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

const enqueueClosureImports = (
  cur: string,
  imports: readonly string[],
  allowPkg: boolean,
  packages: DirectoryWorkspace['packages'],
  metaByPath: ReadonlyMap<string, NativeSourceMetadata>,
  seen: ReadonlySet<string>,
  queue: string[],
): boolean => {
  for (const spec of imports) {
    const target = resolveWorkspaceImport(packages, cur, spec, allowPkg);
    if (!target || !metaByPath.has(target)) return false;
    if (!seen.has(target)) queue.push(target);
  }
  return true;
};

/**
 * Computes the sorted reachable file closure for an entry in `metaByPath`, or `null` if any
 * transitive import is missing or unresolvable.
 */
export const collectEntryClosure = (
  entryPath: string,
  kind: DeclaredAssetKind,
  packages: DirectoryWorkspace['packages'],
  metaByPath: ReadonlyMap<string, NativeSourceMetadata>,
): readonly string[] | null => {
  const seen = new Set<string>();
  const queue = [entryPath];
  const allowPkg = kind === 'model';
  while (queue.length > 0) {
    const cur = queue.pop()!;
    if (seen.has(cur)) continue;
    seen.add(cur);
    const meta = metaByPath.get(cur);
    if (!meta) return null;
    if (kind === 'world' && cur !== entryPath) continue;
    if (!enqueueClosureImports(cur, meta.imports, allowPkg, packages, metaByPath, seen, queue))
      return null;
  }
  return [...seen].sort(compareText);
};
