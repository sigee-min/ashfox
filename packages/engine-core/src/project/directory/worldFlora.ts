import { createLazyValue } from '../../lazy';
import { readEmbeddedSource } from '../../sdk/library';
import { parseSpriteSource } from '../sprite/source';
import { extractSourceImports, resolveImportPath } from '../stdlib/resolve';
import type { DirectoryFile } from './contract';

export const FLORA_CELL_PX = 128;
export const FLORA_ATLAS_PX = 1024;
export const FLORA_CELL_GUTTER_PX = 16;
export const FLORA_CELL_STRIDE_PX = FLORA_CELL_PX + FLORA_CELL_GUTTER_PX * 2;
export const FLORA_ATLAS_COLS = Math.floor(FLORA_ATLAS_PX / FLORA_CELL_STRIDE_PX);
export const FLORA_ATLAS_CAPACITY = FLORA_ATLAS_COLS ** 2;
const STANDARD_FLORA_CATALOG_PATH = 'library/std/sprite/flora/catalog.ashfox';
export const FLORA_CATALOG_PATH = 'assets/sprites/flora/catalog.ashfox';

export const assertFloraCapacity = (count: number): void => {
  if (count > FLORA_ATLAS_CAPACITY) {
    throw new Error(`Flora atlas supports at most ${FLORA_ATLAS_CAPACITY} cells`);
  }
};

export const assertFloraCanvas = (id: string, width: number, height: number): void => {
  if (width !== FLORA_CELL_PX || height !== FLORA_CELL_PX) {
    throw new Error(
      `Flora sprite "${id}" must be ${FLORA_CELL_PX}x${FLORA_CELL_PX}, got ${width}x${height}`,
    );
  }
};

export type FloraCellId = string;

const standardFloraIndex = createLazyValue(() => {
  const { imports } = parseSpriteSource(
    readEmbeddedSource(STANDARD_FLORA_CATALOG_PATH),
    STANDARD_FLORA_CATALOG_PATH,
  );
  const sources = Object.freeze(
    imports.flatMap(({ path }) => {
      const stdPath = resolveImportPath(STANDARD_FLORA_CATALOG_PATH, path);
      if (!stdPath) throw new Error(`Invalid standard flora module import "${path}"`);
      return Object.values(parseSpriteSource(readEmbeddedSource(stdPath), stdPath).tiles ?? {}).map(
        ({ id }) =>
          Object.freeze({
            id: id as FloraCellId,
            path: `assets/sprites/flora/${id}.ashfox`,
            stdPath,
          }),
      );
    }),
  );
  const paths = new Map(sources.map(({ id, path }) => [id, path]));
  return {
    sources,
    ids: Object.freeze(sources.map((cell) => cell.id)),
    paths,
    stdPaths: new Map(sources.map(({ id, stdPath }) => [id, stdPath])),
    roots: Object.freeze([...paths.values(), FLORA_CATALOG_PATH]),
  };
});

export const standardFloraSources = () => standardFloraIndex().sources;
export const standardFloraCellIds = () => standardFloraIndex().ids;
export const standardFloraPathMap = (): ReadonlyMap<FloraCellId, string> =>
  standardFloraIndex().stdPaths;
export const standardFloraRoots = () => standardFloraIndex().roots;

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
  add(STANDARD_FLORA_CATALOG_PATH);
  return files;
};

export const standardFloraAssetPaths = (): readonly string[] => [
  ...standardFloraFiles(readEmbeddedSource).keys(),
];

export const floraSourcePaths = (project: ReadonlyMap<FloraCellId, string>) =>
  floraCatalog(standardFloraIndex().paths, project);
