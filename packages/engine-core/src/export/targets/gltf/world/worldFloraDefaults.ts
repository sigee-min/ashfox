import { readEmbeddedSource } from '../../../../sdk/library';
import {
  standardFloraFiles,
  WORLD_FLORA_SOURCES,
  type FloraCellId,
} from '../../../../project/directory/worldFlora';
import { createSpriteWorkspaceCache } from '../../../../compiler/directory/cache';
import type { compileWorkspaceSprite } from '../../../../compiler/directory/spriteProducts';
import type { SpriteProduct } from '../../../../compiler/sprite/contract';
import { createLazyValue } from '../../../../lazy';

export const createDefaultFloraSprites = (
  compile: typeof compileWorkspaceSprite,
): ReadonlyMap<FloraCellId, () => SpriteProduct> => {
  const files = createLazyValue(() => standardFloraFiles(readEmbeddedSource));
  const cache = createSpriteWorkspaceCache();
  const compileDefault = (path: string): SpriteProduct => {
    const { result } = compile(files(), path, cache);
    if (!result.ok) {
      throw new Error(
        `Failed to compile flora sprite ${path}: ${result.diagnostics[0]?.actual ?? 'invalid sprite'}`,
      );
    }
    return result.products[0]!;
  };
  return new Map(
    WORLD_FLORA_SOURCES.map(({ id, path }) => [id, createLazyValue(() => compileDefault(path))]),
  );
};
