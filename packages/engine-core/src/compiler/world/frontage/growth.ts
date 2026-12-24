/**
 * Where a street could head from a station, and what frontage a stretch would open. Eight
 * headings, the contour, the shore and the emptiest ground only propose ends; the router decides
 * what can be laid, and the frontage it adds decides what is kept.
 */
import { CARDINALS, gridIndex, inGrid, isLandCell, sideOf } from './grid';
import type { RouterWorkspace } from './router';
import type { MainComp } from './topology';
import type { Cell2, StreetClass } from './types';

const HEADINGS = [
  [1, 0],
  [1, 1],
  [0, 1],
  [-1, 1],
  [-1, 0],
  [-1, -1],
  [0, -1],
  [1, -1],
] as const;

export interface Ground {
  readonly ws: RouterWorkspace;
  readonly comp: MainComp;
  /** Cells a house would take behind the street, approach included. */
  readonly depth: number;
  /** Ground already counted as the frontage of a laid stretch. */
  readonly claimed: Uint8Array;
}

const open = ({ ws, comp }: Ground, x: number, z: number): boolean => {
  if (!inGrid(ws.grid, x, z)) return false;
  const i = gridIndex(ws.grid, x, z);
  return comp.comp[i] === comp.cid && ws.pubState[i] === 0;
};

/** The farthest open cell towards a heading, at most `length` steps of walking away. */
const toward = (g: Ground, from: Cell2, [hx, hz]: readonly number[], length: number) => {
  const each = Math.floor(length / (Math.abs(hx!) + Math.abs(hz!)));
  for (let k = each; k > 0; k -= 1) {
    const at = { x: from.x + hx! * k, z: from.z + hz! * k };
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

/** The open cell of the zone within `length` of `from` with the most room round it. */
const emptiest = (g: Ground, from: Cell2, length: number, away: Int32Array): Cell2 | null => {
  const { grid } = g.ws;
  let best: Cell2 | null = null;
  let room = g.depth;
  for (let z = from.z - length; z <= from.z + length; z += 1) {
    const reach = length - Math.abs(z - from.z);
    for (let x = from.x - reach; x <= from.x + reach; x += 1) {
      if (!open(g, x, z) || away[gridIndex(grid, x, z)]! <= room) continue;
      room = away[gridIndex(grid, x, z)]!;
      best = { x, z };
    }
  }
  return best;
};

/** Cardinal steps from every cell to public ground. */
export const awayFromStreets = ({ ws }: Ground): Int32Array => {
  const { grid, pubState } = ws;
  const out = new Int32Array(pubState.length).fill(pubState.length);
  const queue: number[] = [];
  pubState.forEach((state, i) => {
    if (state === 0) return;
    out[i] = 0;
    queue.push(i);
  });
  for (let head = 0; head < queue.length; head += 1) {
    const i = queue[head]!;
    const x = grid.minX + (i % grid.sizeX);
    const z = grid.minZ + Math.floor(i / grid.sizeX);
    for (const { dx, dz } of CARDINALS) {
      if (!inGrid(grid, x + dx, z + dz)) continue;
      const n = gridIndex(grid, x + dx, z + dz);
      if (out[n]! <= out[i]! + 1) continue;
      out[n] = out[i]! + 1;
      queue.push(n);
    }
  }
  return out;
};

/** The ends worth trying from a station, at the full reach and at half of it. */
export const endsFrom = (
  g: Ground,
  from: Cell2,
  length: number,
  street: StreetClass,
  away: Int32Array,
): Cell2[] => {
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
  add(emptiest(g, from, length, away));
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

/**
 * The ground a stretch would open as frontage: behind each cell, on both sides, a strip as deep
 * as a house that is free, buildable and not yet the frontage of another stretch. Returns the
 * cells of the strips that are whole.
 */
export const frontageOf = (
  { ws, depth, claimed }: Ground,
  cells: readonly Cell2[],
  street: StreetClass,
): number[][] => {
  const { grid, pubState } = ws;
  const near = Math.ceil(street.width / 2) + sideOf(street) + street.setback[0];
  const taken = new Set<number>();
  const out: number[][] = [];
  cells.forEach((cell, at) => {
    const next = cells[at + 1] ?? cells[at - 1] ?? cell;
    const [sx, sz] = next.x !== cell.x ? [0, 1] : [1, 0];
    for (const sign of [-1, 1]) {
      const strip: number[] = [];
      for (let k = near; k < near + depth; k += 1) {
        const [x, z] = [cell.x + sx * sign * k, cell.z + sz * sign * k];
        if (!inGrid(grid, x, z)) break;
        const i = gridIndex(grid, x, z);
        if (!isLandCell(grid, i) || pubState[i] !== 0 || claimed[i] !== 0 || taken.has(i)) break;
        strip.push(i);
      }
      if (strip.length < depth) continue;
      for (const i of strip) taken.add(i);
      out.push(strip);
    }
  });
  return out;
};
