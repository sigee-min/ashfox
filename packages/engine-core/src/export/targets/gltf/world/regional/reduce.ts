/**
 * The columns of a parent from the columns of its four children: two by two columns become one.
 * Water and paving win by share, heights are the upper median, and what stands over the ground
 * keeps its covered share, so that a dense wood stays a wood over several levels.
 */
import { createColumns } from './columns';
import { COLUMN_FLAG, NO_WATER } from './types';
import type { Columns, Light } from './types';

const { paved, marine, bridge, empty, walk } = COLUMN_FLAG;
/** A covered share from here on shows; a smaller one shows in as many places as its share. */
const ALWAYS_SHOWN = 128;
const DITHER = [0, 8, 2, 10, 12, 4, 14, 6, 3, 11, 1, 9, 15, 7, 13, 5];

/** One child column seen from the parent: its columns and its index in them. */
interface Cell {
  readonly from: Columns;
  readonly at: number;
}

const median = (values: readonly number[]): number =>
  [...values].sort((a, b) => a - b)[values.length >> 1]!;

const mostCommon = (values: readonly number[]): number => {
  let best = values[0]!;
  let count = 0;
  for (const value of values) {
    const found = values.filter((other) => other === value).length;
    if (found > count) [best, count] = [value, found];
  }
  return best;
};

const flagged = (cells: readonly Cell[], flag: number): Cell[] =>
  cells.filter(({ from, at }) => from.flags[at]! & flag);

/** The children that decide the ground of a parent column. */
const groundOf = (cells: readonly Cell[], level: number) => {
  const wet = cells.filter(({ from, at }) => from.water[at]! > from.ground[at]!);
  if (wet.length >= 2) return { pick: wet, wet, flags: 0 };
  const dry = cells.filter((cell) => !wet.includes(cell));
  const pick = dry.length > 0 ? dry : [...cells];
  const streets = flagged(pick, paved);
  // A walk from a door to its street is one column wide; it stays one level up.
  const walks = level === 1 ? flagged(pick, walk) : [];
  if (streets.length < 2 && walks.length === 0) return { pick, wet: [], flags: 0 };
  return { pick: streets, wet: [], flags: paved };
};

const reduceGround = (cells: readonly Cell[], level: number, out: Columns, at: number): number => {
  const { pick, wet, flags } = groundOf(cells, level);
  const ground = median(pick.map((cell) => cell.from.ground[cell.at]!));
  out.ground[at] = ground;
  out.surface[at] = mostCommon(pick.map((cell) => cell.from.surface[cell.at]!));
  out.flags[at] = flags | (flagged(cells, marine).length > 0 ? marine : 0);
  if (wet.length > 0) out.water[at] = Math.max(...wet.map((cell) => cell.from.water[cell.at]!));
  return Math.max(...cells.map((cell) => Math.abs(cell.from.ground[cell.at]! - ground)));
};

const takeCover = (from: readonly Cell[], out: Columns, at: number): void => {
  out.top[at] = median(from.map((cell) => cell.from.top[cell.at]!));
  out.base[at] = Math.min(...from.map((cell) => cell.from.base[cell.at]!));
  out.roof[at] = mostCommon(from.map((cell) => cell.from.roof[cell.at]!));
  out.wall[at] = mostCommon(from.map((cell) => cell.from.wall[cell.at]!));
};

const reduceCover = (cells: readonly Cell[], out: Columns, at: number): number => {
  const covered = cells.filter(({ from, at: index }) => from.cover[index]! > 0);
  if (covered.length === 0) return 0;
  const decks = flagged(covered, bridge);
  if (decks.length >= 2) {
    out.cover[at] = 255;
    out.flags[at] = out.flags[at]! | bridge;
    takeCover(decks, out, at);
  } else {
    const sum = covered.reduce((all, cell) => all + cell.from.cover[cell.at]!, 0);
    out.cover[at] = Math.round(sum / 4);
    takeCover(covered, out, at);
  }
  return Math.max(...covered.map((cell) => Math.abs(cell.from.top[cell.at]! - out.top[at]!)));
};

interface Reduced {
  readonly columns: Columns;
  /** Largest height the step moved anything, in ticks. */
  readonly drift: number;
}

/** `children` row by row, `(0,0) (1,0) (0,1) (1,1)`; null lies outside the world. */
export const reduceColumns = (children: readonly (Columns | null)[], level: number): Reduced => {
  const side = children.find((child) => child)!.side;
  const half = side / 2;
  const columns = createColumns(side, 0);
  let drift = 0;
  for (let z = 0; z < side; z += 1) {
    for (let x = 0; x < side; x += 1) {
      const from = children[Math.floor(z / half) * 2 + Math.floor(x / half)] ?? null;
      const at = z * side + x;
      const first = (z % half) * 2 * side + (x % half) * 2;
      const cells = from
        ? [first, first + 1, first + side, first + side + 1]
            .filter((index) => !(from.flags[index]! & empty))
            .map((index) => ({ from, at: index }))
        : [];
      if (cells.length === 0) {
        columns.flags[at] = empty;
        columns.water[at] = NO_WATER;
        continue;
      }
      drift = Math.max(drift, reduceGround(cells, level, columns, at));
      drift = Math.max(drift, reduceCover(cells, columns, at));
    }
  }
  return { columns, drift };
};

/** Lamps in one parent column stand as one, at the first of them. */
export const mergeLights = (lights: readonly Light[], cell: number): Light[] => {
  const merged = new Map<string, Light>();
  for (const light of lights) {
    const key = `${Math.floor(light.x / cell)},${Math.floor(light.z / cell)}`;
    const known = merged.get(key);
    merged.set(key, known ? { ...known, count: known.count + light.count } : light);
  }
  return [...merged.values()];
};

/**
 * The covered spans a parent mesh draws. `originX` and `originZ` count parent columns from the
 * world origin, so that the pattern of the small shares runs on across tiles.
 */
export const shownColumns = (columns: Columns, originX: number, originZ: number): Columns => {
  const shown = { ...columns, cover: Uint8Array.from(columns.cover) };
  for (let at = 0; at < shown.cover.length; at += 1) {
    const share = shown.cover[at]!;
    if (share === 0 || share >= ALWAYS_SHOWN) continue;
    const x = originX + (at % columns.side);
    const z = originZ + Math.floor(at / columns.side);
    const step = DITHER[(z & 3) * 4 + (x & 3)]!;
    if (share * DITHER.length <= (step + 0.5) * 255) shown.cover[at] = 0;
  }
  return shown;
};
