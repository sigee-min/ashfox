/**
 * Candidate street stretch proposal, scoring, straight-line score cache, trimming, and ranking.
 */
import { groundLine } from '../support';
import { boundsOf, compareText, distanceFrom, gridIndex, headingOf, manhattan } from './grid';
import { endsFrom, straightCells } from './growth';
import { beside, climbTo, frontOf, lengthFor, type NetworkCtx, type Worth } from './networkState';
import { unchangedAlong } from './places';
import { overlong } from './routeProfile';
import { routeSegment } from './router';
import type { Cell2, PathInput, StreetClass, UsableGrid, WalkCell } from './types';

/** Routes compared before one stretch is chosen, and the most searched for them. */
const COMPARED = 3;
const SEARCHED = 4 * COMPARED;

interface Stretch {
  readonly key: string;
  readonly from: WalkCell;
  readonly to: Cell2;
  readonly cells: readonly WalkCell[];
}
/**
 * What of a route is a new street: from the last cell of another line or of a plaza before it
 * takes new ground to the first after it; nothing when it runs along a street on the way, or
 * when the climbs it joins would pass the flight.
 */
export const freshPart = (
  ctx: NetworkCtx,
  street: StreetClass,
  cells: readonly WalkCell[],
): readonly WalkCell[] => {
  const { grid, pubState } = ctx.ws;
  const fresh = cells.map((c) => pubState[gridIndex(grid, c.x, c.z)] === 0);
  const first = fresh.indexOf(true);
  if (first < 0) return [];
  const held = new Set(ctx.streets.flatMap((s) => s.line.map((c) => gridIndex(grid, c.x, c.z))));
  const joins = (c: WalkCell) => {
    const i = gridIndex(grid, c.x, c.z);
    return held.has(i) || pubState[i] === 2;
  };
  let from = first;
  while (from > 0 && !joins(cells[--from]!));
  let to = fresh.lastIndexOf(true);
  while (to + 1 < cells.length && !joins(cells[++to]!));
  const part = cells.slice(from, to + 1);
  // Crossing a street takes its width; a longer run along one is that street again.
  const widest = Math.max(...ctx.paths.map((path) => path.street.profile.widest));
  let run = 0;
  for (const c of part) {
    run = pubState[gridIndex(grid, c.x, c.z)] === 1 ? run + 1 : 0;
    if (run > widest) return [];
  }
  const through = [
    ...climbTo(ctx, part[0]!, street),
    ...part.map((c) => c.y),
    ...climbTo(ctx, part[part.length - 1]!, street).reverse(),
  ];
  return overlong(through, street.flight, street.landing[0]) < 0 ? part : [];
};
/**
 * What a street along `cells` is worth: the front of the houses it opens, less its length, turns,
 * climb and the deck it lays over water, each in blocks.
 */
const worthOf = (
  ctx: NetworkCtx,
  path: PathInput,
  cells: readonly (Cell2 & { y?: number })[],
): Worth => {
  const { street } = path;
  const { grid } = ctx.input;
  const opened = ctx.places.open(ctx.claims, cells, street, path.id);
  let price = 0;
  for (let i = 1; i < cells.length; i += 1) {
    const [a, b] = [cells[i - 1]!, cells[i]!];
    const bent = i > 1 && headingOf(cells[i - 2]!, a) !== headingOf(a, b);
    const climb = Math.abs((b.y ?? 0) - (a.y ?? 0)) / (2 * street.grade);
    // A deck is a block of building over the way itself, and its piers reach the bed.
    const on = gridIndex(grid, b.x, b.z);
    const deck =
      grid.water[on] !== 0
        ? 1 + Math.max(0, groundLine(grid, on) + 1 - grid.heightTicks[on]!) / 2
        : 0;
    // The bank at the wished distance is what the class seeks: length there is a gain, not a price.
    const length =
      (a.x === b.x
        ? Math.abs(b.z - a.z)
        : a.z === b.z
          ? Math.abs(b.x - a.x)
          : Math.hypot(b.x - a.x, b.z - a.z)) * (beside(ctx.ws.shore[on]!, street) ? -1 : 1);
    price += length + (bent ? street.turnCost / 2 : 0) + climb + deck;
  }
  const met = opened.some(({ house }) => house === ctx.claims.missing);
  return { met, lots: opened.length, value: frontOf(ctx, opened) - price };
};
/**
 * A stretch that opens the missing house before any that does not, then one that opens a house
 * before one that opens none, then the worthier.
 */
const worthier = (a: Worth, b: Worth): number =>
  Number(b.met) - Number(a.met) || Number(b.lots > 0) - Number(a.lots > 0) || b.value - a.value;
/** Stable first COMPARED by distance, including ties in the order fronts were found. */
const closest = (free: readonly Cell2[], from: Cell2): Cell2[] => {
  const places: Cell2[] = [];
  for (const cell of free) {
    const distance = manhattan(from, cell);
    let i = places.length;
    while (i > 0 && manhattan(from, places[i - 1]!) > distance) i -= 1;
    if (i === COMPARED) continue;
    places.splice(i, 0, cell);
    if (places.length > COMPARED) places.pop();
  }
  return places;
};
/** Distance to the current free sites. Rebuild when either the claims or the
 * requested house changes, before comparing any starts or destinations. */
