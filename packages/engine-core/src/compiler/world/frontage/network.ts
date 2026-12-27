/**
 * The street network of a zone, grown in bounded steps with stable ties.
 * 1. Plazas are stamped first, so streets start at their borders.
 * 2. The main path (highest rank, tie ID) runs through the plazas and leaves them both ways,
 *    led by the ground, as far as the frontage in demand asks.
 * 3. Paths with `from`/`to` follow, each after the paths it names.
 * 4. Every other path opens one stretch where it is worth most, then `links` join whatever is
 *    still unconnected.
 * 5. While lots are missing, `grow` adds the best next stretch: one that opens a place for the
 *    house that found none before any other, then the one opening the most street front for
 *    houses still wanted, less its own price in blocks. `retreat` takes the last one back and
 *    never tries its ends again.
 * 6. `close` joins the zone's share of dead ends to another street.
 */
import { endsFrom, straightCells, type Ground } from './growth';
import {
  unchangedAlong,
  createPlaces,
  housesOf,
  spaced,
  type Claims,
  type Opening,
  type Places,
} from './places';
import { seatSquare, sidesOf, squareFace, streetGround } from './squares';
import {
  CARDINALS,
  RANK_ORDER,
  compareText,
  coverAt,
  crossOffsets,
  fail,
  gridIndex,
  headingOf,
  inGrid,
  sideOf,
} from './grid';
import {
  createRouterWorkspace,
  distanceFrom,
  routeTerrain,
  overlong,
  routeSegment,
  type RouteEnds,
  stampPlaza,
  stampStreet,
  type RouterWorkspace,
} from './router';
import {
  findMainComponent,
  findSite,
  placePlazas,
  plazaBorderCell,
  type MainComp,
  type PlacedPlaza,
} from './topology';
import type {
  Bounds2,
  Cardinal,
  Cell2,
  FrontageError,
  FrontageInput,
  PathInput,
  PathRank,
  StreetClass,
  UsableGrid,
  WalkCell,
} from './types';

/** Routes compared before one stretch is chosen, and the most searched for them. */
const COMPARED = 3;
const SEARCHED = 4 * COMPARED;
/** Cells of a target tried when two streets or plazas are joined. */
const JOIN_TRIES = 8;

export interface Street {
  /** The path, or `link:a:b`; several stretches may share one. */
  readonly pathId: string;
  /** The path whose class the street takes; a link has none of its own. */
  readonly classPathId: string;
  readonly rank: PathRank;
  readonly street: StreetClass;
  readonly width: number;
  readonly line: readonly WalkCell[];
  /** The pieces the router laid; their cells are the street's cells. */
  readonly pieces: readonly (readonly WalkCell[])[];
  /** Grown for demand or a branch: it ends where its frontage does. */
  readonly open: boolean;
}
/** What the lots ask of the streets, in cells. */
export interface Demand {
  /** Frontage along one side of a street that every requested house takes, gaps included. */
  readonly length: number;
  /** The narrowest house across the street, and the shallowest behind it. */
  readonly front: number;
  readonly depth: number;
}
export interface Network {
  readonly shore: Int32Array;
  readonly plazas: readonly PlacedPlaza[];
  readonly streets: readonly Street[];
  readonly mainId: string | null;
  /** The stretches the author wrote; the others were grown off them. */
  readonly authored: readonly Street[];
}

/** A lot that stands: whose it is and the ground it takes. */
interface Standing {
  readonly sourceId: string;
  readonly bounds: Bounds2;
  readonly footprintBounds: Bounds2;
  /** None for a lot afloat. */
  readonly entryNormal?: Cardinal;
}
interface Grown {
  readonly key: string;
  /** The houses this stretch was counted for. */
  readonly opened: readonly Opening[];
}
interface Ctx {
  readonly terrain: ReturnType<typeof routeTerrain>;
  readonly input: FrontageInput;
  readonly demand: Demand;
  readonly comp: MainComp;
  readonly placed: readonly PlacedPlaza[];
  readonly paths: readonly PathInput[];
  ws: RouterWorkspace;
  ground: Ground;
  readonly places: Places;
  claims: Claims;
  previous?: { path: PathInput; claims: Claims; scores: Map<string, Worth> };
  /** Ground of lots that no street grown from now on may take. */
  reserved: readonly Bounds2[];
  /** Routes found before, by path and ends; dropped where a new street comes near. */
  readonly routes: Map<string, Tried>;
  readonly streets: Street[];
  readonly grown: Grown[];
  readonly banned: Set<string>;
  readonly spent: { routes: number; expansions: number };
  readonly spacing: number;
  readonly cutFill: number;
}

const unusable = (pathId: string): FrontageError =>
  fail('invalid_input', 'unusable', { pathId }).error;
