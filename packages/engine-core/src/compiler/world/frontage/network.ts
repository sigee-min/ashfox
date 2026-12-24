/**
 * The street network of a zone, grown in bounded steps with stable ties.
 * 1. Plazas are stamped first, so streets start at their borders.
 * 2. The main path (highest rank, tie ID) runs through the plazas and leaves them both ways,
 *    led by the ground, as far as the frontage in demand asks.
 * 3. Paths with `from`/`to` follow, each after the paths it names.
 * 4. Every other path opens one stretch where it gains the most frontage for its cost, then
 *    `links` join whatever is still unconnected.
 * 5. While lots are missing, `grow` adds the best next stretch; `retreat` takes the last one back
 *    and never tries its ends again.
 * 6. `close` joins the zone's share of dead ends to another street.
 */
import { awayFromStreets, endsFrom, frontageOf, straightCells, type Ground } from './growth';
import {
  CARDINALS,
  RANK_ORDER,
  compareText,
  crossOffsets,
  fail,
  gridIndex,
  inGrid,
  sideOf,
} from './grid';
import {
  createRouterWorkspace,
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
  Cell2,
  FrontageError,
  FrontageInput,
  PathInput,
  PathRank,
  StreetClass,
  WalkCell,
} from './types';

/** Routes compared before one stretch is chosen. */
const COMPARED = 3;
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
  readonly plazas: readonly PlacedPlaza[];
  readonly streets: readonly Street[];
  readonly mainId: string | null;
}

