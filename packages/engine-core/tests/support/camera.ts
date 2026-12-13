import { loadStdLibsCached } from './stdlibs';
import { cameraSpec, lookSpec, INDEX_SOURCE, STD_INDEX } from './defaults';
import fs from 'node:fs';
import path from 'node:path';
import { compileDirectoryWorkspace as compile } from '../../src/exports/workspace';
import type { DirectoryFile } from '../../src/project/directory/contract';
import { createCameraResolver } from '../../src/compiler/camera/resolve';
import { virtualLibraryLogicalPath } from '../../src/project/stdlib/resolve';
import type { AshfoxSettingsOverride } from '../../src/settings';

export const CAMERA_STD_PATH = virtualLibraryLogicalPath(cameraSpec);
let cachedCameraStdSource: string | undefined;
export const getCameraStdSource = (): string =>
  (cachedCameraStdSource ??= fs.readFileSync(
    path.resolve(__dirname, '../../../..', 'packages', CAMERA_STD_PATH),
    'utf8',
  ));
export const testCameraResolver = () => createCameraResolver(getCameraStdSource(), CAMERA_STD_PATH);
let cachedLookStdSource: string | undefined;
const getLookStdSource = (): string =>
  (cachedLookStdSource ??= fs.readFileSync(
    path.resolve(__dirname, '../../../..', 'packages', virtualLibraryLogicalPath(lookSpec)),
    'utf8',
  ));

/** Test inputs include the implicit camera and look standard modules, just as the host does. */
export const compileDirectoryWorkspace = (
  config: string,
  files: readonly DirectoryFile[],
  std?: ReadonlyMap<string, string>,
  settings?: AshfoxSettingsOverride,
): ReturnType<typeof compile> =>
  compile(
    config,
    files,
    new Map([
      ...[...loadStdLibsCached()].filter(
        ([path]) => path.includes('/surface/') || path.includes('/leaf/'),
      ),
      [STD_INDEX, INDEX_SOURCE],
      [cameraSpec, getCameraStdSource()],
      [lookSpec, getLookStdSource()],
      ...(std ?? []),
    ]),
    settings,
  );
