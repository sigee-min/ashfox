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
  const reach = crossOffsets(s.width).hi + 1;
  const joined = (c: Cell2) =>
    net.plazas.some(({ bounds }) => within(bounds, c, 1)) ||
    others.some((o) => o.line.some((n) => apart(n, c) <= reach));
  // The frontage of a lot stays, with the cells its walks arrive on, whichever stretch it names.
  const fronts = lots.flatMap((lot) => lot.front);
  const own = lots.filter((lot) => lot.frontPathId === s.pathId);
  const used = s.line.map(
    (c) =>
      joined(c) ||
      fronts.some((front) => apart(front, c) <= reach) ||
      own.some((lot) => alongside(lot, c, s)),
  );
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

/** The network with its open stretches cut back, and its squares. */
export const endStreets = (
  input: FrontageInput,
  built: Assembly,
  net: Network,
  lots: readonly SolvedLot[],
  held: HeldWalks,
): { net: Network; squares: StreetSquare[] } => {
  const walked = lots.filter((lot): lot is TakenLot => lot.support !== 'water');
  const shore = shoreDistance(input.grid);
  const streets = net.streets.flatMap((s) => cut(input, shore, net, walked, s) ?? []);
  const cutNet = { ...net, streets };
  return { net: cutNet, squares: squaresOf(input, built, shore, cutNet, lots, held) };
};