const span = (a: Cell2, b: Cell2) => Math.abs(a.x - b.x) + Math.abs(a.z - b.z);
const reachOfZone = ({ comp }: Ctx) => comp.maxX - comp.minX + comp.maxZ - comp.minZ;

/** Writes `value` to the cells of `b` that lie in the grid. */
const mark = (grid: UsableGrid, mask: Uint8Array, b: Bounds2, value: number): void => {
  const [x0, x1] = [Math.max(b.minX, grid.minX), Math.min(b.maxX, grid.minX + grid.sizeX - 1)];
  const last = Math.min(b.maxZ, grid.minZ + grid.sizeZ - 1);
  for (let z = Math.max(b.minZ, grid.minZ); z <= last && x0 <= x1; z += 1)
    mask.fill(value, gridIndex(grid, x0, z), gridIndex(grid, x1, z) + 1);
};

const hold = (ctx: Ctx, b: Bounds2): void => mark(ctx.input.grid, ctx.claims.held, b, 1);

/** The ground with no way over `boxes`. */
const barred = (grid: UsableGrid, boxes: readonly Bounds2[]): UsableGrid => {
  if (boxes.length === 0) return grid;
  const usable = Uint8Array.from(grid.usable);
  for (const box of boxes) mark(grid, usable, box, 0);
  return { ...grid, usable };
};

/** Takes the ground of counted houses, and counts them as found. */
const take = (ctx: Ctx, opened: readonly Opening[]): void => {
  const wanted = ctx.claims.wanted.slice();
  for (const { house, at } of opened) {
    wanted[house]! -= 1;
    hold(ctx, at);
  }
  ctx.claims = { ...ctx.claims, wanted };
};

/** The streets as held ground, with every house still wanted. */
const unclaimed = (ctx: Ctx): Claims => ({
  held: ctx.ws.pubState.map((state) => (state === 0 ? 0 : 1)),
  wanted: ctx.places.houses.map((house) => house.count),
});

/** Claims as the lots that stand have them, so a stretch is worth what is missing. */
const claimLots = (ctx: Ctx, standing: readonly Standing[], unplaced?: string): void => {
  const index = new Map(
    ctx.places.houses.flatMap((house, n) => house.requestIds.map((id) => [id, n] as const)),
  );
  ctx.claims = { ...unclaimed(ctx), missing: index.get(unplaced ?? '') };
  for (const { sourceId, bounds, footprintBounds, entryNormal } of standing) {
    const n = index.get(sourceId);
    if (n === undefined) continue;
    take(ctx, [{ house: n, at: bounds }]);
    if (entryNormal) hold(ctx, spaced(footprintBounds, ctx.places.houses[n]!.gap, entryNormal));
  }
};

/** What the streets and plazas count for, before any lot is taken. */
const recount = (ctx: Ctx): void => {
  ctx.claims = unclaimed(ctx);
  for (const { opened } of ctx.grown) take(ctx, opened);
  const main = ctx.paths.find((path) => path.rank === 'central') ?? ctx.paths[0];
  if (!main) return;
  const face = squareFace(main.street);
  for (const { id, bounds, fronted } of ctx.placed) {
    take(ctx, fronted);
    for (const { line } of sidesOf(bounds)) take(ctx, ctx.places.open(ctx.claims, line, face, id));
  }
};

/** A fresh workspace with the plazas and every kept stretch stamped. */
const restamp = (ctx: Ctx): void => {
  const bends = ctx.paths.map((path) => path.street.bend);
  const margin = Math.max(0, ...ctx.paths.map((path) => sideOf(path.street)));
  const grid = barred(streetGround(ctx.input.grid, ctx.placed, margin), ctx.reserved);
  ctx.spent.routes += ctx.ws.spent.routes;
  ctx.spent.expansions += ctx.ws.spent.expansions;
  ctx.ws = createRouterWorkspace(
    grid,
    ctx.cutFill,
    ctx.spacing,
    Math.max(1, ...bends),
    ctx.terrain,
  );
  for (const pl of ctx.placed) stampPlaza(ctx.ws, pl.bounds, pl.y);
  for (const s of ctx.streets) for (const piece of s.pieces) stampStreet(ctx.ws, piece, s.width);
  ctx.ground = { ...ctx.ground, ws: ctx.ws };
  ctx.routes.clear();
  ctx.previous = undefined;
  recount(ctx);
};

interface Tried {
  readonly cells: readonly WalkCell[];
  readonly bounds: Bounds2;
}

const boundsOf = (cells: readonly Cell2[], margin: number): Bounds2 => ({
  minX: Math.min(...cells.map((c) => c.x)) - margin,
  minZ: Math.min(...cells.map((c) => c.z)) - margin,
  maxX: Math.max(...cells.map((c) => c.x)) + margin,
  maxZ: Math.max(...cells.map((c) => c.z)) + margin,
});

