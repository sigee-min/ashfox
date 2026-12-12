import type { DirectoryFile } from '../../project/directory/contract';
import type { SpriteSourceUnit } from '../../project/sprite/source';
import type { SpriteProduct } from '../sprite/contract';
import { FLORA_CELL_IDS, type FloraCellId } from '../world';
import { compileDirectorySprite, createSpriteLookupCache } from './sprite';

export const resolveWorldFloraSprites = (
  filesByPath: ReadonlyMap<string, DirectoryFile>,
  parsed = new Map<string, SpriteSourceUnit>(),
): {
  readonly floraSprites: ReadonlyMap<FloraCellId, SpriteProduct>;
  readonly paths: readonly string[];
} => {
  const floraSprites = new Map<FloraCellId, SpriteProduct>();
  const paths: string[] = [];
  const cache = createSpriteLookupCache();
  for (const id of FLORA_CELL_IDS) {
    const spritePath = `assets/sprites/flora/${id}.ashfox`;
    if (!filesByPath.has(spritePath)) continue;
    const compiled = compileDirectorySprite(filesByPath, spritePath, parsed, cache);
    if (!compiled.result.ok) {
      throw new Error(
        `Failed to compile flora sprite ${spritePath}: ${compiled.result.diagnostics[0]?.actual ?? 'invalid sprite'}`,
      );
    }
    floraSprites.set(id, compiled.result.products[0]!);
    paths.push(...compiled.paths);
  }
  return { floraSprites, paths };
};
