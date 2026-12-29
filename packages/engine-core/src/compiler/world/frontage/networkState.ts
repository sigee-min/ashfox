/**
 * Street network state, claim accounting, workspace stamping, and street-topology queries.
 */
import {
  CARDINALS,
  crossOffsets,
  fillBounds,
  gridIndex,
  inBounds,
  manhattan,
  overlaps,
  sideOf,
} from './grid';
import type { Ground } from './growth';
import { spaced, type Claims, type Opening, type Places } from './places';
import type { RouteEnds } from './routeProfile';
import {
  createRouterWorkspace,
  stampPlaza,
  stampStreet,
  type RouteTerrain,
  type RouterWorkspace,
} from './routerState';
import { sidesOf, squareFace, streetGround } from './squares';
import { plazaBorderCell, type MainComp, type PlacedPlaza } from './topology';
import type {
  Bounds2,
  Cardinal,
  Cell2,
  FrontageInput,
  PathInput,
  PathRank,
  StreetClass,
  UsableGrid,
  WalkCell,
} from './types';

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
export interface Standing {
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
interface Tried {
  readonly cells: readonly WalkCell[];
  readonly bounds: Bounds2;
}
export interface Worth {
  /** It opens a place for the house that found none. */
  readonly met: boolean;
  /** Houses the stretch opens. */
  readonly lots: number;
  /** Their street front, less the price of the stretch, in blocks. */
  readonly value: number;
}
export interface NetworkCtx {
  readonly terrain: RouteTerrain;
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

/** Whether a cell `shore` cells off the water is on the bank the class seeks. */
export const beside = (shore: number, { shoreWish }: StreetClass): boolean =>
  shoreWish > 0 && Math.abs(shore - shoreWish) <= 1;
/** The street front the opened houses take, the room beside them included. */
export const frontOf = (ctx: NetworkCtx, opened: readonly Opening[]): number =>
  opened.reduce((sum, { house }) => {
    const { span, gap } = ctx.places.houses[house]!;
    return sum + span + gap;
  }, 0);
/**
 * How far one stretch reaches: far enough to carry all the frontage asked on both its sides, else
 * the whole zone. What it is worth keeps it no longer than the houses it opens.
 */
export const lengthFor = (ctx: NetworkCtx, path: PathInput): number => {
  const whole = ctx.comp.maxX - ctx.comp.minX + ctx.comp.maxZ - ctx.comp.minZ;
  if (ctx.demand.length === 0) return whole;
  const need = Math.ceil(ctx.demand.length / 2);
  return Math.min(whole, Math.max(need, 2 * path.street.bend, ctx.demand.front));
};
const hold = (ctx: NetworkCtx, b: Bounds2): void =>
  fillBounds(ctx.input.grid, ctx.claims.held, b, 1);
/** The ground with no way over `boxes`. */
const barred = (grid: UsableGrid, boxes: readonly Bounds2[]): UsableGrid => {
  if (boxes.length === 0) return grid;
  const usable = Uint8Array.from(grid.usable);
  for (const box of boxes) fillBounds(grid, usable, box, 0);
  return { ...grid, usable };
};
/** Takes the ground of counted houses, and counts them as found. */
const take = (ctx: NetworkCtx, opened: readonly Opening[]): void => {
  const wanted = ctx.claims.wanted.slice();
  for (const { house, at } of opened) {
    wanted[house]! -= 1;
    hold(ctx, at);
  }
  ctx.claims = { ...ctx.claims, wanted };
};
/** The streets as held ground, with every house still wanted. */
const unclaimed = (ctx: NetworkCtx): Claims => ({
  held: ctx.ws.pubState.map((state) => (state === 0 ? 0 : 1)),
  wanted: ctx.places.houses.map((house) => house.count),
});
/** Claims as the lots that stand have them, so a stretch is worth what is missing. */
export const claimLots = (
  ctx: NetworkCtx,
  standing: readonly Standing[],
  unplaced?: string,
): void => {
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
const recount = (ctx: NetworkCtx): void => {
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
const buildWorkspace = (
  ctx: Pick<
    NetworkCtx,
    'input' | 'placed' | 'paths' | 'streets' | 'reserved' | 'cutFill' | 'spacing' | 'terrain'
  >,
): RouterWorkspace => {
  const bend = Math.max(1, ...ctx.paths.map((path) => path.street.bend));
  const margin = Math.max(0, ...ctx.paths.map((path) => sideOf(path.street)));
  const grid = barred(streetGround(ctx.input.grid, ctx.placed, margin), ctx.reserved);
  const ws = createRouterWorkspace(grid, ctx.cutFill, ctx.spacing, bend, ctx.terrain);
  for (const pl of ctx.placed) stampPlaza(ws, pl.bounds, pl.y);
  for (const s of ctx.streets) stampStreet(ws, s.line, s.width);
  return ws;
};
export const createNetworkCtx = (
  base: Pick<
    NetworkCtx,
    'terrain' | 'input' | 'demand' | 'comp' | 'placed' | 'paths' | 'places' | 'spacing' | 'cutFill'
  >,
): NetworkCtx => {
  const ws = buildWorkspace({ ...base, streets: [], reserved: [] });
  const ctx: NetworkCtx = {
    ...base,
    ws,
    ground: { ws, comp: base.comp, contours: new Map() },
    claims: { wanted: [], held: new Uint8Array(0) },
    streets: [],
    grown: [],
    routes: new Map(),
    reserved: [],
    banned: new Set<string>(),
    spent: { routes: 0, expansions: 0 },
  };
  recount(ctx);
  return ctx;
};
/** A fresh workspace with the plazas and every kept stretch stamped. */
export const restamp = (ctx: NetworkCtx): void => {
  ctx.spent.routes += ctx.ws.spent.routes;
  ctx.spent.expansions += ctx.ws.spent.expansions;
  ctx.ws = buildWorkspace(ctx);
  ctx.ground = { ...ctx.ground, ws: ctx.ws };
  ctx.routes.clear();
  ctx.previous = undefined;
  recount(ctx);
};
export const boundsOf = (cells: readonly Cell2[], margin: number): Bounds2 => ({
  minX: Math.min(...cells.map((c) => c.x)) - margin,
  minZ: Math.min(...cells.map((c) => c.z)) - margin,
  maxX: Math.max(...cells.map((c) => c.x)) + margin,
  maxZ: Math.max(...cells.map((c) => c.z)) + margin,
});
/** Keeps a routed line as one street; false on unusable ground. */
export const keep = (
  ctx: NetworkCtx,
  id: string,
  path: PathInput,
  line: readonly WalkCell[],
  open = false,
  key = '',
): boolean => {
  if (!stampStreet(ctx.ws, line, path.street.width)) return false;
  const { id: classPathId, rank, street } = path;
  ctx.streets.push({
    pathId: id,
    classPathId,
    rank,
    street,
    width: street.width,
    line,
    pieces: [line],
    open,
  });
  for (const i of ctx.ws.opened) ctx.claims.held[i] = 1;
  ctx.claims = { ...ctx.claims };
  const opened = ctx.places.open(ctx.claims, line, street, id);
  ctx.grown.push({ key, opened });
  take(ctx, opened);
  const near = boundsOf(line, street.width + ctx.spacing);
  for (const [k, { bounds }] of ctx.routes) if (overlaps(bounds, near)) ctx.routes.delete(k);
  return true;
};
/** The cells a street or a plaza can be joined at. */
export const cellsOf = (ctx: NetworkCtx, id: string): readonly WalkCell[] => {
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
export const endsAt = (ctx: NetworkCtx, id: string): readonly WalkCell[] => {
  const pl = ctx.placed.find((plaza) => plaza.id === id);
  return pl ? [{ ...pl.center, y: pl.y }] : cellsOf(ctx, id);
};
/** Where a stretch may start: along the streets one house front apart, and at the plazas. */
export const stations = (ctx: NetworkCtx, street: StreetClass): WalkCell[] => {
  const out = new Map<number, WalkCell>();
  const add = (cell: WalkCell) => out.set(gridIndex(ctx.ws.grid, cell.x, cell.z), cell);
  for (const s of ctx.streets) {
    const step = Math.max(ctx.demand.front, s.width);
    for (let i = 0; i < s.line.length; i += step) add(s.line[i]!);
    add(s.line[s.line.length - 1]!);
  }
  for (const pl of ctx.placed)
    for (const dir of CARDINALS)
      add({ ...plazaBorderCell(ctx.ws, pl, dir, street.width), y: pl.y });
  return [...out.values()];
};
const sameCell = (a: Cell2, b: Cell2): boolean => a.x === b.x && a.z === b.z;
/** The street cells one step along a centre line from `at`, each once. */
const besideOnStreets = (ctx: NetworkCtx, at: Cell2): readonly WalkCell[] => {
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
export const climbTo = (
  ctx: NetworkCtx,
  at: WalkCell,
  { flight, landing: [landing] }: StreetClass,
): number[] => {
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
/** The ends of a route from one laid cell to another, with the climbs it joins. */
export const joining = (
  ctx: NetworkCtx,
  street: StreetClass,
  a: WalkCell,
  b: WalkCell,
): RouteEnds => ({
  startY: a.y,
  goalY: b.y,
  lead: climbTo(ctx, a, street),
  tail: climbTo(ctx, b, street).reverse(),
});
/** Whether a cell of `own` touches a plaza or another street's centerline within its width. */
export const touchesOther = (
  streets: readonly Street[],
  plazas: readonly PlacedPlaza[],
  own: Street,
): ((cell: Cell2) => boolean) => {
  const reach = crossOffsets(own.width).hi + 1;
  const others = streets.filter((s) => s !== own);
  return (cell) =>
    plazas.some(({ bounds }) => inBounds(bounds, cell.x, cell.z, 1)) ||
    others.some((s) => s.line.some((c) => manhattan(c, cell) <= reach));
};
