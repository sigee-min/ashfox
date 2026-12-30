export { workspaceTarget } from '../project/workspace/graph/libraries';
export { exportStructureNbt } from '../export/minecraft/nbt';
import { evaluateStructureQuality } from '../audit/structure/evaluate';
import {
  exportNonWorldDirectoryWorkspace,
  type NonWorldDirectoryCompilation,
} from '../export/directoryCore';
import type { DirectoryFile, DirectoryWorkspace } from '../project/directory/contract';
import type { AshfoxSettingsOverride } from '../settings';

import { createDirectoryWorkspaceCache } from '../compiler/directory/workspace';
import { prepareVfxEntry } from '../compiler/directory/compile';
import { prepareDirectorySound } from '../compiler/directory/sound';
import { prepareAssetModules } from '../compiler/directory/models';
import type { DirectoryEntry, FilesByPath } from '../compiler/directory/units';
import { readWorldPackImports, type WorldPackModules } from '../project/world/intent';
import { inspectNativeSource } from '../project/directory/source';

export { compileImpactModule } from '../compiler/directory/impact';
export { readImpactMatrix } from '../../../library/sdk/spec/impact';
export { compileFailure } from '../compiler/directory/workspace';
export type { PreparedVfxEntry } from '../compiler/directory/compile';
export { exportPreparedVfx } from '../export/directoryCore';
export { exportNonWorldDirectoryWorkspace };
export type { PreparedAssetModules } from '../compiler/directory/units';

/** One sealed input owns the parser and binding tables. Only entry projections cross workers. */
export const createBuildModuleGraph = (
  files: FilesByPath,
  packages: DirectoryWorkspace['packages'],
) => {
  const cache = createDirectoryWorkspaceCache();
  const packModules: WorldPackModules = new Map();
  return Object.freeze({
    inspect: (source: string, path: string) =>
      inspectNativeSource(source, path, cache, packModules),
    packs: (closure: readonly DirectoryFile[]) => {
      const selected: WorldPackModules = new Map();
      for (const { path, source } of closure) {
        // Metadata can come from disk, without visiting the source during inspection.
        if (!packModules.has(path) && cache.readTopKind(path, source, cache.topKinds) === 'module')
          readWorldPackImports(source, path, packModules);
        const pack = packModules.get(path);
        if (pack) selected.set(path, pack);
      }
      return selected;
    },
    sound: (path: string) => prepareDirectorySound(files, path, cache),
    vfx: (entry: DirectoryEntry) => prepareVfxEntry(entry, files, packages, cache).prepared,
    assets: (closure: readonly DirectoryFile[]) => prepareAssetModules(closure, cache),
  });
};

export type BuildModuleGraph = ReturnType<typeof createBuildModuleGraph>;

export * from './model';
export * from './workspaceCore';
export * from './exportCore';
export * from './domainsCore';
export type { NonWorldExportProduct, NonWorldDirectoryCompilation } from '../export/directoryCore';

export const compileNonWorldDirectory = (
  configuration: string,
  files: readonly DirectoryFile[],
  virtualLibraries?: ReadonlyMap<string, string>,
  settings?: AshfoxSettingsOverride,
): NonWorldDirectoryCompilation =>
  exportNonWorldDirectoryWorkspace(
    configuration,
    files,
    evaluateStructureQuality,
    true,
    virtualLibraries,
    settings,
  );
