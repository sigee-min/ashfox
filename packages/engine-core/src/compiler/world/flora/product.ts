import type { SpriteProduct } from '../../sprite/contract';
import type { FloraCellId, WorldFloraProduct } from './contract';

/** Returns the world product's ground flora fields, omitting an absent or empty sprite set. */
export const compileWorldFloraFields = (
  floraSprites: ReadonlyMap<FloraCellId, SpriteProduct> | undefined,
): WorldFloraProduct => (floraSprites && floraSprites.size > 0 ? { floraSprites } : {});
