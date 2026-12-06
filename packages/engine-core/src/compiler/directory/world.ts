import type { DirectoryFile } from '../../project/directory/contract';
import { inspectNativeSource } from '../../project/directory/source';
import {
  isVirtualLibrarySpecifier,
  resolveImportPath,
  virtualLibraryLogicalPath,
} from '../../project/stdlib/resolve';
import { parseStructureSource } from '../../project/structure';
import { parseWorldSource, type WorldSourceUnit } from '../../project/world';
import { failWorldImport } from '../../project/world/parseSpec';
import type { AshfoxSettingsOverride } from '../../settings';
import { compileWorld, type WorldProduct, type WorldStructureCatalog } from '../world';
import { resolveStructureImportPath } from './structureCustom';

interface DirectoryWorldPrepared {
  readonly unit: WorldSourceUnit;
  readonly world: WorldProduct;
  readonly paths: ReadonlySet<string>;
}

/**
 * Resolves a world's structure imports to their compiled ids and declared sizes, the one
 * authority for settlement footprints. `readSource` returns a workspace file or `undefined`.
 */
export const resolveWorldStructures = (
  unit: WorldSourceUnit,
  entryPath: string,
  readSource: (path: string) => string | undefined,
): { readonly structures: WorldStructureCatalog; readonly paths: readonly string[] } => {
  const structures = new Map<string, { id: string; size: readonly [number, number, number] }>();
  const paths: string[] = [];
  for (const imp of unit.structureImports) {
    let path: string;
    try {
      path = resolveStructureImportPath(entryPath, imp.path);
    } catch {
      return failWorldImport(entryPath, imp.span, 'relative .ashfox structure path', imp.path);
    }
    const source = readSource(path);
    if (source === undefined) {
      return failWorldImport(entryPath, imp.span, 'workspace structure source', imp.path);
    }
    const structure = parseStructureSource(source, path);
    if (structure.kind !== 'structure' || structure.size === null) {
      return failWorldImport(entryPath, imp.span, 'structure with a declared size', imp.path);
    }
    structures.set(imp.alias, { id: structure.id, size: structure.size });
    paths.push(path);
  }
  return { structures, paths };
};

const resolveDependencyImportPath = (cur: string, spec: string): string | null => {
  if (isVirtualLibrarySpecifier(spec)) return virtualLibraryLogicalPath(spec);
  if (spec.startsWith('./') || spec.startsWith('../')) return resolveImportPath(cur, spec);
  return null;
};

const collectStructureDependencyPaths = (
  filesByPath: ReadonlyMap<string, DirectoryFile>,
  roots: readonly string[],
): Set<string> => {
  const seen = new Set<string>();
  const queue = [...roots];
  while (queue.length > 0) {
    const cur = queue.pop()!;
    const file = seen.has(cur) ? undefined : filesByPath.get(cur);
    if (!file) continue;
    seen.add(cur);
    for (const spec of inspectNativeSource(file.source, cur).imports) {
      const target = resolveDependencyImportPath(cur, spec);
      if (target && !seen.has(target)) queue.push(target);
    }
  }
  return seen;
};

/** Parses and compiles a directory-workspace `world` entry without building GLB chunk artifacts. */
export const prepareDirectoryWorld = (
  filesByPath: ReadonlyMap<string, DirectoryFile>,
  entryPath: string,
  settings?: AshfoxSettingsOverride,
): DirectoryWorldPrepared => {
  const file = filesByPath.get(entryPath);
  if (!file) throw new Error(`Missing world entry file: ${entryPath}`);
  const unit = parseWorldSource(file.source, entryPath);
  const resolved = resolveWorldStructures(unit, entryPath, (path) => filesByPath.get(path)?.source);
  const paths: ReadonlySet<string> = new Set([
    entryPath,
    ...collectStructureDependencyPaths(filesByPath, resolved.paths),
  ]);
  const world = compileWorld(unit, {
    structures: resolved.structures,
    file: entryPath,
    ...(settings ? { settings } : {}),
  });
  return { unit, world, paths };
};
