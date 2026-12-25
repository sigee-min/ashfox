/**
 * How streets end, once the lots stand: an open stretch stops behind its last house or junction
 * in the square its class states, and a junction of enough arms and rank becomes a square.
 */
import type { HeldWalks } from '../access';
import { meetingsOf, type Assembly } from './assemble';
import {
  CARDINALS,
  RANK_ORDER,
  crossOffsets,
  forEachStreetCell,
  gridIndex,
  headingOf,
  inGrid,
  isLandCell,
  lieOf,
  plazaBoundsOf,
  sideOf,
  stableId,
} from './grid';
import type { SolvedLot, TakenLot } from './lots';
import type { Network, Street } from './network';
import { shoreDistance, tooNear } from './router';
import type { Bounds2, Cell2, FrontageInput, StreetSquare, WalkCell } from './types';

const overlaps = (a: Bounds2, b: Bounds2): boolean =>
  a.minX <= b.maxX && a.maxX >= b.minX && a.minZ <= b.maxZ && a.maxZ >= b.minZ;
const within = (b: Bounds2, c: Cell2, margin: number): boolean =>
  c.x >= b.minX - margin &&
  c.x <= b.maxX + margin &&
  c.z >= b.minZ - margin &&
  c.z <= b.maxZ + margin;

const apart = (a: Cell2, b: Cell2): number => Math.abs(a.x - b.x) + Math.abs(a.z - b.z);

/** Whether a lot stands along the line cell `c` of a street, on either side. */
const alongside = (lot: TakenLot, c: Cell2, s: Street): boolean => {
  const b = lot.bounds;
  const reach = crossOffsets(s.width).hi + sideOf(s.street) + s.street.setback[1] + 1;
  const dx = Math.max(b.minX - c.x, c.x - b.maxX);
  const dz = Math.max(b.minZ - c.z, c.z - b.maxZ);
  return Math.min(dx, dz) <= 0 && Math.max(dx, dz) <= reach;
};

/** Whether a house stands on the line cell `c` of `s`: the frontage of a lot, or a lot beside it. */
const housed = (lots: readonly TakenLot[], s: Street): ((c: Cell2) => boolean) => {
  // The frontage of a lot stays, with the cells its walks arrive on, whichever stretch it names.
  const reach = crossOffsets(s.width).hi + 1;
  const fronts = lots.flatMap((lot) => lot.front);
  const own = lots.filter((lot) => lot.frontPathId === s.pathId);
  return (c) =>
    fronts.some((front) => apart(front, c) <= reach) || own.some((lot) => alongside(lot, c, s));
};

/** Whether a square or another stretch is joined to the line cell `c` of `s`. */
const joinedTo = (net: Network, s: Street): ((c: Cell2) => boolean) => {
  const reach = crossOffsets(s.width).hi + 1;
  const others = net.streets.filter((other) => other !== s);
  return (c) =>
    net.plazas.some(({ bounds }) => within(bounds, c, 1)) ||
    others.some((o) => o.line.some((n) => apart(n, c) <= reach));
};

/**
 * Cuts each open stretch behind the last cell a house or another street needs, on the side where
 * it ends in nothing; half the end square stays beyond it. No end stays out on a crossing that
 * leads nowhere. A stretch of which nothing is left goes, unless it is all its path has.
 */
const cut = (
  input: FrontageInput,
  shore: Int32Array,
  net: Network,
  lots: readonly TakenLot[],
  s: Street,
): Street | null => {
  if (!s.open) return s;
  const { grid } = input;
  const others = net.streets.filter((other) => other !== s);
  const [joined, stood] = [joinedTo(net, s), housed(lots, s)];
  const used = s.line.map((c) => joined(c) || stood(c));
  const first = used.indexOf(true);
  const last = used.lastIndexOf(true);
  if (first < 0) return s;
  const margin = Math.ceil(Math.max(...s.street.end) / 2);
  let from = Math.max(0, first - margin);
  let to = Math.min(s.line.length - 1, last + margin);
  const loose = (i: number, next: number) => {
    const c = s.line[i]!;
    const lie = lieOf(headingOf(c, s.line[next]!));
    return grid.water[gridIndex(grid, c.x, c.z)] !== 0 || tooNear(grid, shore, s.street, c, lie);
  };
  // Another line or a plaza may hold the end; nothing else keeps it out there.
  const held = (i: number) => {
    const c = s.line[i]!;
    return (
      net.plazas.some(({ bounds }) => within(bounds, c, 0)) ||
      others.some((o) => o.line.some((n) => apart(n, c) === 0))
    );
  };
  while (to > from && loose(to, to - 1) && !held(to)) to -= 1;
  while (from < to && loose(from, from + 1) && !held(from)) from += 1;
  const line = s.line.slice(from, to + 1);
  if (line.length > 1) return { ...s, line, pieces: [line] };
  return others.some((o) => o.pathId === s.pathId) ? null : s;
};

/**
 * What is left of a stretch without one of its sections between two houses or junctions, for each
 * that is longer than an end square at both ends and between them.
 */
