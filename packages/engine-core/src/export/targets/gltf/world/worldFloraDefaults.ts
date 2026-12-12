import type { DirectoryFile } from '../../../../project/directory/contract';
import type { SpriteSourceUnit } from '../../../../project/sprite/source';
import { compileDirectorySprite } from '../../../../compiler/directory/sprite';
import type { SpriteProduct } from '../../../../compiler/sprite/contract';
import { FLORA_CELL_IDS, type FloraCellId } from '../../../../compiler/world/flora/contract';

type SpritePath = `assets/sprites/flora/${FloraCellId}.ashfox`;

// Literal imports let bundlers include just these assets without filesystem access in the engine.
declare function require(path: `${string}.ashfox`): string;

const bundledSprites = (): Readonly<Record<SpritePath, string>> => ({
  'assets/sprites/flora/allium.ashfox': require('../../../../../../../showcase/assets/sprites/flora/allium.ashfox'),
  'assets/sprites/flora/alpine_sedge.ashfox': require('../../../../../../../showcase/assets/sprites/flora/alpine_sedge.ashfox'),
  'assets/sprites/flora/arid_scrub.ashfox': require('../../../../../../../showcase/assets/sprites/flora/arid_scrub.ashfox'),
  'assets/sprites/flora/brown_mushroom.ashfox': require('../../../../../../../showcase/assets/sprites/flora/brown_mushroom.ashfox'),
  'assets/sprites/flora/cattail_reeds_lower.ashfox': require('../../../../../../../showcase/assets/sprites/flora/cattail_reeds_lower.ashfox'),
  'assets/sprites/flora/cattail_reeds_upper.ashfox': require('../../../../../../../showcase/assets/sprites/flora/cattail_reeds_upper.ashfox'),
  'assets/sprites/flora/cornflower.ashfox': require('../../../../../../../showcase/assets/sprites/flora/cornflower.ashfox'),
  'assets/sprites/flora/dandelion.ashfox': require('../../../../../../../showcase/assets/sprites/flora/dandelion.ashfox'),
  'assets/sprites/flora/double_tall_grass_lower.ashfox': require('../../../../../../../showcase/assets/sprites/flora/double_tall_grass_lower.ashfox'),
  'assets/sprites/flora/double_tall_grass_upper.ashfox': require('../../../../../../../showcase/assets/sprites/flora/double_tall_grass_upper.ashfox'),
  'assets/sprites/flora/fern.ashfox': require('../../../../../../../showcase/assets/sprites/flora/fern.ashfox'),
  'assets/sprites/flora/flowerbed_clover.ashfox': require('../../../../../../../showcase/assets/sprites/flora/flowerbed_clover.ashfox'),
  'assets/sprites/flora/flowerbed_petals.ashfox': require('../../../../../../../showcase/assets/sprites/flora/flowerbed_petals.ashfox'),
  'assets/sprites/flora/large_fern_lower.ashfox': require('../../../../../../../showcase/assets/sprites/flora/large_fern_lower.ashfox'),
  'assets/sprites/flora/large_fern_upper.ashfox': require('../../../../../../../showcase/assets/sprites/flora/large_fern_upper.ashfox'),
  'assets/sprites/flora/lilac_lower.ashfox': require('../../../../../../../showcase/assets/sprites/flora/lilac_lower.ashfox'),
  'assets/sprites/flora/lilac_upper.ashfox': require('../../../../../../../showcase/assets/sprites/flora/lilac_upper.ashfox'),
  'assets/sprites/flora/oxeye_daisy.ashfox': require('../../../../../../../showcase/assets/sprites/flora/oxeye_daisy.ashfox'),
  'assets/sprites/flora/poppy.ashfox': require('../../../../../../../showcase/assets/sprites/flora/poppy.ashfox'),
  'assets/sprites/flora/red_mushroom.ashfox': require('../../../../../../../showcase/assets/sprites/flora/red_mushroom.ashfox'),
  'assets/sprites/flora/short_grass.ashfox': require('../../../../../../../showcase/assets/sprites/flora/short_grass.ashfox'),
  'assets/sprites/flora/tall_grass.ashfox': require('../../../../../../../showcase/assets/sprites/flora/tall_grass.ashfox'),
});

export const compileDefaultFloraSprites = (): ReadonlyMap<FloraCellId, SpriteProduct> => {
  const modulePath = 'library/std/sprite/tile/flora.ashfox';
  const files = new Map<string, DirectoryFile>();
  files.set(modulePath, {
    path: modulePath,
    source: require('../../../../../../../library/std/sprite/tile/flora.ashfox'),
  });
  const sprites = bundledSprites();
  for (const id of FLORA_CELL_IDS) {
    const path = `assets/sprites/flora/${id}.ashfox` as const;
    files.set(path, { path, source: sprites[path] });
  }
  const parsed = new Map<string, SpriteSourceUnit>();
  const compiled = new Map<FloraCellId, SpriteProduct>();
  for (const id of FLORA_CELL_IDS) {
    const entryPath = `assets/sprites/flora/${id}.ashfox`;
    const { result } = compileDirectorySprite(files, entryPath, parsed);
    if (!result.ok) {
      throw new Error(
        `Failed to compile built-in flora sprite ${id}: ${result.diagnostics[0]?.actual ?? 'unknown'}`,
      );
    }
    compiled.set(id, result.products[0]!);
  }
  return compiled;
};
