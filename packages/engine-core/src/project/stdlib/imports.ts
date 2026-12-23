import { defaultImports, INDEX_PATH } from './defaults';
import {
  DEFAULT_NAMESPACES,
  sourceEdges,
  isVirtualLibrarySpecifier,
  isStdLibraryLogicalPath,
  resolveSourceImport,
  STD_INDEX,
  virtualLibraryLogicalPath,
} from './resolve';

type Source = { readonly path: string; readonly source: string };

const enqueueVirtualDeps = <T extends Source>(
  current: T,
  imports: readonly string[],
  available: ReadonlyMap<string, string>,
  present: Set<string>,
  makeFile: (path: string, source: string) => T,
  added: T[],
  queue: T[],
): void => {
  for (const spec of imports) {
    const target = resolveSourceImport(current.path, spec, available);
    if (!target || !isStdLibraryLogicalPath(target) || present.has(target)) continue;
    const source = available.get(target);
    if (source === undefined) continue;
    present.add(target);
    const created = makeFile(target, source);
    added.push(created);
    queue.push(created);
  }
};

const availableSources = (
  files: readonly Source[],
  virtualLibraries: ReadonlyMap<string, string>,
) => {
  const available = new Map<string, string>();
  for (const [spec, source] of virtualLibraries) {
    if (isVirtualLibrarySpecifier(spec)) available.set(virtualLibraryLogicalPath(spec), source);
  }
  for (const file of files) available.set(file.path, file.source);
  return available;
};

const indexImports = (source: string, full: boolean, kinds: ReadonlySet<string>) => {
  if (full) return sourceEdges(source).imports;
  return [...DEFAULT_NAMESPACES.keys()]
    .filter((kind) => kinds.has(kind))
    .flatMap((kind) => defaultImports(source, kind));
};

/** Injects transitively referenced virtual `std/*` files, letting local `library/std/` override. */
export const mergeVirtualLibraryFiles = <T extends Source>(
  files: readonly T[],
  virtualLibraries: ReadonlyMap<string, string> | undefined,
  makeFile: (path: string, source: string) => T,
): readonly T[] => {
  if (!virtualLibraries || virtualLibraries.size === 0) return files;
  const available = availableSources(files, virtualLibraries);
  const present = new Set(files.map((f) => f.path));
  const queue = [...files];
  const added: T[] = [];
  const own = new Map(files.map((file) => [file, sourceEdges(file.source)]));
  // A world places what its packs export, so there the files that exports name are needed too.
  // Elsewhere a pack loads only what it imports, not everything that it offers.
  const world = [...own.values()].some(({ kind }) => kind === 'world');
  const enqueue = (file: T, imports: readonly string[], offered: readonly string[] = []) => {
    const wanted = world ? [...imports, ...offered] : imports;
    enqueueVirtualDeps(file, wanted, available, present, makeFile, added, queue);
  };
  // Expand the index after all explicit imports so a mixed snapshot includes every domain.
  let index: T | undefined;
  let full = false;
  const kinds = new Set<string>();
  let designs = false;
  while (queue.length) {
    const file = queue.pop()!;
    if (file.path === INDEX_PATH) {
      index = file;
      continue;
    }
    const { kind, imports, offered, needsStructureSurfaces, needsStructureDesigns } =
      own.get(file) ?? sourceEdges(file.source);
    designs ||= needsStructureDesigns;
    // A structure header without declarations is an import probe, not a structure to build.
    if (kind !== 'structure' || needsStructureSurfaces) kinds.add(kind);
    full ||= kind === 'world' || (kind === 'module' && imports.includes(STD_INDEX));
    enqueue(file, imports, offered);
  }
  if (index) enqueue(index, indexImports(index.source, full, kinds));
  while (queue.length) {
    const file = queue.pop()!;
    const { imports, surfaceImports, offered } = sourceEdges(file.source);
    enqueue(file, full || designs ? imports : (surfaceImports ?? imports), offered);
  }
  return added.length > 0 ? [...files, ...added] : files;
};
