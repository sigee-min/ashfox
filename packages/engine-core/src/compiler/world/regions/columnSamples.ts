/**
 * Ownership: how the flood of a world's cuts remembers the ground it has evaluated.
 * Guarantees: a column costs forty bytes outside the old generation, in the tiles that were read.
 * A cut stays a cut.
 */
import { floorDiv } from './coords';
import type { WaterKind } from './types';

/** The ground of one column as the tile sampler evaluates it before any cut. */
export interface ColumnSample {
  readonly height: number;
  readonly kind: WaterKind;
  readonly level: number;
  readonly flow: number;
  readonly root: number;
}

/** Five numbers a column: marks and kind, height, level, flow, root. A flow need not be whole. */
const STRIDE = 5;
const HELD = 1;
const CUT = 2;

export interface ColumnSamples {
  readonly side: number;
  readonly pages: Map<string, Float64Array>;
}

export const columnSamples = (side: number): ColumnSamples => ({ side, pages: new Map() });

const slot = (side: number, x: number, z: number) => {
  const [tx, tz] = [floorDiv(x, side), floorDiv(z, side)];
  return { tile: `${tx},${tz}`, at: STRIDE * ((z - tz * side) * side + x - tx * side) };
};

export const columnSample = (
  { side, pages }: ColumnSamples,
  x: number,
  z: number,
): ColumnSample | undefined => {
  const { tile, at } = slot(side, x, z);
  const page = pages.get(tile);
  if (!page || !page[at]) return;
  return {
    height: page[at + 1]!,
    kind: (page[at]! >> 2) as WaterKind,
    level: page[at + 2]!,
    flow: page[at + 3]!,
    root: page[at + 4]!,
  };
};

export const holdColumnSample = (
  { side, pages }: ColumnSamples,
  x: number,
  z: number,
  { height, kind, level, flow, root }: ColumnSample,
  cut = false,
): void => {
  const { tile, at } = slot(side, x, z);
  let page = pages.get(tile);
  if (!page) pages.set(tile, (page = new Float64Array(STRIDE * side * side)));
  page.set([(kind << 2) | (cut ? CUT : HELD), height, level, flow, root], at);
};

export function* cutColumns({ side, pages }: ColumnSamples) {
  for (const [tile, page] of pages) {
    const [tx, tz] = tile.split(',').map(Number) as [number, number];
    for (let i = 0; i < side * side; i++)
      if (page[STRIDE * i]! & CUT)
        yield { x: tx * side + (i % side), z: tz * side + Math.floor(i / side) };
  }
}
