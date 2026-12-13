import type { StructureOpeningMeta } from './contract';
import { packCellKey } from './tiles/voxelKey';

type Opening = Pick<StructureOpeningMeta, 'wall' | 'from' | 'to'>;
type IndexedOpening = Opening & { readonly order: number };
type Column = Map<number, IndexedOpening[]>;
const cache = new WeakMap<readonly Opening[], Map<number, Column>>();

const addSpan = (column: Column, span: IndexedOpening) => {
  for (let y = span.from[1]; y <= span.to[1]; y++) {
    const row = column.get(y);
    if (row) row.push(span);
    else column.set(y, [span]);
  }
};

const buildColumns = (openings: readonly Opening[]) => {
  const index = new Map<number, Column>();
  for (const [order, { from, to, wall }] of openings.entries()) {
    const span = { from, to, wall, order };
    for (let px = from[0]; px <= to[0]; px++)
      for (let pz = from[2]; pz <= to[2]; pz++) {
        const key = packCellKey(px, pz);
        const column = index.get(key) ?? new Map<number, IndexedOpening[]>();
        index.set(key, column);
        addSpan(column, span);
      }
  }
  return index;
};

const empty: readonly IndexedOpening[] = [];

export const openingsAt = (
  openings: readonly Opening[],
  x: number,
  z: number,
  yStart: number,
  yEnd: number,
): readonly IndexedOpening[] => {
  let index = cache.get(openings);
  if (!index) {
    index = buildColumns(openings);
    cache.set(openings, index);
  }
  const column = index.get(packCellKey(x, z));
  if (!column) return empty;
  if (yStart === yEnd) return column.get(yStart) ?? empty;
  const hits = new Set<IndexedOpening>();
  for (let y = yStart; y <= yEnd; y++) {
    for (const span of column.get(y) ?? empty) hits.add(span);
  }
  return [...hits].sort((a, b) => a.order - b.order);
};

export const isOpeningCell = (
  openings: readonly Opening[],
  x: number,
  y: number,
  z: number,
): boolean => openingsAt(openings, x, z, y, y).length > 0;
