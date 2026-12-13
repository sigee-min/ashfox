import type { SpriteProduct } from '../../sprite/contract';
import { assertFloraCanvas, type FloraCellId } from '../../../project/directory/worldFlora';
import type { WorldFloraProduct } from './contract';

/** Returns the world product's ground flora fields, omitting an absent or empty sprite set. */
export const compileWorldFloraFields = (
  floraSprites: ReadonlyMap<FloraCellId, SpriteProduct> | undefined,
): WorldFloraProduct => {
  if (!floraSprites?.size) return {};
  for (const [id, { raster }] of floraSprites) assertFloraCanvas(id, raster.width, raster.height);
  return { floraSprites };
};
