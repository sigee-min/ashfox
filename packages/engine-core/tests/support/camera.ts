import fs from 'node:fs';
import path from 'node:path';
import { compileDirectoryWorkspace as compile, type DirectoryFile } from '../../src';
import { createCameraResolver } from '../../src/compiler/camera/resolve';
import { CAMERA_STD_MODULE, virtualLibraryLogicalPath } from '../../src/project/stdlib/resolve';
import type { AshfoxSettingsOverride } from '../../src/settings';

export const CAMERA_STD_PATH = virtualLibraryLogicalPath(CAMERA_STD_MODULE);
export const CAMERA_STD_SOURCE = fs.readFileSync(
  path.resolve(__dirname, '../../../..', CAMERA_STD_PATH),
  'utf8',
);
export const testCameraResolver = () => createCameraResolver(CAMERA_STD_SOURCE);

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
    new Map([[CAMERA_STD_MODULE, CAMERA_STD_SOURCE], ...(std ?? [])]),
    settings,
  );
