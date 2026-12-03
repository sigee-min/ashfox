import { formatDidYouMean } from '../../../project/source/suggest';
import { parseBlockState } from '../../../project/structure/state';
import { failEval } from '../weather/weathering';
import { isKnownBlockState, knownBlockNames } from './blocks';
import { isKnownTile, knownTileIds } from './tileSemantics';

/** Rejects a block state whose name is outside the closed block catalog. */
export const assertCatalogBlock = (file: string, state: string): void => {
  if (isKnownBlockState(state)) return;
  const { name } = parseBlockState(state);
  failEval(
    file,
    'structure.unknown-block',
    `Block "${name}" is not in the structure block catalog.${formatDidYouMean(name, knownBlockNames(), 6)}`,
  );
};

/** Rejects an interior tile id outside the closed tile catalog. */
export const assertCatalogTile = (file: string, tileId: string): void => {
  if (isKnownTile(tileId)) return;
  failEval(
    file,
    'structure.unknown-tile',
    `Tile "${tileId}" is not in the structure tile catalog.${formatDidYouMean(tileId, knownTileIds(), 4)}`,
  );
};
