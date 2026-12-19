import type { FloraCellId } from '../../../project/directory/worldFlora';
import type { SpriteProduct } from '../../sprite/contract';

import type { RecordEntry } from '../../../project/stdlib/records';
export type FloraSpecies = Omit<RecordEntry<'flora'>['value'], 'card_width'> & {
  readonly width?: number;
  readonly weight: number;
  readonly cell: number;
  readonly upperCell?: number;
};
export type BiomeFloraProfile = Partial<
  Omit<RecordEntry<'flora_patch'>['value'], 'species' | 'density'>
> & { readonly density: number; readonly species: readonly FloraSpecies[] };
export interface WorldFloraProduct {
  readonly flora: {
    readonly cells: readonly string[];
    readonly habitats: Readonly<Record<string, readonly BiomeFloraProfile[]>>;
  };
  /** Optional compiled 128x128 native `.ashfox` ground flora sprites keyed by `FloraCellId`. */
  readonly floraSprites?: ReadonlyMap<FloraCellId, SpriteProduct>;
}