interface Grown {
  readonly key: string;
  readonly claims: readonly number[];
}
interface Ctx {
  readonly input: FrontageInput;
  readonly demand: Demand;
  readonly comp: MainComp;
  readonly placed: readonly PlacedPlaza[];
  readonly paths: readonly PathInput[];
  ws: RouterWorkspace;
  ground: Ground;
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

/** A fresh workspace with the plazas and every kept stretch stamped. */
const restamp = (ctx: Ctx): void => {
  const bends = ctx.paths.map((path) => path.street.bend);
  const { grid } = ctx.input;
  if (ctx.ws) {
    ctx.spent.routes += ctx.ws.spent.routes;
    ctx.spent.expansions += ctx.ws.spent.expansions;
  }
  ctx.ws = createRouterWorkspace(grid, ctx.cutFill, ctx.spacing, Math.max(1, ...bends));
  for (const pl of ctx.placed) stampPlaza(ctx.ws, pl.bounds, pl.y);
  for (const s of ctx.streets) for (const piece of s.pieces) stampStreet(ctx.ws, piece, s.width);
  const claimed = new Uint8Array(grid.sizeX * grid.sizeZ);
  for (const { claims } of ctx.grown) for (const i of claims) claimed[i] = 1;
  ctx.ground = { ws: ctx.ws, comp: ctx.comp, depth: ctx.demand.depth, claimed };
};

const claimsOf = (ctx: Ctx, line: readonly Cell2[], street: StreetClass): number[] =>
  frontageOf(ctx.ground, line, street).flat();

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
  const claims = claimsOf(ctx, line, path.street);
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
  ctx.grown.push({ key, claims });
  for (const i of claims) ctx.ground.claimed[i] = 1;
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

/** Where a stretch may start: along the streets one house front apart, and at the plazas. */
const stations = (ctx: Ctx, street: StreetClass): WalkCell[] => {
  const out = new Map<string, WalkCell>();
  const add = (cell: WalkCell) => out.set(`${cell.x},${cell.z}`, cell);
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
 * takes new ground to the first after it; nothing when it runs along a street on the way.
 */
const freshPart = (ctx: Ctx, cells: readonly WalkCell[]): readonly WalkCell[] => {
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
  return part;
};

/**
 * The stretch from one of `starts` that gains the most frontage for its length. Straight lines
 * rank the ends; only the best ranked are routed.
 */
const bestStretch = (
  ctx: Ctx,
  path: PathInput,
  starts: readonly WalkCell[],
  length: number,
  facing?: (from: Cell2, to: Cell2) => boolean,
): Stretch | null => {
  const { street } = path;
  const away = awayFromStreets(ctx.ground);
  const root = ctx.placed[0]?.center ?? { x: ctx.comp.meanX, z: ctx.comp.meanZ };
  const ends = starts.flatMap((from) =>
    endsFrom(ctx.ground, from, length, street, away).flatMap((to) => {
      const key = `${from.x},${from.z}>${to.x},${to.z}`;
      if (ctx.banned.has(key) || span(from, to) < street.bend) return [];
      if (facing && !facing(from, to)) return [];
      const gain = frontageOf(ctx.ground, straightCells(from, to), street).length;
      return [{ key, from, to, gain, rate: gain / span(from, to), near: span(from, root) }];
    }),
  );
  ends.sort(
    (a, b) => b.rate - a.rate || b.gain - a.gain || a.near - b.near || compareText(a.key, b.key),
  );
  let best: (Stretch & { rate: number }) | null = null;
  let compared = 0;
  for (const { key, from, to } of ends) {
    if (compared === COMPARED) break;
    const routed = routeSegment(ctx.ws, path.id, from, to, street, { startY: from.y });
    if (!routed.ok || routed.cells.length <= street.bend) continue;
    const cells = freshPart(ctx, routed.cells);
    if (cells.length <= street.bend) continue;
    const gain = frontageOf(ctx.ground, cells, street).length;
    if (gain === 0 && ctx.demand.length > 0) continue;
    compared += 1;
    const rate = (gain + 1) / cells.length;
    if (!best || rate > best.rate) best = { key, from, to, cells, rate };
  }
  return best;
};

/** How far one stretch reaches: what the demand needs of both its sides, else the whole zone. */
const lengthFor = (ctx: Ctx, path: PathInput, stretches: number): number => {
  const whole = reachOfZone(ctx);
  if (ctx.demand.length === 0) return whole;
  const need = Math.ceil(ctx.demand.length / (2 * stretches));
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
  const length = lengthFor(ctx, path, 2);
  const chain = ctx.placed.length > 1 ? chainPlazas(ctx, path) : null;
  if (chain && !keep(ctx, path.id, path, chain, [chain])) return unusable(path.id);
  const { comp, ws } = ctx;
  let starts: WalkCell[];
  if (ctx.placed.length === 0) {
    const mean = { x: comp.meanX, z: comp.meanZ };
    // Where the streets start, the whole width keeps the class's distance from water.
    const inner = street.shoreLimit + crossOffsets(street.width).hi;
    const usable = ws.grid.usable.map((free, i) => (ws.shore[i]! > inner ? free : 0));
    const site = findSite({ ...ws.grid, usable }, comp, [1, 1], mean, ws.maxCutFill, [], 0);
    if (!site) return noRoom;
    starts = [{ ...site.center, y: site.y }];
  } else {
    starts = ctx.placed.flatMap((pl) =>
      CARDINALS.map((dir) => ({ ...plazaBorderCell(ws, pl, dir, street.width), y: pl.y })),
    );
  }
  const first = bestStretch(ctx, path, starts, length);
  if (!first && !chain) return noRoom;
  if (!first) return null;
  if (!keep(ctx, path.id, path, first.cells, [first.cells], true, first.key))
    return unusable(path.id);
  // The second leg leaves the other way, so the street runs through.
  const out = { x: first.to.x - first.from.x, z: first.to.z - first.from.z };
  const opposite = (from: Cell2, to: Cell2) =>
    (to.x - from.x) * out.x + (to.z - from.z) * out.z < 0;
  const others = ctx.placed.length === 0 ? [first.from] : starts;
  const second = bestStretch(ctx, path, others, length, opposite);
  if (second) keep(ctx, path.id, path, second.cells, [second.cells], true, second.key);
  return null;
};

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
    const ends: RouteEnds = { startY: a.y, goalY: b.y };
    const r = routeSegment(ctx.ws, id, a, b, path.street, ends);
    if (r.ok) return keep(ctx, id, path, r.cells, [r.cells]) ? null : unusable(id);
    error = r.error;
  }
  return error;
};

