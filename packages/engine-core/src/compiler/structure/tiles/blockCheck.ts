import { suggestionText } from '@ashfox/internal-contracts';

import { failEval } from '../weather/weathering';
import type { BlockCatalog } from './catalog';

import { isKnownTile, knownTileIds } from './tileSemantics';

/** Rejects a block state whose name is outside the closed block catalog. */
export const assertCatalogBlock = (
  blocks: BlockCatalog,
  file: string,
  state: import('../../../project/structure/block').BlockState,
): void => {
  const name = state.block;
  if (name === 'air' || blocks.has(name)) return;
  failEval(
    file,
    'structure.unknown-block',
    `Block "${name}" is not in the structure block catalog.${suggestionText(name, blocks.keys(), 6)}`,
  );
};

/** Rejects an interior tile id outside the closed tile catalog. */
export const assertCatalogTile = (
  surfaces: import('./catalog').StructureCatalog['surfaces'],
  file: string,
  tileId: string,
): void => {
  const catalog = { surfaces, id: file };
  if (isKnownTile(catalog, tileId)) return;
  failEval(
    file,
    'structure.unknown-tile',
    `Tile "${tileId}" is not in the structure tile catalog.${suggestionText(tileId, knownTileIds(catalog), 4)}`,
  );
};