const withoutSection = (net: Network, lots: readonly TakenLot[], s: Street): Street[][] => {
  const [joined, stood] = [joinedTo(net, s), housed(lots, s)];
  const margin = Math.ceil(Math.max(...s.street.end) / 2);
  const at = s.line.flatMap((c, i) => (joined(c) || stood(c) ? [i] : []));
  return at.slice(1).flatMap((to, k) => {
    const from = at[k]!;
    if (to - from <= 4 * margin) return [];
    const ends = [s.line.slice(0, from + margin + 1), s.line.slice(to - margin)];
    return [ends.map((line) => ({ ...s, line, pieces: [line] }))];
  });
};

/**
 * Whether cell (x, z) can be ground of a square level with `centre`: street there already, or dry
 * land within cut or fill and as far from water as the class keeps. No street beside it may stand
 * more than a step off.
 */
const paveable = (
  input: FrontageInput,
  built: Assembly,
  shore: Int32Array,
  centre: WalkCell,
  shoreLimit: number,
  { x, z }: Cell2,
): boolean => {
  const { grid } = input;
  if (!inGrid(grid, x, z)) return false;
  const i = gridIndex(grid, x, z);
  const paved = built.publicMap.get(i);
  const level = paved
    ? Math.abs(paved.y - centre.y) <= 1
    : isLandCell(grid, i) &&
      shore[i]! > shoreLimit &&
      Math.abs(grid.heightTicks[i]! - centre.y) <= input.maxCutFill;
  return (
    level &&
    CARDINALS.every(({ dx, dz }) => {
      if (!inGrid(grid, x + dx, z + dz)) return true;
      const beside = built.publicMap.get(gridIndex(grid, x + dx, z + dz));
      return !beside || Math.abs(beside.y - centre.y) <= 1;
    })
  );
};

/** A square of `size` round `centre`, if its ground can be paved and it is clear of the lots. */
const squareAt = (
  input: FrontageInput,
  built: Assembly,
  shore: Int32Array,
  taken: readonly Bounds2[],
  centre: WalkCell,
  size: readonly [number, number],
  shoreLimit: number,
): Bounds2 | null => {
  const bounds = plazaBoundsOf(centre, size);
  if (taken.some((other) => overlaps(bounds, other))) return null;
  for (let z = bounds.minZ; z <= bounds.maxZ; z += 1) {
    for (let x = bounds.minX; x <= bounds.maxX; x += 1) {
      if (!paveable(input, built, shore, centre, shoreLimit, { x, z })) return null;
    }
  }
  return bounds;
};

/** The squares at the dead ends and the great junctions of the cut streets. */
const squaresOf = (
  input: FrontageInput,
  built: Assembly,
  shore: Int32Array,
  net: Network,
  lots: readonly SolvedLot[],
  held: HeldWalks,
): StreetSquare[] => {
  // A square takes no lot and no cell of a walk or of a frontage. A street is paved outwards from
  // its line, so the line cells that pave a frontage stay out of it too.
  const fronts = lots.flatMap((lot) => ('front' in lot ? lot.front : []));
  const onFront = new Set(fronts.map(({ x, z }) => gridIndex(input.grid, x, z)));
  const abreast: Cell2[] = [];
  for (const s of net.streets) {
    const { lo, hi } = crossOffsets(s.width);
    forEachStreetCell(s.line, lo, hi, (x, z, at) => {
      if (inGrid(input.grid, x, z) && onFront.has(gridIndex(input.grid, x, z))) abreast.push(at);
    });
  }
  const taken: Bounds2[] = [
    ...lots.map((lot) => lot.bounds),
    ...net.plazas.map((p) => p.bounds),
    ...[...held.values(), ...fronts, ...abreast].map(({ x, z }) => {
      return { minX: x, maxX: x, minZ: z, maxZ: z };
    }),
  ];
  const out: StreetSquare[] = [];
  const add = (
    s: Street,
    kind: StreetSquare['kind'],
    centre: WalkCell,
    size: readonly [number, number],
  ) => {
    const bounds = squareAt(input, built, shore, taken, centre, size, s.street.shoreLimit);
    if (!bounds) return;
    taken.push(bounds);
    const id = stableId(`square-${kind}`, input.seed, s.pathId, centre);
    out.push({ id, pathId: s.pathId, kind, bounds, y: centre.y });
  };
  const meetings = meetingsOf(input.grid, net.streets);
  for (const meeting of meetings.values()) {
    const ranked = meeting.streets.slice().sort((a, b) => RANK_ORDER[a.rank] - RANK_ORDER[b.rank]);
    const s = ranked[0]!;
    const rule = s.street.junction;
    if (!rule || meeting.headings.size < rule.arms) continue;
    if (RANK_ORDER[s.rank] <= RANK_ORDER[rule.rank]) add(s, 'junction', meeting, rule.size);
  }
  for (const s of net.streets) {
    for (const tip of [s.line[0]!, s.line[s.line.length - 1]!]) {
      const here = meetings.get(gridIndex(input.grid, tip.x, tip.z));
      const reach = crossOffsets(s.width).hi + 1;
      const free = !net.streets.some(
        (o) =>
          o !== s && o.line.some((n) => Math.abs(n.x - tip.x) + Math.abs(n.z - tip.z) <= reach),
      );
      if (here && here.headings.size === 1 && free) add(s, 'end', tip, s.street.end);
    }
  }
  return out;
};

