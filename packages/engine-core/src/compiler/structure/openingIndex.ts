import type { StructureOpeningMeta } from './contract';
import { packCellKey } from './tiles/voxelKey';

type Opening = Pick<StructureOpeningMeta, 'wall' | 'from' | 'to'>;
type IndexedOpening = Opening & { readonly order: number };
const cache = new WeakMap<readonly Opening[], Map<number, IndexedOpening[]>>();

const buildColumns = (openings: readonly Opening[]) => {
  const index = new Map<number, IndexedOpening[]>();
  for (const [order, { from, to, wall }] of openings.entries()) {
    const span = { from, to, wall, order };
    for (let px = from[0]; px <= to[0]; px++)
      for (let pz = from[2]; pz <= to[2]; pz++) {
        const key = packCellKey(px, pz);
        const column = index.get(key);
        if (column) column.push(span);
        else index.set(key, [span]);
      }
  }
  return index;
};
export const openingsAt = (
  openings: readonly Opening[],
  x: number,
  z: number,
): readonly IndexedOpening[] => {
  let index = cache.get(openings);
  if (!index) {
    index = buildColumns(openings);
    cache.set(openings, index);
  }
  return index.get(packCellKey(x, z)) ?? [];
};

export const isOpeningCell = (
  openings: readonly Opening[],
  x: number,
  y: number,
  z: number,
): boolean => openingsAt(openings, x, z).some(({ from, to }) => y >= from[1] && y <= to[1]);
