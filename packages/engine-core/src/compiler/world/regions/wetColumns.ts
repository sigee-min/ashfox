/**
 * Ownership: how the runs of a world's columns are held.
 * Guarantees: equal rows are one immutable row. A wet column costs four bytes outside the old
 * generation, whatever the area of the water. Plain data, so a plan can be cloned.
 */
import { floorDiv } from './coords';
import type { WetRun } from './region';

/** Each distinct row, numbered from one. A row is never changed after it is numbered. */
export interface RowTable<R> {
  readonly rows: R[];
  readonly ids: Map<string, number>;
}

export const rowTable = <R>(): RowTable<R> => ({ rows: [], ids: new Map() });

export const rowId = <R>({ rows, ids }: RowTable<R>, row: R): number => {
  const key = JSON.stringify(row);
  let id = ids.get(key);
  if (id === undefined) ids.set(key, (id = rows.push(row)));
  return id;
};

/** The wet runs of each column, by tile. A column is replaced as a whole row. */
export interface WetColumns {
  readonly side: number;
  readonly table: RowTable<readonly WetRun[]>;
  /** Row numbers of each tile `tx,tz`; zero is a column that was never set. */
  readonly pages: Map<string, Uint32Array>;
}

export const wetColumns = (side: number): WetColumns => ({
  side,
  table: rowTable(),
  pages: new Map(),
});

const slot = (side: number, x: number, z: number) => {
  const [tx, tz] = [floorDiv(x, side), floorDiv(z, side)];
  return { tile: `${tx},${tz}`, i: (z - tz * side) * side + x - tx * side };
};

export const wetRow = (
  { side, table, pages }: WetColumns,
  x: number,
  z: number,
): readonly WetRun[] | undefined => {
  const { tile, i } = slot(side, x, z);
  const id = pages.get(tile)?.[i];
  return id ? table.rows[id - 1] : undefined;
};

export const setWetRow = (
  { side, table, pages }: WetColumns,
  x: number,
  z: number,
  row: readonly WetRun[],
): void => {
  const { tile, i } = slot(side, x, z);
  let page = pages.get(tile);
  if (!page) pages.set(tile, (page = new Uint32Array(side * side)));
  page[i] = rowId(table, row);
};

/** Every column of a tile in row order, null where never set. */
export const wetTile = ({ table, pages }: WetColumns, tile: string) => {
  const page = pages.get(tile);
  return page && Array.from(page, (id) => (id ? table.rows[id - 1]! : null));
};
