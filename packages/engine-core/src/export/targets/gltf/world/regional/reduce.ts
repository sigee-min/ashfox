/**
 * The columns of a parent from the columns of its four children: two by two columns become one.
 * Water and paving win by share, a narrow stream stays connected, heights are the upper median,
 * and what stands over the ground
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

const isWet = ({ from, at }: Cell): boolean => from.water[at]! > from.ground[at]!;

/**
 * A wet column with water beyond both of its outer sides: a stream that turns through the two by
 * two columns, which would break apart without it. Past the edge of the child counts as water.
 */
const turnsThrough = ({ from, at }: Cell): boolean => {
  const { side } = from;
  const [x, z] = [at % side, Math.floor(at / side)];
  const across = x + (x % 2 === 0 ? -1 : 1);
  const along = z + (z % 2 === 0 ? -1 : 1);
  const wet = (inside: boolean, index: number) => !inside || isWet({ from, at: index });
  return (
    wet(across >= 0 && across < side, z * side + across) &&
    wet(along >= 0 && along < side, along * side + x)
  );
};

/** The children that decide the ground of a parent column. */
const groundOf = (cells: readonly Cell[], level: number) => {
  const wet = cells.filter(isWet);
  if (wet.length >= 2 || wet.some(turnsThrough)) return { pick: wet, wet, flags: 0 };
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
  for (const skin of ['surface', 'lip', 'soil', 'rock'] as const) {
    out[skin][at] = mostCommon(pick.map((cell) => cell.from[skin][cell.at]!));
  }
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

/** The order of a finest column, which a tile carries up by the child that covers the most. */
const rankOf = ({ from, at }: Cell, level: number): number =>
  level > 1 ? from.rank[at]! : DITHER[(Math.floor(at / from.side) & 3) * 4 + (at & 3)]!;

const reduceCover = (cells: readonly Cell[], level: number, out: Columns, at: number): number => {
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
    const most = Math.max(...covered.map((cell) => cell.from.cover[cell.at]!));
    const leading = covered.filter((cell) => cell.from.cover[cell.at] === most);
    // Which of equals leads must not depend on their ranks, or low ranks would pile up.
    const pick = (Math.imul(at + 1, 0x9e3779b1) ^ Math.imul(level, 0x85ebca6b)) >>> 16;
    out.rank[at] = rankOf(leading[pick % leading.length]!, level);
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
      drift = Math.max(drift, reduceCover(cells, level, columns, at));
    }
  }
  return { columns, drift };
};

/**
 * Lamps in one parent column stand as one, at the least of them, whatever order they come in.
 * Two children both carry a lamp that reaches into both.
 */
export const mergeLights = (lights: readonly Light[], cell: number): Light[] => {
  const merged = new Map<string, Light>();
  for (const light of [...lights].sort((a, b) => a.x - b.x || a.z - b.z || a.y - b.y)) {
    const key = `${Math.floor(light.x / cell)},${Math.floor(light.z / cell)}`;
    if (!merged.has(key)) merged.set(key, light);
  }
  return [...merged.values()];
};

/**
 * The covered spans a parent mesh draws. A small share shows by its rank, and a level shows only
 * where the level below showed, so that a lone tree vanishes once and does not move.
 */
export const shownColumns = (columns: Columns): Columns => {
  const shown = { ...columns, cover: Uint8Array.from(columns.cover) };
  for (let at = 0; at < shown.cover.length; at += 1) {
    const share = shown.cover[at]!;
    if (share === 0 || share >= ALWAYS_SHOWN) continue;
    if (share * DITHER.length <= (columns.rank[at]! + 0.5) * 255) shown.cover[at] = 0;
  }
  return shown;
};
