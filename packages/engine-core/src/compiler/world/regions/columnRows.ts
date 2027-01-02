/**
 * Ownership: how the rows of a world's columns are held.
 * Guarantees: equal rows are one row, never changed once held. A column costs four bytes outside
 * the old generation, whatever the area. Plain data, so a plan can be cloned.
 */
import { floorDiv } from './coords';

/** One row for each column that was set, by tile `tx,tz` of `side` columns each way. */
export interface ColumnRows<R> {
  readonly side: number;
  /** Each distinct row, numbered from one. */
  readonly rows: R[];
  readonly ids: Map<string, number>;
  /** Row numbers of a tile in row order; zero is a column that was never set. */
  readonly pages: Map<string, Uint32Array>;
}

export const columnRows = <R>(side: number): ColumnRows<R> => ({
  side,
  rows: [],
  ids: new Map(),
  pages: new Map(),
});

const slot = (side: number, x: number, z: number) => {
  const [tx, tz] = [floorDiv(x, side), floorDiv(z, side)];
  return { tile: `${tx},${tz}`, i: (z - tz * side) * side + x - tx * side };
};

/** The row of the column at index `i` of a tile. */
export const rowInTile = <R>(
  { rows, pages }: ColumnRows<R>,
  tile: string,
  i: number,
): R | undefined => {
  const id = pages.get(tile)?.[i];
  return id ? rows[id - 1] : undefined;
};

export const columnRow = <R>(columns: ColumnRows<R>, x: number, z: number): R | undefined => {
  const { tile, i } = slot(columns.side, x, z);
  return rowInTile(columns, tile, i);
};

/** Makes a tile count as held, also while none of its columns is set. */
export const openTile = <R>({ side, pages }: ColumnRows<R>, tile: string): Uint32Array => {
  let page = pages.get(tile);
  if (!page) pages.set(tile, (page = new Uint32Array(side * side)));
  return page;
};

export const setColumnRow = <R>(columns: ColumnRows<R>, x: number, z: number, row: R): void => {
  const { rows, ids } = columns;
  const key = JSON.stringify(row);
  let id = ids.get(key);
  if (id === undefined) ids.set(key, (id = rows.push(row)));
  const { tile, i } = slot(columns.side, x, z);
  openTile(columns, tile)[i] = id;
};

/** Every column of a tile in row order, undefined where never set. */
export const tileRows = <R>({ rows, pages }: ColumnRows<R>, tile: string) => {
  const page = pages.get(tile);
  return page && Array.from(page, (id) => (id ? rows[id - 1] : undefined));
};
