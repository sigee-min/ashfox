import type { FloraCellId } from '../../../project/directory/worldFlora';
import type { SpriteProduct } from '../../sprite/contract';

/** Ground flora fields carried by the compiled world product. */
export interface WorldFloraProduct {
  /** Optional compiled 64x64 native `.ashfox` ground flora sprites keyed by `FloraCellId`. */
  readonly floraSprites?: ReadonlyMap<FloraCellId, SpriteProduct>;
}
