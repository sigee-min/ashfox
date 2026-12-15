import { suggestionText } from '@ashfox/internal-contracts';

import { failEval } from '../weather/weathering';
import type { BlockCatalog } from './catalog';

import { isKnownTile, knownTileIds } from './tileSemantics';

import { blockProperties, type BlockState } from '../../../project/structure/block';
import { CLOCKWISE_FACING } from '../../../project/structure/facings';
import { inheritableKeys, resolveGridState, type BlockDescriptor } from './blocks';

const bool = ['true', 'false'];
const values: Readonly<Record<string, readonly string[]>> = {
  axis: ['x', 'y', 'z'],
  hinge: ['left', 'right'],
  part: ['foot', 'head'],
  shape: ['straight', 'inner_left', 'inner_right', 'outer_left', 'outer_right'],
  open: bool,
  powered: bool,
  waterlogged: bool,
  hanging: bool,
  occupied: bool,
  signal_fire: bool,
  lit: bool,
  up: bool,
  persistent: bool,
  rotation: Array.from({ length: 16 }, (_, i) => String(i)),
  distance: ['1', '2', '3', '4', '5', '6', '7'],
};
const choices = (desc: BlockDescriptor, key: string) => {
  switch (key) {
    case 'half':
      return desc.shape === 'door' ? ['lower', 'upper'] : ['top', 'bottom'];
    case 'type':
      return desc.shape === 'slab' ? ['top', 'bottom', 'double'] : ['single', 'left', 'right'];
    case 'facing':
      return desc.shape === 'full' && desc.keys.includes('open')
        ? [...CLOCKWISE_FACING, 'up', 'down']
        : CLOCKWISE_FACING;
    case 'north':
    case 'east':
    case 'west':
    case 'south':
      return desc.shape === 'wall' ? ['none', 'low', 'tall'] : bool;
    default:
      return Object.hasOwn(values, key) ? values[key] : undefined;
  }
};

export const assertCatalogBlock = (blocks: BlockCatalog, file: string, state: BlockState): void => {
  const name = state.block;
  if (name !== 'air' && !blocks.has(name))
    return failEval(
      file,
      'structure.unknown-block',
      `Block "${name}" is not in the structure block catalog.${suggestionText(name, blocks.keys(), 6)}`,
    );
  const properties = Object.entries(blockProperties(state));
  if (!properties.length) return;
  const desc = resolveGridState(blocks, state).descriptor;
  const keys = desc.foliage ? ['persistent', 'distance', 'waterlogged'] : inheritableKeys(desc);
  for (const [key, value] of properties) {
    const allowed = choices(desc, key);
    if (!keys.includes(key) || (allowed && !allowed.some((v) => v === value)))
      failEval(
        file,
        'structure.invalid-block',
        `Invalid ${key} = ${value} for ${name}. Accepted fields: ${keys.join(', ') || 'none'}.`,
      );
  }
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
