import assert from 'node:assert/strict';
import { mock } from 'node:test';
import { ASHFOX_WORKSPACE_FORMAT, ASHFOX_WORKSPACE_VERSION } from '../../src/project/workspace';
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
        ([path]) =>
          path.includes('/structure/') || path.includes('/surface/') || path.includes('/leaf/'),
      ),
      [STD_INDEX, INDEX_SOURCE],
      [cameraSpec, getCameraStdSource()],
      [lookSpec, getLookStdSource()],
      ...(std ?? []),
    ]),
    settings,
  );

export const compileEntries = (
  entries: readonly { name: string; folder: string; source: string }[],
  libraries: ReadonlyMap<string, string>,
) => {
  const files = entries.map(({ name, folder, source }) => ({
    path: `assets/${folder}/${name}.ashfox`,
    source,
  }));
  const cfg = JSON.stringify({
    format: ASHFOX_WORKSPACE_FORMAT,
    version: ASHFOX_WORKSPACE_VERSION,
    name: 'camera_test',
    packages: [
      {
        name: 'assets',
        root: 'assets',
        manifest: {
          format: 'ashfox-package',
          version: 1,
          dependencies: [],
          modules: [],
          entries: entries.map(({ name, folder }) => ({ name, path: `${folder}/${name}.ashfox` })),
        },
      },
    ],
    include: ['assets/**/*.ashfox'],
    ignore: [],
    build: { directory: 'dist/build' },
    exports: [],
  });
  return compile(cfg, files, libraries);
};

const cameraModule: typeof import('../../src/compiler/camera/resolve') = require('../../src/compiler/camera/resolve');

export const countResolvers = <T>(run: () => T, expected: number): T => {
  const create = cameraModule.createCameraResolver;
  let calls = 0;
  const spy = mock.getter(
    cameraModule,
    'createCameraResolver',
    () => (source: string | undefined) => {
      calls++;
      return create(source, virtualLibraryLogicalPath(cameraSpec));
    },
  );
  try {
    const result = run();
    assert.equal(calls, expected, 'camera resolver constructions');
    return result;
  } finally {
    spy.mock.restore();
  }
};

export const compileFurnishedRoom = (
  name: string,
  source: string,
  libraries = loadStdLibsCached(),
) => {
  const result = compileEntries([{ name, folder: 'structures', source }], libraries);
  assert.ok(result.ok, result.ok ? '' : JSON.stringify(result.diagnostics));
  return result.products.find((p) => p.kind === 'structure')!.structure;
};

export const furnitureFixture = (
  asset: string,
  facing = 'north',
  rotation = 0,
  compile = (source: string) => compileFurnishedRoom('furniture_fixture', source),
) => {
  const product = compile(
    `ashfox 1 structure furniture_fixture {
 import "std/asset/furniture/${asset}" as source;
 size=(12b,7b,12b); palette { oak=oak_planks; }
 floor f {y=0b;height=5b; room r {from=(1b,1b);size=(10b,10b);floor=oak;wall=oak;ceiling=oak;
 interior {place subject {asset=source;at=(4,1,4);facing=${facing};rotation_deg=${rotation};} } } }
}`,
  );
  const room = product.grid.interiors![0]!;
  const mount = room.custom_mounts[0]!;
  const cubes = Object.values(product.customModels[mount.asset_alias]!.scene.nodes).filter(
    (n) => n.kind === 'cube',
  );
  return { room, mount, cubes };
};
