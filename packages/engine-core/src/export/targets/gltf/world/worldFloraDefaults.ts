import { readEmbeddedSource } from '../../../../sdk/library';
import {
  standardFloraFiles,
  WORLD_FLORA_SOURCES,
  type FloraCellId,
} from '../../../../project/directory/worldFlora';
import {
  createSpriteLookupCache,
  type compileDirectorySprite,
} from '../../../../compiler/directory/sprite';
import type { SpriteSourceUnit } from '../../../../project/sprite/source';
import type { SpriteProduct } from '../../../../compiler/sprite/contract';
import { createLazyValue } from '../../../../lazy';

export const createDefaultFloraSprites = (
  compile: typeof compileDirectorySprite,
): ReadonlyMap<FloraCellId, () => SpriteProduct> => {
  const files = createLazyValue(() => standardFloraFiles(readEmbeddedSource));
  const parsed = new Map<string, SpriteSourceUnit>();
  const cache = createSpriteLookupCache();
  const compileDefault = (path: string): SpriteProduct => {
    const { result } = compile(files(), path, parsed, cache);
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