/** Drops the routes a street laid within `near` may have changed. */
const forget = (ctx: Ctx, near: Bounds2): void => {
  for (const [key, { bounds: b }] of ctx.routes) {
    const apart = b.minX > near.maxX || b.maxX < near.minX;
    if (!apart && b.minZ <= near.maxZ && b.maxZ >= near.minZ) ctx.routes.delete(key);
  }
};

/** Keeps routed pieces as one street; false on unusable ground. */
const keep = (
  ctx: Ctx,
  id: string,
  path: PathInput,
  line: readonly WalkCell[],
  pieces: readonly (readonly WalkCell[])[],
  open = false,
  key = '',
): boolean => {
  if (!pieces.every((piece) => stampStreet(ctx.ws, piece, path.street.width))) return false;
  const { id: classPathId, rank, street } = path;
  ctx.streets.push({
    pathId: id,
    classPathId,
    rank,
    street,
    width: street.width,
    line,
    pieces,
    open,
  });
  for (const i of ctx.ws.opened) ctx.claims.held[i] = 1;
  ctx.claims = { ...ctx.claims };
  const opened = ctx.places.open(ctx.claims, line, street, id);
  ctx.grown.push({ key, opened });
  take(ctx, opened);
  forget(ctx, boundsOf(line, street.width + ctx.spacing));
  return true;
};

/** The cells a street or a plaza can be joined at. */
const cellsOf = (ctx: Ctx, id: string): readonly WalkCell[] => {
  const pl = ctx.placed.find((plaza) => plaza.id === id);
  if (!pl) return ctx.streets.filter((s) => s.pathId === id).flatMap((s) => s.line);
  const { minX, maxX, minZ, maxZ } = pl.bounds;
  const out: WalkCell[] = [];
  for (let x = minX; x <= maxX; x += 1) out.push({ x, z: minZ, y: pl.y }, { x, z: maxZ, y: pl.y });
  for (let z = minZ + 1; z < maxZ; z += 1)
    out.push({ x: minX, z, y: pl.y }, { x: maxX, z, y: pl.y });
  return out;
};

/** Where a street leads to: the middle of a square, or any cell of a street. */
const endsAt = (ctx: Ctx, id: string): readonly WalkCell[] => {
  const pl = ctx.placed.find((plaza) => plaza.id === id);
  return pl ? [{ ...pl.center, y: pl.y }] : cellsOf(ctx, id);
};

