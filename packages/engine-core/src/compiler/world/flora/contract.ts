import type { SpriteProduct } from '../../sprite/contract';

export const FLORA_CELL_IDS = [
  'short_grass',
  'tall_grass',
  'double_tall_grass_lower',
  'double_tall_grass_upper',
  'fern',
  'large_fern_lower',
  'large_fern_upper',
  'arid_scrub',
  'alpine_sedge',
  'cattail_reeds_lower',
  'cattail_reeds_upper',
  'poppy',
  'dandelion',
  'cornflower',
  'oxeye_daisy',
  'allium',
  'lilac_lower',
  'lilac_upper',
  'flowerbed_clover',
  'flowerbed_petals',
  'red_mushroom',
  'brown_mushroom',
] as const;

export type FloraCellId = (typeof FLORA_CELL_IDS)[number];

/** Ground flora fields carried by the compiled world product. */
export interface WorldFloraProduct {
  /** Optional compiled 64x64 native `.ashfox` ground flora sprites keyed by `FloraCellId`. */
  readonly floraSprites?: ReadonlyMap<FloraCellId, SpriteProduct>;
}