/** The grid cells of `b`. */
const cellsOf = (grid: FrontageInput['grid'], b: Bounds2): number[] => {
  const out: number[] = [];
  for (let z = b.minZ; z <= b.maxZ; z += 1)
    for (let x = b.minX; x <= b.maxX; x += 1)
      if (inGrid(grid, x, z)) out.push(gridIndex(grid, x, z));
  return out;
};

/** How many separate pieces the heights of `cells` are, walked a half step at a time. */
const partsOf = (grid: FrontageInput['grid'], cells: ReadonlyMap<number, number>): number => {
  const seen = new Set<number>();
  const step = (from: number, x: number, z: number): number[] => {
    if (!inGrid(grid, x, z)) return [];
    const n = gridIndex(grid, x, z);
    const next = cells.get(n);
    if (next === undefined || seen.has(n) || Math.abs(cells.get(from)! - next) > 1) return [];
    seen.add(n);
    return [n];
  };
  let found = 0;
  for (const first of cells.keys()) {
    if (seen.has(first)) continue;
    found += 1;
    const queue = [first];
    seen.add(first);
    for (const i of queue) {
      const x = grid.minX + (i % grid.sizeX);
      const z = grid.minZ + Math.floor(i / grid.sizeX);
      for (const { dx, dz } of CARDINALS) queue.push(...step(i, x + dx, z + dz));
    }
  }
  return found;
};

/** Counts the separate pieces the streets and squares of a network are. */
const pieceCounter = ({ grid }: FrontageInput) => {
  // The cells of a stretch, read once: index and height in turn.
  const known = new Map<Street, number[]>();
  const pavedBy = (s: Street): number[] => {
    let cells = known.get(s);
    if (cells) return cells;
    const out: number[] = [];
    const { lo, hi } = crossOffsets(s.width);
    for (const piece of s.pieces)
      forEachStreetCell(piece, lo, hi, (x, z, at) => {
        if (inGrid(grid, x, z)) out.push(gridIndex(grid, x, z), at.y);
      });
    known.set(s, out);
    return out;
  };
  return (net: Network): number => {
    const cells = new Map<number, number>();
    const pave = (i: number, y: number) => {
      if (!cells.has(i)) cells.set(i, y);
    };
    for (const { bounds, y } of net.plazas) for (const i of cellsOf(grid, bounds)) pave(i, y);
    for (const s of net.streets) {
      const paved = pavedBy(s);
      for (let k = 0; k < paved.length; k += 2) pave(paved[k]!, paved[k + 1]!);
    }
    return partsOf(grid, cells);
  };
};

/**
 * The network without what no lot stands on and no street or square needs to be reached: whole
 * open stretches, then middle sections of them, then the ends. A ring stays only where houses
 * stand on it. A path keeps a stretch, and nothing that goes may part the network.
 */
const needed = (input: FrontageInput, net: Network, lots: readonly TakenLot[]): Network => {
  const pieces = pieceCounter(input);
  const shore = shoreDistance(input.grid);
  let kept = net;
  let count = pieces(kept);
  const take = (s: Street, left: readonly Street[]): boolean => {
    const streets = kept.streets.flatMap((other) => (other === s ? left : other));
    if (!streets.some((other) => other.pathId === s.pathId)) return false;
    const parts = pieces({ ...kept, streets });
    if (parts > count) return false;
    [kept, count] = [{ ...kept, streets }, parts];
    return true;
  };
  const bare = (s: Street) => !s.line.some(housed(lots, s));
  const lighten = (s: Street): boolean =>
    s.open &&
    ((bare(s) && take(s, [])) || withoutSection(kept, lots, s).some((left) => take(s, left)));
  // Newest first; what leaned on a stretch may be bare once it is gone.
  for (let again = true; again;) {
    again = false;
    for (const s of kept.streets.slice().reverse()) again = lighten(s) || again;
  }
  for (const s of kept.streets) {
    const short = cut(input, shore, kept, lots, s);
    if (short !== s) take(s, short ? [short] : []);
  }
  return kept;
};

/** The network with its open stretches cut back, and its squares. */
export const endStreets = (
  input: FrontageInput,
  built: Assembly,
  net: Network,
  lots: readonly SolvedLot[],
  held: HeldWalks,
): { net: Network; squares: StreetSquare[] } => {
  const walked = lots.filter((lot): lot is TakenLot => lot.support !== 'water');
  const cutNet = needed(input, net, walked);
  const shore = shoreDistance(input.grid);
  return { net: cutNet, squares: squaresOf(input, built, shore, cutNet, lots, held) };
};