/** Where a stretch may start: along the streets one house front apart, and at the plazas. */
const stations = (ctx: Ctx, street: StreetClass): WalkCell[] => {
  const out = new Map<number, WalkCell>();
  const add = (cell: WalkCell) => out.set(gridIndex(ctx.ws.grid, cell.x, cell.z), cell);
  for (const s of ctx.streets) {
    const step = Math.max(ctx.demand.front, s.width);
    for (let i = 0; i < s.line.length; i += step) add(s.line[i]!);
    add(s.line[s.line.length - 1]!);
  }
  for (const pl of ctx.placed) {
    for (const dir of CARDINALS)
      add({ ...plazaBorderCell(ctx.ws, pl, dir, street.width), y: pl.y });
  }
  return [...out.values()];
};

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
const freshPart = (
  ctx: Ctx,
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
  const widest = Math.max(...ctx.paths.map((path) => path.street.width));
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

/** Whether a cell `shore` cells off the water is on the bank the class seeks. */
const beside = (shore: number, { shoreWish }: StreetClass): boolean =>
  shoreWish > 0 && Math.abs(shore - shoreWish) <= 1;

interface Worth {
  /** It opens a place for the house that found none. */
  readonly met: boolean;
  /** Houses the stretch opens. */
  readonly lots: number;
  /** Their street front, less the price of the stretch, in blocks. */
  readonly value: number;
}

/** The street front the opened houses take, the room beside them included. */
const frontOf = (ctx: Ctx, opened: readonly Opening[]): number =>
  opened.reduce((sum, { house }) => {
    const { span, gap } = ctx.places.houses[house]!;
    return sum + span + gap;
  }, 0);

/**
 * What a street along `cells` is worth: the front of the houses it opens, less its length, turns,
 * climb and the deck it lays over water, each in blocks.
 */
const worthOf = (ctx: Ctx, path: PathInput, cells: readonly (Cell2 & { y?: number })[]): Worth => {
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
    const piers = Math.max(0, grid.waterLevelTicks[on]! + 1 - grid.heightTicks[on]!) / 2;
    const deck = grid.water[on] !== 0 ? 1 + piers : 0;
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
    const distance = span(from, cell);
    let i = places.length;
    while (i > 0 && span(from, places[i - 1]!) > distance) i -= 1;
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

const sameCell = (a: Cell2, b: Cell2): boolean => a.x === b.x && a.z === b.z;

/** The street cells one step along a centre line from `at`, each once. */
const besideOnStreets = (ctx: Ctx, at: Cell2): readonly WalkCell[] => {
  const out = new Map<number, WalkCell>();
  for (const { line } of ctx.streets) {
    const here = line.findIndex((c) => sameCell(c, at));
    if (here < 0) continue;
    for (const c of [line[here - 1], line[here + 1]])
      if (c) out.set(gridIndex(ctx.ws.grid, c.x, c.z), c);
  }
  return [...out.values()];
};

/**
 * The heights the streets climb through to reach `at`: the longest way back before a landing,
 * over every joint behind it. One flight is as much as matters.
 */
const climbTo = (ctx: Ctx, at: WalkCell, { flight, landing: [landing] }: StreetClass): number[] => {
  let most: number[] = [];
  const back = (way: readonly WalkCell[], level: number): void => {
    if (level >= landing || most.length >= flight) return;
    const head = way[way.length - 1]!;
    for (const c of besideOnStreets(ctx, head)) {
      if (way.some((passed) => sameCell(passed, c))) continue;
      const climbs = c.y !== head.y;
      if (climbs && way.length > most.length)
        most = [c, ...way.slice(1).reverse()].map((cell) => cell.y);
      back([...way, c], climbs ? 0 : level + 1);
    }
  };
  back([at], 0);
  return most;
};

/** The new street of a route between two cells, remembered until a street comes near. */
const tried = (ctx: Ctx, path: PathInput, from: WalkCell, to: Cell2): readonly WalkCell[] => {
  const key = `${path.id} ${from.x},${from.z}>${to.x},${to.z}`;
  const known = ctx.routes.get(key);
  if (known) return known.cells;
  // A grown stretch goes no further round than it reaches; so a way that is not there is not
  // sought across the whole zone.
  const lead = climbTo(ctx, from, path.street);
  const ends = { startY: from.y, lead, detour: lengthFor(ctx, path) };
  const r = routeSegment(ctx.ws, path.id, from, to, path.street, ends);
  const cells = r.ok ? freshPart(ctx, path.street, r.cells) : [];
  ctx.routes.set(key, { cells, bounds: boundsOf(r.ok ? r.cells : [from, to], 0) });
  return cells;
};

/** Only straight-line worth is reusable. Admission, order and actual routes still
 * depend on the current public cells, free places, bans and other starts. */
const scoresFor = (ctx: Ctx, path: PathInput) => {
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
  ctx: Ctx,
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
    const places = closest(free, from);
    const to = [...endsFrom(ctx.ground, from, length, street), ...places];
    return to.flatMap((end) => {
      const key = `${from.x},${from.z}>${end.x},${end.z}`;
      if (ctx.banned.has(key) || span(from, end) < street.bend) return [];
      if (facing && !facing(from, end)) return [];
      // A free place can also be a contour end. Keep both ranks and count both trials.
      const worth = score(key, from, end);
      if (useless(worth, end)) return [];
      return [{ key, from, to: end, ...worth, near: span(from, root) }];
    });
  });
};

/** Where a street may head: free places for the missing house, else for any still wanted. */
const placesFor = ({ places, claims }: Ctx, street: StreetClass): Cell2[] => {
  const only = claims.wanted.map((count, n) => (n === claims.missing ? count : 0));
  const own = places.fronts({ ...claims, wanted: only }, street);
  return own.length > 0 ? own : places.fronts(claims, street);
};

/**
 * The stretch from one of `starts` that is worth most. Straight lines rank the ends; only the best
 * ranked are routed. A stretch that opens no house counts only as a way to a place for one, and
 * `declared` streets are laid whatever they open.
 */
