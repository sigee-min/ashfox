import type { DirectoryFile } from '../../project/directory/contract';
import type { SpriteWorkspaceCache } from './cache';
import { prepareDirectorySprite } from './sprite';

/** Keep painting deferred so flora can validate the entire batch before the first paint. */
export const resolveWorkspaceSprite = (
  files: ReadonlyMap<string, DirectoryFile>,
  path: string,
  cache: SpriteWorkspaceCache,
  tileId?: string,
) => {
  const { spriteProducts, spriteUnits } = cache;
  const key = tileId === undefined ? path : `${path}#${tileId}`;
  const cached = spriteProducts.get(key);
  if (cached) {
    return {
      ok: true as const,
      canvas: cached.canvas,
      paths: cached.paths,
      compile: () => cached.result,
    };
  }
  const prepared = prepareDirectorySprite(files, path, spriteUnits, cache, tileId);
  if (!prepared.ok) return prepared;
  const { canvas, paths } = prepared;
  return {
    ...prepared,
    compile: () => {
      const painted = spriteProducts.get(key);
      if (painted) return painted.result;
      const result = prepared.compile();
      if (result.ok) spriteProducts.set(key, { result, paths, canvas });
      return result;
    },
  };
};

export const compileWorkspaceSprite = (...args: Parameters<typeof resolveWorkspaceSprite>) => {
  const prepared = resolveWorkspaceSprite(...args);
  return { result: prepared.ok ? prepared.compile() : prepared.result, paths: prepared.paths };
};
