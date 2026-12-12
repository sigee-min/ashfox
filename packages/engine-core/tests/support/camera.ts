import fs from 'node:fs';
import path from 'node:path';
import { compileDirectoryWorkspace as compile } from '../../src/exports/workspace';
import type { DirectoryFile } from '../../src/project/directory/contract';
import { createCameraResolver } from '../../src/compiler/camera/resolve';
import { CAMERA_STD_MODULE, virtualLibraryLogicalPath } from '../../src/project/stdlib/resolve';
import type { AshfoxSettingsOverride } from '../../src/settings';

export const CAMERA_STD_PATH = virtualLibraryLogicalPath(CAMERA_STD_MODULE);
let cachedCameraStdSource: string | undefined;
export const getCameraStdSource = (): string =>
  (cachedCameraStdSource ??= fs.readFileSync(
    path.resolve(__dirname, '../../../..', CAMERA_STD_PATH),
    'utf8',
  ));
export const testCameraResolver = () => createCameraResolver(getCameraStdSource());

/** Test inputs include the implicit camera standard module, just as the host does. */
export const compileDirectoryWorkspace = (
  config: string,
  files: readonly DirectoryFile[],
  std?: ReadonlyMap<string, string>,
  settings?: AshfoxSettingsOverride,
): ReturnType<typeof compile> =>
  compile(
    config,
    files,
    new Map([[CAMERA_STD_MODULE, getCameraStdSource()], ...(std ?? [])]),
    settings,
  );