/** Joins the two named ends; a path with one end leads from it as a stretch of its own. */
const layExplicit = (ctx: Ctx, path: PathInput): FrontageError | null => {
  if (path.from && path.to) {
    return routeBetween(ctx, path.id, path, cellsOf(ctx, path.from), cellsOf(ctx, path.to));
  }
  const line = cellsOf(ctx, (path.from ?? path.to)!);
  const best = bestStretch(ctx, path, line, lengthFor(ctx, path, 1));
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
    const [from, to] = [cellsOf(ctx, a), cellsOf(ctx, b)];
    if (connected(ctx.ws, from, to)) continue;
    const named = ctx.paths.filter((path) => path.id === a || path.id === b);
    const path = named.sort((x, y) => RANK_ORDER[x.rank] - RANK_ORDER[y.rank])[0] ?? main;
    // A street between two squares needs a class, and only a path states one.
    if (!path) return fail('invalid_input', 'link_without_path', { pathId: a }).error;
    const err = routeBetween(ctx, `link:${a}:${b}`, path, from, to);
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
    const length = lengthFor(ctx, path, ctx.paths.length);
    const best = bestStretch(ctx, path, stations(ctx, path.street), length);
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
  readonly grow: (front: string | undefined) => boolean;
  /** Takes the last grown stretch back for good; false when there is none left to take. */
  readonly retreat: () => boolean;
  /** Joins the zone's share of dead ends to other streets; returns how to undo it. */
  readonly close: () => () => void;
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
  const plazaRes = placePlazas(input.grid, comp, plazasIn, cutFill);
  if (!plazaRes.ok) return plazaRes;
  // Streets side by side keep their bands and setbacks, and room for a house if any is asked.
  const sides = Math.max(0, ...paths.map((p) => sideOf(p.street) + p.street.setback[0]));
  const spacing = 2 * sides + (demand.length > 0 ? demand.depth : 0);
  const ctx = {
    input,
    demand,
    comp,
    placed: plazaRes.placed,
    paths,
    streets: [],
    grown: [],
    banned: new Set<string>(),
    spent: { routes: 0, expansions: 0 },
    spacing,
    cutFill,
  } as unknown as Ctx;
  restamp(ctx);
  // The main path is the highest rank; `paths` is in ID order, which breaks ties.
  const byRank = paths.slice().sort((a, b) => RANK_ORDER[a.rank] - RANK_ORDER[b.rank]);
  const main = byRank[0];
  const err = main ? layDeclared(ctx, main) : applyLinks(ctx, undefined);
  if (err) return { ok: false, error: err };
  const declared = ctx.streets.length;

  const grow = (front: string | undefined): boolean => {
    const named = paths.find((path) => path.id === front);
    const lowest = byRank[byRank.length - 1];
    const path = named ?? lowest;
    if (!path) return false;
    const length = lengthFor(ctx, path, ctx.streets.length + 1);
    const best = bestStretch(ctx, path, stations(ctx, path.street), length);
    return best !== null && keep(ctx, path.id, path, best.cells, [best.cells], true, best.key);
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
  const close = (): (() => void) => {
    const before = ctx.streets.length;
    closeLoops(ctx);
    return () => {
      ctx.streets.length = before;
      ctx.grown.length = before;
      restamp(ctx);
    };
  };
  const network = (): Network => ({
    plazas: plazaRes.placed,
    streets: ctx.streets.slice(),
    mainId: main?.id ?? null,
  });
  const spent = () => ({
    routes: ctx.spent.routes + ctx.ws.spent.routes,
    expansions: ctx.spent.expansions + ctx.ws.spent.expansions,
    stretches: ctx.streets.length,
  });
  return { ok: true, builder: { network, spent, grow, retreat, close } };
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
    const reach = lengthFor(ctx, path, 1);
    // A join is worth the frontage it opens and the way round it shortens.
    const targets = ctx.streets
      .filter((other) => other !== s)
      .flatMap((other) => other.line)
      .flatMap((cell) => {
        const length = span(tip, cell);
        if (length > reach || length <= ctx.spacing) return [];
        const saved = far[gridIndex(grid, cell.x, cell.z)]! - length;
        const gain = frontageOf(ctx.ground, straightCells(tip, cell), path.street).length;
        const worth = gain + Math.max(0, saved);
        return worth > 0 ? [{ cell, rate: worth / length, length }] : [];
      })
      .sort((a, b) => b.rate - a.rate || a.length - b.length);
    for (const { cell } of targets.slice(0, JOIN_TRIES)) {
      const ends = { startY: tip.y, goalY: cell.y };
      const r = routeSegment(ctx.ws, path.id, tip, cell, path.street, ends);
      const cells = r.ok ? freshPart(ctx, r.cells) : [];
      if (cells.length <= path.street.bend || !keep(ctx, path.id, path, cells, [cells])) continue;
      wanted -= 1;
      break;
    }
  }
};