const bestStretch = (
  ctx: Ctx,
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

/**
 * How far one stretch reaches: far enough to carry all the frontage asked on both its sides, else
 * the whole zone. What it is worth keeps it no longer than the houses it opens.
 */
const lengthFor = (ctx: Ctx, path: PathInput): number => {
  const whole = reachOfZone(ctx);
  if (ctx.demand.length === 0) return whole;
  const need = Math.ceil(ctx.demand.length / 2);
  return Math.min(whole, Math.max(need, 2 * path.street.bend, ctx.demand.front));
};

/** One line from the first plaza's far side through every plaza centre, or null. */
const chainPlazas = (ctx: Ctx, path: PathInput): WalkCell[] | null => {
  const along = (p: PlacedPlaza) => (ctx.comp.majorX ? p.center.x : p.center.z);
  const plazas = ctx.placed.slice().sort((a, b) => along(a) - along(b) || compareText(a.id, b.id));
  const out: WalkCell[] = [];
  for (let i = 0; i + 1 < plazas.length; i += 1) {
    const [from, to] = [plazas[i]!, plazas[i + 1]!];
    const ends = { startY: from.y, goalY: to.y, behind: [out] };
    const r = routeSegment(ctx.ws, path.id, from.center, to.center, path.street, ends);
    if (!r.ok) return null;
    for (let k = out.length > 0 ? 1 : 0; k < r.cells.length; k += 1) out.push(r.cells[k]!);
  }
  return out;
};

/**
 * The main path: through the plazas, then out of the first and of the last, or out of the middle
 * of the land both ways. Its two legs are one line.
 */
const layMain = (ctx: Ctx, path: PathInput): FrontageError | null => {
  const { street } = path;
  const noRoom = fail('no_frontage', 'no_room_for_width', {
    pathId: path.id,
    required: street.width,
  }).error;
  const length = lengthFor(ctx, path);
  const chain = ctx.placed.length > 1 ? chainPlazas(ctx, path) : null;
  if (chain && !keep(ctx, path.id, path, chain, [chain])) return unusable(path.id);
  const { comp, ws } = ctx;
  let starts: WalkCell[];
  if (ctx.placed.length === 0) {
    const mean = { x: comp.meanX, z: comp.meanZ };
    // Where the streets start, the whole width keeps the class's distance from water.
    const inner = street.shoreLimit + crossOffsets(street.width).hi;
    const usable = ws.grid.usable.map((free, i) => (ws.shore[i]! > inner ? free : 0));
    // A zone with a bank starts on it; one without starts in the middle of its land.
    const bank = usable.map((free, i) => (beside(ws.shore[i]!, street) ? free : 0));
    const start = (mask: Uint8Array) =>
      findSite({ ...ws.grid, usable: mask }, comp, [1, 1], mean, ws.maxCutFill, [], 0);
    const site = start(bank) ?? start(usable);
    if (!site) return noRoom;
    starts = [{ ...site.center, y: site.y }];
  } else {
    starts = ctx.placed.flatMap((pl) =>
      CARDINALS.map((dir) => ({ ...plazaBorderCell(ws, pl, dir, street.width), y: pl.y })),
    );
  }
  const first = bestStretch(ctx, path, starts, length, true);
  if (!first && !chain) return noRoom;
  if (!first) return null;
  if (!keep(ctx, path.id, path, first.cells, [first.cells], true, first.key))
    return unusable(path.id);
  // The second leg leaves the other way, so the street runs through.
  const out = { x: first.to.x - first.from.x, z: first.to.z - first.from.z };
  const opposite = (from: Cell2, to: Cell2) =>
    (to.x - from.x) * out.x + (to.z - from.z) * out.z < 0;
  const others = ctx.placed.length === 0 ? [first.from] : starts;
  const second = bestStretch(ctx, path, others, length, true, opposite);
  if (second) keep(ctx, path.id, path, second.cells, [second.cells], true, second.key);
  return null;
};

/** The ends of a route from one laid cell to another, with the climbs it joins. */
const joining = (ctx: Ctx, street: StreetClass, a: WalkCell, b: WalkCell): RouteEnds => ({
  startY: a.y,
  goalY: b.y,
  lead: climbTo(ctx, a, street),
  tail: climbTo(ctx, b, street).reverse(),
});

/** Joins two streets or plazas at their closest cells, else at the next ones along the target. */
const routeBetween = (
  ctx: Ctx,
  id: string,
  path: PathInput,
  from: readonly WalkCell[],
  to: readonly WalkCell[],
): FrontageError | null => {
  let error = fail('invalid_input', 'empty_link', { pathId: id }).error;
  if (from.length === 0) return error;
  const joins = to.map((b) => {
    const a = from.reduce((best, c) => (span(c, b) < span(best, b) ? c : best));
    return { a, b };
  });
  const tried: WalkCell[] = [];
  for (const { a, b } of joins.sort((p, q) => span(p.a, p.b) - span(q.a, q.b))) {
    if (tried.length === JOIN_TRIES) break;
    if (tried.some((t) => span(t, b) < ctx.spacing)) continue;
    tried.push(b);
    const ends = joining(ctx, path.street, a, b);
    const r = routeSegment(ctx.ws, id, a, b, path.street, ends);
    if (r.ok) return keep(ctx, id, path, r.cells, [r.cells]) ? null : unusable(id);
    error = r.error;
  }
  return error;
};

/** Joins the two named ends; a path with one end leads from it as a stretch of its own. */
const layExplicit = (ctx: Ctx, path: PathInput): FrontageError | null => {
  if (path.from && path.to) {
    return routeBetween(ctx, path.id, path, endsAt(ctx, path.from), endsAt(ctx, path.to));
  }
  const line = cellsOf(ctx, (path.from ?? path.to)!);
  const best = bestStretch(ctx, path, line, lengthFor(ctx, path), true);
  if (!best) return fail('no_frontage', 'no_room_for_branch', { pathId: path.id }).error;
  return keep(ctx, path.id, path, best.cells, [best.cells], true) ? null : unusable(path.id);
};

const connected = (ws: RouterWorkspace, from: readonly WalkCell[], to: readonly WalkCell[]) => {
  const { grid, pubState, pubHeight } = ws;
  const goal = new Set(to.map((c) => gridIndex(grid, c.x, c.z)));
  const seen = new Set(from.map((c) => gridIndex(grid, c.x, c.z)));
  const q = [...seen];
  for (let h = 0; h < q.length; h += 1) {
    const i = q[h]!;
    if (goal.has(i)) return true;
    for (const d of CARDINALS) {
      const x = grid.minX + (i % grid.sizeX) + d.dx;
      const z = grid.minZ + Math.floor(i / grid.sizeX) + d.dz;
      if (!inGrid(grid, x, z)) continue;
      const n = gridIndex(grid, x, z);
      if (seen.has(n) || pubState[n] === 0 || Math.abs(pubHeight[n]! - pubHeight[i]!) > 1) continue;
      seen.add(n);
      q.push(n);
    }
  }
  return false;
};

/** `links`, and a plaza the solver placed, are joined even when the demand is already met. */
const applyLinks = (ctx: Ctx, main: PathInput | undefined): FrontageError | null => {
  const pairs = new Map<string, readonly [string, string]>();
  const add = (a: string, refs: readonly string[] = []) => {
    for (const b of refs) {
      if (a === b) continue;
      const pair = compareText(a, b) < 0 ? ([a, b] as const) : ([b, a] as const);
      pairs.set(pair.join('\0'), pair);
    }
  };
  for (const pl of ctx.placed) {
    add(pl.id, pl.links);
    if (pl.auto && main) add(pl.id, [main.id]);
  }
  for (const path of ctx.paths) add(path.id, path.links);
  for (const key of [...pairs.keys()].sort(compareText)) {
    const [a, b] = pairs.get(key)!;
    if (connected(ctx.ws, cellsOf(ctx, a), cellsOf(ctx, b))) continue;
    const named = ctx.paths.filter((path) => path.id === a || path.id === b);
    const path = named.sort((x, y) => RANK_ORDER[x.rank] - RANK_ORDER[y.rank])[0] ?? main;
    // A street between two squares needs a class, and only a path states one.
    if (!path) return fail('invalid_input', 'link_without_path', { pathId: a }).error;
    const ends = [endsAt(ctx, a), endsAt(ctx, b)] as const;
    const err = routeBetween(ctx, `link:${a}:${b}`, path, ...ends);
    if (err) return err;
  }
  return null;
};

const layDeclared = (ctx: Ctx, main: PathInput): FrontageError | null => {
  const mainErr = main.from || main.to ? layExplicit(ctx, main) : layMain(ctx, main);
  if (mainErr) return mainErr;
  const pend = ctx.paths.filter((p) => p.id !== main.id && (p.from || p.to));
  const laid = (ref: string) =>
    ctx.placed.some((pl) => pl.id === ref) || ctx.streets.some((s) => s.pathId === ref);
  while (pend.length > 0) {
    const i = pend.findIndex((p) => [p.from, p.to].every((r) => !r || laid(r)));
    if (i < 0) return fail('invalid_input', 'cyclic_ref', { pathId: pend[0]!.id }).error;
    const err = layExplicit(ctx, pend.splice(i, 1)[0]!);
    if (err) return err;
  }
  const branches = ctx.paths.filter((p) => p.id !== main.id && !p.from && !p.to);
  for (const path of branches) {
    const length = lengthFor(ctx, path);
    const best = bestStretch(ctx, path, stations(ctx, path.street), length, true);
    if (!best) return fail('no_frontage', 'no_room_for_branch', { pathId: path.id }).error;
    if (!keep(ctx, path.id, path, best.cells, [best.cells], true, best.key))
      return unusable(path.id);
  }
  return applyLinks(ctx, main);
};

const validateNet = (
  input: FrontageInput,
  plazas: readonly { id: string; links?: readonly string[] }[],
  paths: readonly PathInput[],
) => {
  const ids = new Set<string>();
  for (const pl of plazas) {
    if (ids.has(pl.id)) return fail('invalid_input', 'duplicate_plaza', { pathId: pl.id }).error;
    ids.add(pl.id);
  }
  for (const pa of paths) {
    if (ids.has(pa.id)) return fail('invalid_input', 'duplicate_path', { pathId: pa.id }).error;
    ids.add(pa.id);
    if (input.zone.scale === 'small' && pa.rank === 'central') {
      return fail('rank_scale', 'central_forbidden_in_small', { pathId: pa.id }).error;
    }
    if (pa.rank === 'central' && plazas.length === 0) {
      return fail('central_hub', 'central_requires_plaza', { pathId: pa.id }).error;
    }
  }
  for (const el of [...plazas, ...paths]) {
    const refs = [...(el.links ?? []), 'from' in el ? el.from : null, 'to' in el ? el.to : null];
    if (refs.some((r) => r && !ids.has(r)))
      return fail('invalid_input', 'unknown_ref', { pathId: el.id }).error;
  }
  return null;
};

export interface Builder {
  readonly network: () => Network;
  readonly spent: () => { routes: number; expansions: number; stretches: number };
  /** One more stretch of `front`'s path, or of the lowest rank; false when none gains. */
  readonly grow: (
    front: string | undefined,
    standing: readonly Standing[],
    unplaced?: string,
  ) => boolean;
  /**
   * Bars streets grown from now on from the ground of these lots, and from the bands beside their
   * houses.
   */
  readonly reserve: (lots: readonly Standing[]) => void;
  /** Takes the last grown stretch back for good; false when there is none left to take. */
  readonly retreat: () => boolean;
  /** Joins the zone's share of dead ends to other streets; returns how to undo it. */
  readonly close: () => (() => void) | undefined;
}

/** Builds the declared network of a zone; `clear` are the cells kept between parallel streets. */
export const solveNetwork = (
  input: FrontageInput,
  demand: Demand,
  cutFill: number,
): { ok: true; builder: Builder } | { ok: false; error: FrontageError } => {
  const plazasIn = (input.plazas ?? []).slice().sort((a, b) => compareText(a.id, b.id));
  const paths = input.paths.slice().sort((a, b) => compareText(a.id, b.id));
  const bad = validateNet(input, plazasIn, paths);
  if (bad) return { ok: false, error: bad };
  const reqW = Math.max(1, ...paths.map((p) => p.street.width));
  const comp = findMainComponent(input.grid, reqW, cutFill);
  if (!comp) return fail('no_frontage', 'no_room_for_width', { required: reqW });
  // The main path is the highest rank; `paths` is in ID order, which breaks ties.
  const byRank = paths.slice().sort((a, b) => RANK_ORDER[a.rank] - RANK_ORDER[b.rank]);
  const main = byRank[0];
  const cover = coverAt(input.zone.cover, 0);
  const houses = housesOf(input.placements ?? [], reqW, input.walkWidth ?? 0, cover);
  // Streets side by side keep their bands and setbacks, and room for a house if any is asked.
  const sides = Math.max(0, ...paths.map((p) => sideOf(p.street) + p.street.setback[0]));
  const spacing = 2 * sides + (demand.length > 0 ? demand.depth : 0);
  const places = createPlaces(input.grid, houses);
  const terrain = routeTerrain(input.grid, Math.max(1, ...paths.map((p) => p.street.bend)));
  const zone = { grid: input.grid, places, main, paths, cutFill, spacing, terrain };
  const plazaRes = placePlazas(input.grid, comp, plazasIn, cutFill, (site, placed) =>
    seatSquare(zone, site, placed),
  );
  if (!plazaRes.ok) return plazaRes;
  // The civic plaza leads: the network is rooted in it, and the density distance starts there.
  const lead = (plaza: PlacedPlaza) => Number(plaza.id === input.zone.civic);
  const placed = plazaRes.placed.slice().sort((a, b) => lead(b) - lead(a));
  const ws = createRouterWorkspace(input.grid, cutFill, spacing, 1, terrain);
  const ctx: Ctx = {
    terrain,
    input,
    demand,
    comp,
    placed,
    paths,
    ws,
    ground: { ws, comp, contours: new Map() },
    claims: { wanted: [], held: new Uint8Array(0) },
    streets: [],
    grown: [],
    places,
    routes: new Map(),
    reserved: [],
    banned: new Set<string>(),
    spent: { routes: 0, expansions: 0 },
    spacing,
    cutFill,
  };
  restamp(ctx);
  const err = main ? layDeclared(ctx, main) : applyLinks(ctx, undefined);
  if (err) return { ok: false, error: err };
  const declared = ctx.streets.length;

  const grow: Builder['grow'] = (front, standing, unplaced) => {
    claimLots(ctx, standing, unplaced);
    const named = paths.find((path) => path.id === front);
    const lowest = byRank[byRank.length - 1];
    const path = named ?? lowest;
    if (!path) return false;
    const length = lengthFor(ctx, path);
    const best = bestStretch(ctx, path, stations(ctx, path.street), length, false);
    return best !== null && keep(ctx, path.id, path, best.cells, [best.cells], true, best.key);
  };
  const reserve = (lots: readonly Standing[]): void => {
    if (lots.length === 0) return;
    const margin = Math.max(0, ...paths.map((path) => sideOf(path.street)));
    ctx.reserved = lots.flatMap(({ bounds, footprintBounds: f }) => {
      const beside = { minX: f.minX - margin, minZ: f.minZ - margin };
      return [bounds, { ...beside, maxX: f.maxX + margin, maxZ: f.maxZ + margin }];
    });
    restamp(ctx);
  };
  const retreat = (): boolean => {
    if (ctx.streets.length <= declared) return false;
    ctx.streets.pop();
    const { key } = ctx.grown.pop()!;
    if (ctx.banned.has(key)) return false;
    ctx.banned.add(key);
    restamp(ctx);
    return true;
  };
  const close: Builder['close'] = () => {
    const before = ctx.streets.length;
    closeLoops(ctx);
    if (ctx.streets.length === before) return undefined;
    return () => {
      ctx.streets.length = before;
      ctx.grown.length = before;
      restamp(ctx);
    };
  };
  const network = (): Network => ({
    shore: terrain.shore,
    plazas: placed,
    streets: ctx.streets.slice(),
    mainId: main?.id ?? null,
    authored: ctx.streets.slice(0, declared),
  });
  const spent = () => ({
    routes: ctx.spent.routes + ctx.ws.spent.routes,
    expansions: ctx.spent.expansions + ctx.ws.spent.expansions,
    stretches: ctx.streets.length,
  });
  return { ok: true, builder: { network, spent, grow, reserve, retreat, close } };
};

/** Cardinal walking distance over public ground from the first cell of the first street. */
const walkDistance = (ws: RouterWorkspace, from: Cell2): Int32Array => {
  const { grid, pubState, pubHeight } = ws;
  const out = new Int32Array(pubState.length).fill(-1);
  const queue = [gridIndex(grid, from.x, from.z)];
  out[queue[0]!] = 0;
  for (let head = 0; head < queue.length; head += 1) {
    const i = queue[head]!;
    for (const { dx, dz } of CARDINALS) {
      const x = grid.minX + (i % grid.sizeX) + dx;
      const z = grid.minZ + Math.floor(i / grid.sizeX) + dz;
      if (!inGrid(grid, x, z)) continue;
      const n = gridIndex(grid, x, z);
      if (out[n]! >= 0 || pubState[n] === 0 || Math.abs(pubHeight[n]! - pubHeight[i]!) > 1)
        continue;
      out[n] = out[i]! + 1;
      queue.push(n);
    }
  }
  return out;
};

/**
 * A dead end joins the street where the join is worth most for the length it takes. The share
 * of dead ends joined is the zone's, and so is none.
 */
const closeLoops = (ctx: Ctx): void => {
  const first = ctx.streets[0];
  if (!first || ctx.input.zone.loops === 0) return;
  const { grid } = ctx.ws;
  const onOther = (cell: Cell2, own: Street) => {
    const reach = crossOffsets(own.width).hi + 1;
    return (
      ctx.streets.some((s) => s !== own && s.line.some((c) => span(c, cell) <= reach)) ||
      ctx.placed.some(
        ({ bounds: b }) =>
          cell.x >= b.minX - 1 &&
          cell.x <= b.maxX + 1 &&
          cell.z >= b.minZ - 1 &&
          cell.z <= b.maxZ + 1,
      )
    );
  };
  const dead = ctx.streets.flatMap((s) => {
    const tips = [s.line[0]!, s.line[s.line.length - 1]!];
    return tips.filter((tip) => !onOther(tip, s)).map((tip) => ({ tip, s }));
  });
  let wanted = Math.round(ctx.input.zone.loops * dead.length);
  for (const { tip, s } of dead) {
    if (wanted === 0) return;
    const path = ctx.paths.find((p) => p.id === s.classPathId)!;
    const far = walkDistance(ctx.ws, tip);
    const reach = lengthFor(ctx, path);
    // A join is worth the frontage it opens and the way round it shortens.
    const targets = ctx.streets
      .filter((other) => other !== s)
      .flatMap((other) => other.line)
      .flatMap((cell) => {
        const length = span(tip, cell);
        if (length > reach || length <= ctx.spacing) return [];
        const saved = far[gridIndex(grid, cell.x, cell.z)]! - length;
        const opened = ctx.places.open(ctx.claims, straightCells(tip, cell), path.street, path.id);
        const gain = frontOf(ctx, opened);
        const worth = gain + Math.max(0, saved);
        return worth > 0 ? [{ cell, rate: worth / length, length }] : [];
      })
      .sort((a, b) => b.rate - a.rate || a.length - b.length);
    for (const { cell } of targets.slice(0, JOIN_TRIES)) {
      const ends = { ...joining(ctx, path.street, tip, cell), detour: reach };
      const r = routeSegment(ctx.ws, path.id, tip, cell, path.street, ends);
      const cells = r.ok ? freshPart(ctx, path.street, r.cells) : [];
      if (cells.length <= path.street.bend || !keep(ctx, path.id, path, cells, [cells])) continue;
      wanted -= 1;
      break;
    }
  }
};
