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
export {
  readWorldManifest,
  worldChunkFile,
  type WorldManifestWire,
} from '../export/targets/gltf/world/worldManifest';
export {
  worldModelBindings,
  type WorldModelBinding,
  worldModelFiles,
} from '../../../../packages/library/sdk/spec/lifeModels';
export {
  STANDARD_FLORA_CATALOG_PATH,
  standardFloraAssetPaths,
} from '../project/directory/worldFlora';
export {
  worldNpcFile,
  type WorldNpcFileKind,
} from '../../../../packages/library/sdk/spec/worldManifest';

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
