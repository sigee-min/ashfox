/**
 * Where a street could head from a station. Eight headings, the contour and the shore only
 * propose ends; the router decides what can be laid, and the houses it opens what is kept.
 */
import { CARDINALS, HEADINGS, gridIndex, inGrid } from './grid';
import type { RouterWorkspace } from './router';
import type { MainComp } from './topology';
import type { Cardinal, Cell2, StreetClass } from './types';

export interface Ground {
  readonly ws: RouterWorkspace;
  readonly comp: MainComp;
}

const open = ({ ws, comp }: Ground, x: number, z: number): boolean => {
  if (!inGrid(ws.grid, x, z)) return false;
  const i = gridIndex(ws.grid, x, z);
  return comp.comp[i] === comp.cid && ws.pubState[i] === 0;
};

/** The farthest open cell towards a heading, at most `length` steps of walking away. */
const toward = (g: Ground, from: Cell2, { dx, dz }: Cardinal, length: number) => {
  const each = Math.floor(length / (Math.abs(dx) + Math.abs(dz)));
  for (let k = each; k > 0; k -= 1) {
    const at = { x: from.x + dx * k, z: from.z + dz * k };
    if (open(g, at.x, at.z)) return at;
  }
  return null;
};

/**
 * Walks `length` cells from `from`, first along `first`, always to the neighbour whose `value`
 * stays nearest `wanted`, never turning back.
 */
const follow = (
  g: Ground,
  from: Cell2,
  first: number,
  length: number,
  value: (i: number) => number,
  wanted: number,
): Cell2 | null => {
  let at = from;
  let heading = first;
  const seen = new Set<number>();
  for (let k = 0; k < length; k += 1) {
    let best: { cell: Cell2; heading: number; off: number } | null = null;
    for (const turn of [0, 1, 3]) {
      const next = (heading + turn) % 4;
      const cell = { x: at.x + CARDINALS[next]!.dx, z: at.z + CARDINALS[next]!.dz };
      if (!inGrid(g.ws.grid, cell.x, cell.z)) continue;
      const i = gridIndex(g.ws.grid, cell.x, cell.z);
      if (g.comp.comp[i] !== g.comp.cid || seen.has(i)) continue;
      const off = Math.abs(value(i) - wanted);
      if (!best || off < best.off) best = { cell, heading: next, off };
    }
    if (!best) break;
    at = best.cell;
    heading = best.heading;
    seen.add(gridIndex(g.ws.grid, at.x, at.z));
  }
  return at !== from && open(g, at.x, at.z) ? at : null;
};

/** The ends worth trying from a station, at the full reach and at half of it. */
export const endsFrom = (g: Ground, from: Cell2, length: number, street: StreetClass): Cell2[] => {
  const { grid, shore } = g.ws;
  const out = new Map<string, Cell2>();
  const add = (cell: Cell2 | null) => {
    if (cell) out.set(`${cell.x},${cell.z}`, cell);
  };
  const here = gridIndex(grid, from.x, from.z);
  const coast = Math.max(street.shoreLimit + 1, street.shoreWish + 1);
  for (const reach of [length, Math.ceil(length / 2)]) {
    for (const heading of HEADINGS) add(toward(g, from, heading, reach));
    for (let first = 0; first < 4; first += 1) {
      const level = grid.heightTicks[here]!;
      add(follow(g, from, first, reach, (i) => grid.heightTicks[i]!, level));
      if (shore[here]! <= length) add(follow(g, from, first, reach, (i) => shore[i]!, coast));
    }
  }
  return [...out.values()];
};

/** The cells of the straight way between two cells, one axis step at a time. */
export const straightCells = (a: Cell2, b: Cell2): Cell2[] => {
  const [dx, dz] = [b.x - a.x, b.z - a.z];
  const [ax, az] = [Math.abs(dx), Math.abs(dz)];
  const out: Cell2[] = [a];
  for (let ix = 0, iz = 0; ix < ax || iz < az;) {
    if (iz >= az || (ix < ax && (ix + 0.5) * az <= (iz + 0.5) * ax)) ix += 1;
    else iz += 1;
    out.push({ x: a.x + Math.sign(dx) * ix, z: a.z + Math.sign(dz) * iz });
  }
  return out;
};
