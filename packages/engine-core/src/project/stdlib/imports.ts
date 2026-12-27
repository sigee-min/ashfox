import type { DirectoryFile, DirectoryWorkspace } from '../directory/contract';
import { joinPackagePath, resolveWorkspaceImport } from '../directory/closure';
import { bindLibraries, workspaceTarget } from '../workspace/graph/libraries';
import { sliceWorkspace } from '../directory/slice';
import { defaultPaths } from './defaults';
import { sourceEdges, virtualLibraryLogicalPath } from './resolve';
import { compareText } from '@ashfox/internal-contracts';

const indexLibraryInputs = (
  config: DirectoryWorkspace,
  files: readonly DirectoryFile[],
  catalog?: ReadonlyMap<string, string>,
) => {
  const available = new Map<string, string>();
  for (const [spec, source] of catalog ?? [])
    available.set(virtualLibraryLogicalPath(spec), source);
  const { packages, selected } = bindLibraries(
    config,
    catalog ? available.keys() : files.map((f) => f.path),
  );
  const modules = new Set<string>();
  for (const provider of selected)
    for (const mod of provider.manifest.modules)
      modules.add(joinPackagePath(provider.root, mod.path));
  const queue = files.filter((file) => !modules.has(file.path));
  const present = new Set(queue.map((f) => f.path));
  for (const file of files) if (modules.has(file.path)) available.set(file.path, file.source);
  return { packages, available, queue, present };
};

function* packModules(config: DirectoryWorkspace) {
  for (const pack of config.packs ?? []) {
    if (pack.format !== 'game_assets') continue;
    if (pack.impacts) yield pack.impacts;
    for (const font of Object.values(pack.ui?.fonts ?? {})) yield font.source;
  }
}

/** Traverse the same bound exports for authored files and for catalog dependencies. */
export const mergeVirtualLibraryFiles = (
  config: DirectoryWorkspace,
  files: readonly DirectoryFile[],
  catalog?: ReadonlyMap<string, string>,
) => {
  if (!config.libraries?.length) return { config, files };
  const { packages, available, queue, present } = indexLibraryInputs(config, files, catalog);
  const own = new Map(queue.map((file) => [file, sourceEdges(file.source)]));
  const world = [...own.values()].some((edge) => edge.kind === 'world');
  const designs = world || [...own.values()].some((edge) => edge.needsStructureDesigns);
  const enqueue = (path: string | null) => {
    if (!path || present.has(path)) return;
    const source = available.get(path);
    if (source === undefined) return;
    present.add(path);
    const file = { path, source };
    queue.push(file);
  };
  for (const spec of packModules(config))
    enqueue(workspaceTarget({ packages, libraries: config.libraries }, spec));
  for (const file of queue) {
    const edge = own.get(file) ?? sourceEdges(file.source);
    const imports = designs ? edge.imports : (edge.surfaceImports ?? edge.imports);
    for (const spec of [...imports, ...edge.offered])
      enqueue(resolveWorkspaceImport(packages, file.path, spec));
    if (edge.kind === 'structure' && !edge.needsStructureSurfaces) continue;
    for (const path of defaultPaths(packages, edge.kind, file.path)) enqueue(path);
  }
  const unused = new Set(files.filter((f) => !present.has(f.path)).map((f) => f.path));
  const inputs = queue.sort((a, b) => compareText(a.path, b.path));
  if (!unused.size) return { config, files: inputs };
  const retained = new Set(
    config.packages
      .flatMap((pkg) =>
        [...pkg.manifest.entries, ...pkg.manifest.modules].map((m) =>
          joinPackagePath(pkg.root, m.path),
        ),
      )
      .filter((path) => !unused.has(path)),
  );
  const slice = sliceWorkspace({
    config,
    keepEntryPaths: retained,
    keepModulePaths: retained,
    exports: config.exports,
  });
  const { defaults: _, ...rest } = config;
  return { config: { ...rest, ...slice.directoryWorkspace }, files: inputs };
};
