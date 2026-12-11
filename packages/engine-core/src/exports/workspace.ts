import { evaluateStructureQuality } from '../audit/structure/evaluate';
import { exportDirectoryWorkspace, type DirectoryCompilation } from '../export/directory';
import type { DirectoryFile } from '../project/directory/contract';
import type { AshfoxSettingsOverride } from '../settings';

export * from './workspaceCore';
export type { DirectoryProduct } from '../export/directory';

export const compileDirectoryWorkspace = (
  configuration: string,
  files: readonly DirectoryFile[],
  virtualLibraries?: ReadonlyMap<string, string>,
  settings?: AshfoxSettingsOverride,
): DirectoryCompilation =>
  exportDirectoryWorkspace(
    configuration,
    files,
    evaluateStructureQuality,
    true,
    virtualLibraries,
    settings,
  );
