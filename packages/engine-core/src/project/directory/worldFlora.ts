import { createLazyValue } from '../../lazy';
import { readEmbeddedSource } from '../../sdk/library';
import { parseSpriteSource } from '../sprite/source';
import { extractSourceImports, resolveImportPath } from '../stdlib/resolve';
import type { DirectoryFile } from './contract';

export const FLORA_CELL_PX = 64;
export const FLORA_ATLAS_PX = 512;
export const FLORA_CELL_GUTTER_PX = 8;
export const FLORA_CELL_STRIDE_PX = FLORA_CELL_PX + FLORA_CELL_GUTTER_PX * 2;
export const FLORA_ATLAS_COLS = Math.floor(FLORA_ATLAS_PX / FLORA_CELL_STRIDE_PX);
export const STANDARD_FLORA_CATALOG_PATH = 'library/std/sprite/flora/catalog.ashfox';
export const FLORA_CATALOG_PATH = 'assets/sprites/flora/catalog.ashfox';

export const assertFloraCapacity = (count: number): void => {
  const capacity = FLORA_ATLAS_COLS ** 2;
  if (count > capacity) throw new Error(`Flora atlas supports at most ${capacity} cells`);
};

export const assertFloraCanvas = (id: string, width: number, height: number): void => {
  if (width !== FLORA_CELL_PX || height !== FLORA_CELL_PX) {
    throw new Error(
      `Flora sprite "${id}" must be ${FLORA_CELL_PX}x${FLORA_CELL_PX}, got ${width}x${height}`,
    );
  }
};

export type FloraCellId = string;

export const standardFloraSources = createLazyValue(() => {
  const { imports } = parseSpriteSource(
    readEmbeddedSource(STANDARD_FLORA_CATALOG_PATH),
    STANDARD_FLORA_CATALOG_PATH,
  );
  return Object.freeze(
    imports.map(({ alias, path }) => {
      const stdPath = resolveImportPath(STANDARD_FLORA_CATALOG_PATH, path);
      if (!stdPath) throw new Error(`Invalid standard flora sprite import "${path}"`);
      return Object.freeze({
        id: alias as FloraCellId,
        path: `assets/sprites/flora/${alias}.ashfox`,
        stdPath,
      });
    }),
  );
});

export const standardFloraCellIds = createLazyValue(() =>
  Object.freeze(standardFloraSources().map((cell) => cell.id)),
);
const standardPaths = createLazyValue(
  () => new Map(standardFloraSources().map(({ id, path }) => [id, path])),
);
export const standardFloraPathMap = createLazyValue<ReadonlyMap<FloraCellId, string>>(
  () => new Map(standardFloraSources().map(({ id, stdPath }) => [id, stdPath])),
);
export const standardFloraRoots = createLazyValue(() =>
  Object.freeze([...standardPaths().values(), FLORA_CATALOG_PATH]),
);

/** Standard slots stay fixed. Project declarations append in native import order. */
export const floraCatalog = <T>(
  defaults: ReadonlyMap<FloraCellId, T>,
  project: ReadonlyMap<FloraCellId, T>,
): ReadonlyMap<FloraCellId, T> => new Map([...defaults, ...project]);

export const standardFloraFiles = (
  readSource: (path: string) => string,
): ReadonlyMap<string, DirectoryFile> => {
  const files = new Map<string, DirectoryFile>();
  const add = (logicalPath: string): void => {
    if (files.has(logicalPath)) return;
    const source = readSource(logicalPath);
    files.set(logicalPath, { path: logicalPath, source });
    for (const imp of extractSourceImports(source)) {
      const target = resolveImportPath(logicalPath, imp);
      if (target) add(target);
    }
  };
  for (const { stdPath } of standardFloraSources()) add(stdPath);
  return files;
};

export const standardFloraAssetPaths = (): readonly string[] => [
  STANDARD_FLORA_CATALOG_PATH,
  ...standardFloraFiles(readEmbeddedSource).keys(),
];

export const floraSourcePaths = (project: ReadonlyMap<FloraCellId, string>) =>
  floraCatalog(standardPaths(), project);
