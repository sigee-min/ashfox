/**
 * The columns of a parent from the columns of its four children: two by two columns become one.
 * Water and roadside paving win by share, a narrow stream stays connected, ground heights are the upper
 * median, and what stands over the ground keeps its spans with the share of each.
 */
import { createColumns } from './columns';
import { combine, FULL } from './spans';
import { COLUMN_FLAG, NO_WATER } from './types';
import type { ChildTile, Columns, Light } from './types';

const { paved, bridge, empty, way } = COLUMN_FLAG;

/** One child column seen from the parent: its columns and its index in them. */
interface Cell {
  readonly from: Columns;
  readonly at: number;
}

const median = (values: number[]): number => values.sort((a, b) => a - b)[values.length >> 1]!;

const mostCommon = (values: readonly number[]): number => {
  let best = values[0]!;
  let count = 0;
  for (const value of values) {
    let found = 0;
    for (const other of values) if (other === value) found += 1;
    if (found * 2 > values.length) return value;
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

/** Where kinds meet in one column the sea wins over a lake, and a lake over a stream. */
const bodyOf = (wet: readonly Cell[]): Cell[] => {
  const kind = Math.max(...wet.map(({ from, at }) => from.waterKind[at]!));
  return wet.filter(({ from, at }) => from.waterKind[at] === kind);
};

/** The children that decide the ground of a parent column. */
const groundOf = (cells: readonly Cell[]) => {
  const ways = flagged(cells, way);
  if (ways.length) return { pick: ways, wet: [], flags: paved | way };
  const wet = cells.filter(isWet);
  if (wet.length >= 2 || wet.some(turnsThrough)) {
    // The column is one body's: its kind, its height and its bed come from that body's cells.
    const body = bodyOf(wet);
    return { pick: body, wet: body, flags: 0 };
  }
  const dry = cells.filter((cell) => !wet.includes(cell));
  const pick = dry.length > 0 ? dry : [...cells];
  const streets = flagged(pick, paved);
  if (streets.length < 2) return { pick, wet: [], flags: 0 };
  return { pick: streets, wet: [], flags: paved };
};

const reduceGround = (cells: readonly Cell[], out: Columns, at: number): number => {
  const { pick, wet, flags } = groundOf(cells);
  const ground = median(pick.map((cell) => cell.from.ground[cell.at]!));
  out.ground[at] = ground;
  for (const skin of ['surface', 'lip', 'soil', 'rock'] as const) {
    out[skin][at] = mostCommon(pick.map((cell) => cell.from[skin][cell.at]!));
  }
  out.flags[at] = flags;
  if (wet.length > 0) {
    out.water[at] = Math.max(...wet.map((cell) => cell.from.water[cell.at]!));
    out.waterKind[at] = Math.max(...wet.map((cell) => cell.from.waterKind[cell.at]!));
  }
  return Math.max(...cells.map((cell) => Math.abs(cell.from.ground[cell.at]! - ground)));
};

/** A deck stays a deck; a bridge is not thinned by the water beside it. */
const reduceDeck = (decks: readonly Cell[], out: Columns, at: number): void => {
  const base = Math.min(...decks.map((cell) => cell.from.base[cell.at]!));
  const top = median(decks.map((cell) => cell.from.top[cell.at]!));
  out.flags[at] = out.flags[at]! | bridge;
  out.cover[at] = FULL;
  out.base[at] = base;
  out.top[at] = top;
  out.roof[at] = mostCommon(decks.map((cell) => cell.from.roof[cell.at]!));
  out.wall[at] = mostCommon(decks.map((cell) => cell.from.wall[cell.at]!));
  out.spans[at] = [{ low: base, high: top, share: FULL }];
};

/** Spans, and the estimate of their height; answers how far that moved any child's. */
const reduceCover = (cells: readonly Cell[], out: Columns, at: number): number => {
  const covered = cells.filter(({ from, at: index }) => from.cover[index]! > 0);
  if (covered.length === 0) return 0;
  const decks = flagged(covered, bridge);
  if (decks.length) reduceDeck(decks, out, at);
  else {
    const stacks = covered.map(({ from, at: index }) => from.spans[index]!);
    out.spans[at] = combine(stacks, 4);
    const sum = covered.reduce((all, cell) => all + cell.from.cover[cell.at]!, 0);
    out.cover[at] = Math.round(sum / 4);
    out.top[at] = median(covered.map((cell) => cell.from.top[cell.at]!));
  }
  return Math.max(...covered.map((cell) => Math.abs(cell.from.top[cell.at]! - out.top[at]!)));
};

/** A mixed column may move a straight edge half a column. Keep the two boundary
 * intervals on either side of the lane aligned. A gap, bend or tile seam without
 * both neighbours, a change of grade or a competing deck needs finer coverage.
 * Only reduce exact children here: another rounding could erase a separating gap.
 */
const wayEdge = (cells: readonly Cell[], half: number): number => {
  const path = flagged(cells, way | bridge);
  if (!path.length) return 0;
  const { from, at } = path[0]!;
  const deck = from.flags[at]! & bridge;
  const heights = deck ? from.top : from.ground;
  if (path.some((c) => (from.flags[c.at]! & bridge) !== deck || heights[c.at] !== heights[at]))
    return -1;
  if (path.length === 4) return 0;
  if (path.length !== 2 || cells.length !== 4) return -1;
  const side = from.side;
  const start = cells[0]!.at;
  const x = start % side;
  if (x === 0 || x === side - 2 || start < side || start >= side * (side - 2)) return -1;
  const along = path[1]!.at - at;
  if (along !== 1 && along !== side) return -1;
  const across = along === 1 ? side : 1;
  const step = at === start ? across : -across;
  const on = (i: number) => Boolean(from.flags[i]! & (way | bridge));
  for (const i of [at, at + along]) {
    if (on(i + 2 * step) || on(i + 3 * step)) return -1;
  }
  for (const i of [at - along, at + 2 * along]) {
    if (on(i + step) && !on(i)) return -1;
  }
  return half;
};

interface Reduced {
  readonly wayEdgeErrorBlocks: number;
  readonly columns: Columns;
  /** Largest height the step moved anything, in ticks. */
  readonly drift: number;
}

/** `children` row by row, `(0,0) (1,0) (0,1) (1,1)`. */
export const reduceColumns = (children: readonly ChildTile[], level: number): Reduced => {
  const side = children[0]!.columns.side;
  let wayEdgeErrorBlocks = children.some((c) => c.wayEdgeErrorBlocks !== 0) ? -1 : 0;
  const half = side / 2;
  const columns = createColumns(side, 0);
  let drift = 0;
  for (let z = 0; z < side; z += 1) {
    for (let x = 0; x < side; x += 1) {
      const from = children[Math.floor(z / half) * 2 + Math.floor(x / half)]!.columns;
      const at = z * side + x;
      const first = (z % half) * 2 * side + (x % half) * 2;
      const cells = [first, first + 1, first + side, first + side + 1]
        .filter((index) => !(from.flags[index]! & empty))
        .map((index) => ({ from, at: index }));
      if (cells.length === 0) {
        columns.flags[at] = empty;
        columns.water[at] = NO_WATER;
        continue;
      }
      if (wayEdgeErrorBlocks >= 0) {
        const edge = wayEdge(cells, 2 ** (level - 1));
        wayEdgeErrorBlocks = edge < 0 ? -1 : Math.max(edge, wayEdgeErrorBlocks);
      }
      drift = Math.max(drift, reduceGround(cells, columns, at));
      drift = Math.max(drift, reduceCover(cells, columns, at));
    }
  }
  return { columns, drift, wayEdgeErrorBlocks };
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
