import type { DirectoryFile } from '../../project/directory/contract';
import type { SpriteWorkspaceCache } from './cache';
import { prepareDirectorySprite } from './sprite';

/** Keep painting deferred so flora can validate the entire batch before the first paint. */
export const resolveWorkspaceSprite = (
  files: ReadonlyMap<string, DirectoryFile>,
  path: string,
  cache: SpriteWorkspaceCache,
) => {
  const { spriteProducts, spriteUnits } = cache;
  const cached = spriteProducts.get(path);
  if (cached) {
    return {
      ok: true as const,
      canvas: cached.canvas,
      paths: cached.paths,
      compile: () => cached.result,
    };
  }
  const prepared = prepareDirectorySprite(files, path, spriteUnits, cache);
  if (!prepared.ok) return prepared;
  const { canvas, paths } = prepared;
  return {
    ...prepared,
    compile: () => {
      const painted = spriteProducts.get(path);
      if (painted) return painted.result;
      const result = prepared.compile();
      if (result.ok) spriteProducts.set(path, { result, paths, canvas });
      return result;
    },
  };
};

export const compileWorkspaceSprite = (...args: Parameters<typeof resolveWorkspaceSprite>) => {
  const prepared = resolveWorkspaceSprite(...args);
  return { result: prepared.ok ? prepared.compile() : prepared.result, paths: prepared.paths };
};
