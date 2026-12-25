import { createLazyValue } from '../../lazy';
import { readEmbeddedSource } from '../../sdk/library';
import { parseSpriteSource } from '../sprite/source';
import { extractSourceImports,resolveImportPath } from '../stdlib/resolve';
import type { DirectoryFile } from './contract';

const STANDARD_FLORA_CATALOG_PATH = 'library/std/sprite/flora/catalog.ashfox';
const FLORA_CATALOG_PATH = 'assets/sprites/flora/catalog.ashfox';

type FloraCellId = string;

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

export const standardFloraRoots = () => standardFloraIndex().roots;

const standardFloraFiles = (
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