const distanceToSites = (grid: UsableGrid, free: readonly Cell2[]) => {
  if (!free.length) return () => Infinity;
  const sites = new Uint8Array(grid.usable.length);
  for (const { x, z } of free) sites[gridIndex(grid, x, z)] = 1;
  const distance = distanceFrom(grid, sites);
  return ({ x, z }: Cell2) => distance[gridIndex(grid, x, z)]!;
};
/** The new street of a route between two cells, remembered until a street comes near. */
const tried = (
  ctx: NetworkCtx,
  path: PathInput,
  from: WalkCell,
  to: Cell2,
): readonly WalkCell[] => {
  const key = `${path.id} ${from.x},${from.z}>${to.x},${to.z}`;
  const known = ctx.routes.get(key);
  if (known) return known.cells;
  // A grown stretch goes no further round than it reaches; so a way that is not there is not
  // sought across the whole zone.
  const lead = climbTo(ctx, from, path.street);
  const ends = { startY: from.y, lead, detour: lengthFor(ctx, path) };
  const r = routeSegment(ctx.ws, path.id, from, to, path.street, ends);
  const cells = r.ok ? freshPart(ctx, path.street, r.cells) : [];
  ctx.routes.set(key, { cells, bounds: boundsOf(r.ok ? r.cells : [from, to]) });
  return cells;
};
/** Only straight-line worth is reusable. Admission, order and actual routes still
 * depend on the current public cells, free places, bans and other starts. */
const scoresFor = (ctx: NetworkCtx, path: PathInput) => {
  const { previous, claims } = ctx;
  const scores = new Map<string, Worth>();
  // If neither round can run out of a changed house type, the same openings
  // win in the same order. A new or exhausted type can change every later choice.
  let reusable = Infinity;
  if (previous?.path === path && previous.claims.missing === claims.missing) {
    claims.wanted.forEach((count, i) => {
      const before = previous.claims.wanted[i]!;
      if (count !== before) reusable = Math.min(reusable, before - 1, count);
    });
  } else reusable = -1;
  const unchanged =
    reusable >= 0 &&
    unchangedAlong(
      ctx.input.grid,
      ctx.places.houses,
      path.street,
      previous!.claims.held,
      claims.held,
    );
  ctx.previous = { path, scores, claims: { ...claims, held: claims.held.slice() } };
  return (key: string, from: WalkCell, end: Cell2) => {
    const id = key + '/' + from.y;
    const known = scores.get(id);
    if (known) return known;
    const old = unchanged && previous!.scores.get(id);
    const worth =
      old && old.lots <= reusable && unchanged(from, end)
        ? old
        : worthOf(ctx, path, straightCells(from, end));
    scores.set(id, worth);
    return worth;
  };
};
/** The ends worth routing from `starts`, each with what a straight line to it would be worth. */
const endsOf = (
  ctx: NetworkCtx,
  path: PathInput,
  starts: readonly WalkCell[],
  length: number,
  free: readonly Cell2[],
  useless: (worth: Worth, end: Cell2) => boolean,
  facing?: (from: Cell2, to: Cell2) => boolean,
) => {
  const { street } = path;
  const root = ctx.placed[0]?.center ?? { x: ctx.comp.meanX, z: ctx.comp.meanZ };
  const score = scoresFor(ctx, path);
  return starts.flatMap((from) => {
    const to = [...endsFrom(ctx.ground, from, length, street), ...closest(free, from)];
    return to.flatMap((end) => {
      const key = `${from.x},${from.z}>${end.x},${end.z}`;
      if (ctx.banned.has(key) || manhattan(from, end) < street.bend) return [];
      if (facing && !facing(from, end)) return [];
      // A free place can also be a contour end. Keep both ranks and count both trials.
      const worth = score(key, from, end);
      if (useless(worth, end)) return [];
      return [{ key, from, to: end, ...worth, near: manhattan(from, root) }];
    });
  });
};
/** Where a street may head: free places for the missing house, else for any still wanted. */
const placesFor = ({ places, claims }: NetworkCtx, street: StreetClass): Cell2[] => {
  if (claims.missing === undefined) return places.fronts(claims, street);
  const only = claims.wanted.map((count, n) => (n === claims.missing ? count : 0));
  const own = places.fronts({ ...claims, wanted: only }, street);
  return own.length > 0 ? own : places.fronts(claims, street);
};
/**
 * The stretch from one of `starts` that is worth most. Straight lines rank the ends; only the best
 * ranked are routed. A stretch that opens no house counts only as a way to a place for one, and
 * `declared` streets are laid whatever they open.
 */
export const bestStretch = (
  ctx: NetworkCtx,
  path: PathInput,
  starts: readonly WalkCell[],
  length: number,
  declared: boolean,
  facing?: (from: Cell2, to: Cell2) => boolean,
): Stretch | null => {
  const { street } = path;
  const free = placesFor(ctx, street);
  const nearest = declared ? undefined : distanceToSites(ctx.input.grid, free);
  const gap = nearest ? Math.min(...starts.map(nearest)) : 0;
  // A way that opens no house counts only as a way to a place for one, unless it is declared.
  const useless = (worth: Worth, end: Cell2) =>
    worth.lots === 0 && nearest !== undefined && nearest(end) >= gap;
  const ends = endsOf(ctx, path, starts, length, free, useless, facing);
  ends.sort((a, b) => worthier(a, b) || a.near - b.near || compareText(a.key, b.key));
  let best: (Stretch & Worth) | null = null;
  let compared = 0;
  let searched = 0;
  for (const { key, from, to } of ends) {
    if (compared === COMPARED || (best && searched >= SEARCHED)) break;
    searched += 1;
    const cells = tried(ctx, path, from, to);
    if (cells.length <= street.bend) continue;
    const worth = worthOf(ctx, path, cells);
    if (useless(worth, cells[cells.length - 1]!)) continue;
    compared += 1;
    if (!best || worthier(worth, best) < 0) best = { key, from, to, cells, ...worth };
  }
  return best;
};
