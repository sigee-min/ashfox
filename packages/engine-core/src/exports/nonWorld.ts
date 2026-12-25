export { exportStructureNbt } from '../export/minecraft/nbt';
import { evaluateStructureQuality } from '../audit/structure/evaluate';
import {
  exportNonWorldDirectoryWorkspace,
  type NonWorldDirectoryCompilation,
} from '../export/directoryCore';
import type { DirectoryFile } from '../project/directory/contract';
import type { AshfoxSettingsOverride } from '../settings';

export * from './model';
export * from './workspaceCore';
export * from './exportCore';
export * from './domainsCore';
export type { NonWorldExportProduct, NonWorldDirectoryCompilation } from '../export/directoryCore';
export { standardFloraAssetPaths } from '../project/directory/worldFlora';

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
