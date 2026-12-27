import { loadStdLibsCached } from './stdlibs';
import { cameraSpec } from './defaults';
import { compileDirectoryWorkspace as compile } from '../../src/exports/workspace';
import type { DirectoryFile } from '../../src/project/directory/contract';
import { createCameraResolver } from '../../src/compiler/camera/views';
import { virtualLibraryLogicalPath } from '../../src/project/stdlib/resolve';
import type { AshfoxSettingsOverride } from '../../src/settings';

const CAMERA_STD_PATH = virtualLibraryLogicalPath(cameraSpec);
const getCameraStdSource = (): string => loadStdLibsCached().get(cameraSpec)!;
export const testCameraResolver = () => createCameraResolver(getCameraStdSource(), CAMERA_STD_PATH);

export const compileDirectoryWorkspace = (
  config: string,
  files: readonly DirectoryFile[],
  std?: ReadonlyMap<string, string>,
  settings?: AshfoxSettingsOverride,
): ReturnType<typeof compile> =>
  compile(config, files, new Map([...loadStdLibsCached(), ...(std ?? [])]), settings);
