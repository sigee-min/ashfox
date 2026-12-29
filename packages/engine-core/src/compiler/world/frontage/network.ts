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
import {
  CARDINALS,
  RANK_ORDER,
  compareText,
  coverAt,
  crossOffsets,
  expandBounds,
  fail,
  gridIndex,
  manhattan,
  sideOf,
} from './grid';
import { straightCells } from './growth';
import {
  beside,
  cellsOf,
  claimLots,
  createNetworkCtx,
  endsAt,
  frontOf,
  joining,
  keep,
  lengthFor,
  restamp,
  stations,
  touchesOther,
  type Demand,
  type Network,
  type NetworkCtx,
  type Standing,
} from './networkState';
import { createPlaces, housesOf } from './places';
import { routeSegment } from './router';
import { isPublicConnected, publicWalkDistance, routeTerrain } from './routerState';
import { seatSquare } from './squares';
import { bestStretch, freshPart } from './stretch';
import {
  findMainComponent,
  findSite,
  placePlazas,
  plazaBorderCell,
  type PlacedPlaza,
} from './topology';
import type { Cell2, FrontageError, FrontageInput, PathInput, WalkCell } from './types';

export type { Network } from './networkState';

/** Cells of a target tried when two streets or plazas are joined. */
const JOIN_TRIES = 8;
const unusable = (pathId: string): FrontageError =>
  fail('invalid_input', 'unusable', { pathId }).error;

/** One line from the first plaza's far side through every plaza centre, or null. */
const chainPlazas = (ctx: NetworkCtx, path: PathInput): WalkCell[] | null => {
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
const layMain = (ctx: NetworkCtx, path: PathInput): FrontageError | null => {
  const { street } = path;
  const noRoom = fail('no_frontage', 'no_room_for_width', {
    pathId: path.id,
    required: street.width,
  }).error;
  const length = lengthFor(ctx, path);
  const chain = ctx.placed.length > 1 ? chainPlazas(ctx, path) : null;
  if (chain && !keep(ctx, path.id, path, chain)) return unusable(path.id);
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
  if (!keep(ctx, path.id, path, first.cells, true, first.key)) return unusable(path.id);
  // The second leg leaves the other way, so the street runs through.
  const out = { x: first.to.x - first.from.x, z: first.to.z - first.from.z };
  const opposite = (from: Cell2, to: Cell2) =>
    (to.x - from.x) * out.x + (to.z - from.z) * out.z < 0;
  const others = ctx.placed.length === 0 ? [first.from] : starts;
  const second = bestStretch(ctx, path, others, length, true, opposite);
  if (second) keep(ctx, path.id, path, second.cells, true, second.key);
  return null;
};
/** Joins two streets or plazas at their closest cells, else at the next ones along the target. */
const routeBetween = (
  ctx: NetworkCtx,
  id: string,
  path: PathInput,
  from: readonly WalkCell[],
  to: readonly WalkCell[],
): FrontageError | null => {
  let error = fail('invalid_input', 'empty_link', { pathId: id }).error;
  if (from.length === 0) return error;
  const joins = to.map((b) => ({
    a: from.reduce((best, c) => (manhattan(c, b) < manhattan(best, b) ? c : best)),
    b,
  }));
  const tried: WalkCell[] = [];
  for (const { a, b } of joins.sort((p, q) => manhattan(p.a, p.b) - manhattan(q.a, q.b))) {
    if (tried.length === JOIN_TRIES) break;
    if (tried.some((t) => manhattan(t, b) < ctx.spacing)) continue;
    tried.push(b);
    const r = routeSegment(ctx.ws, id, a, b, path.street, joining(ctx, path.street, a, b));
    if (r.ok) return keep(ctx, id, path, r.cells) ? null : unusable(id);
    error = r.error;
  }
  return error;
};
/** Joins the two named ends; a path with one end leads from it as a stretch of its own. */
const layExplicit = (ctx: NetworkCtx, path: PathInput): FrontageError | null => {
  if (path.from && path.to)
    return routeBetween(ctx, path.id, path, endsAt(ctx, path.from), endsAt(ctx, path.to));
  const best = bestStretch(
    ctx,
    path,
    cellsOf(ctx, (path.from ?? path.to)!),
    lengthFor(ctx, path),
    true,
  );
  if (!best) return fail('no_frontage', 'no_room_for_branch', { pathId: path.id }).error;
  return keep(ctx, path.id, path, best.cells, true) ? null : unusable(path.id);
};
/** `links`, and a plaza the solver placed, are joined even when the demand is already met. */
const applyLinks = (ctx: NetworkCtx, main: PathInput | undefined): FrontageError | null => {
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
    if (isPublicConnected(ctx.ws, cellsOf(ctx, a), cellsOf(ctx, b))) continue;
    const named = ctx.paths.filter((path) => path.id === a || path.id === b);
    const path = named.sort((x, y) => RANK_ORDER[x.rank] - RANK_ORDER[y.rank])[0] ?? main;
    // A street between two squares needs a class, and only a path states one.
    if (!path) return fail('invalid_input', 'link_without_path', { pathId: a }).error;
    const err = routeBetween(ctx, `link:${a}:${b}`, path, endsAt(ctx, a), endsAt(ctx, b));
    if (err) return err;
  }
  return null;
};
const layDeclared = (ctx: NetworkCtx, main: PathInput): FrontageError | null => {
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
  for (const path of ctx.paths.filter((p) => p.id !== main.id && !p.from && !p.to)) {
    const best = bestStretch(ctx, path, stations(ctx, path.street), lengthFor(ctx, path), true);
    if (!best) return fail('no_frontage', 'no_room_for_branch', { pathId: path.id }).error;
    if (!keep(ctx, path.id, path, best.cells, true, best.key)) return unusable(path.id);
  }
  return applyLinks(ctx, main);
};
const validateNet = (
  input: FrontageInput,
  plazas: readonly { id: string; links?: readonly string[] }[],
  paths: readonly PathInput[],
): FrontageError | null => {
  const ids = new Set<string>();
  for (const pl of plazas) {
    if (ids.has(pl.id)) return fail('invalid_input', 'duplicate_plaza', { pathId: pl.id }).error;
    ids.add(pl.id);
  }
  for (const pa of paths) {
    if (ids.has(pa.id)) return fail('invalid_input', 'duplicate_path', { pathId: pa.id }).error;
    ids.add(pa.id);
    if (input.zone.scale === 'small' && pa.rank === 'central')
      return fail('rank_scale', 'central_forbidden_in_small', { pathId: pa.id }).error;
    if (pa.rank === 'central' && plazas.length === 0)
      return fail('central_hub', 'central_requires_plaza', { pathId: pa.id }).error;
  }
  for (const el of [...plazas, ...paths]) {
    const refs = [...(el.links ?? []), 'from' in el ? el.from : null, 'to' in el ? el.to : null];
    if (refs.some((r) => r && !ids.has(r)))
      return fail('invalid_input', 'unknown_ref', { pathId: el.id }).error;
  }
  return null;
};
/**
 * A dead end joins the street where the join is worth most for the length it takes. The share
 * of dead ends joined is the zone's, and so is none.
 */
const closeLoops = (ctx: NetworkCtx): void => {
  if (!ctx.streets[0] || ctx.input.zone.loops === 0) return;
  const { grid } = ctx.ws;
  const dead = ctx.streets.flatMap((s) => {
    const linked = touchesOther(ctx.streets, ctx.placed, s);
    return [s.line[0]!, s.line[s.line.length - 1]!]
      .filter((tip) => !linked(tip))
      .map((tip) => ({ tip, s }));
  });
  let wanted = Math.round(ctx.input.zone.loops * dead.length);
  for (const { tip, s } of dead) {
    if (wanted === 0) return;
    const path = ctx.paths.find((p) => p.id === s.classPathId)!;
    const far = publicWalkDistance(ctx.ws, [tip]);
    const reach = lengthFor(ctx, path);
    // A join is worth the frontage it opens and the way round it shortens.
    const targets = ctx.streets
      .filter((other) => other !== s)
      .flatMap((other) => other.line)
      .flatMap((cell) => {
        const length = manhattan(tip, cell);
        if (length > reach || length <= ctx.spacing) return [];
        const saved = far[gridIndex(grid, cell.x, cell.z)]! - length;
        const opened = ctx.places.open(ctx.claims, straightCells(tip, cell), path.street, path.id);
        const worth = frontOf(ctx, opened) + Math.max(0, saved);
        return worth > 0 ? [{ cell, rate: worth / length, length }] : [];
      })
      .sort((a, b) => b.rate - a.rate || a.length - b.length);
    for (const { cell } of targets.slice(0, JOIN_TRIES)) {
      const ends = { ...joining(ctx, path.street, tip, cell), detour: reach };
      const r = routeSegment(ctx.ws, path.id, tip, cell, path.street, ends);
      const cells = r.ok ? freshPart(ctx, path.street, r.cells) : [];
      if (cells.length <= path.street.bend || !keep(ctx, path.id, path, cells)) continue;
      wanted -= 1;
      break;
    }
  }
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
const makeBuilder = (
  ctx: NetworkCtx,
  main: PathInput | undefined,
  lowest: PathInput | undefined,
  declared: number,
): Builder => ({
  network: () => ({
    shore: ctx.terrain.shore,
    plazas: ctx.placed,
    streets: ctx.streets.slice(),
    mainId: main?.id ?? null,
    authored: ctx.streets.slice(0, declared),
  }),
  spent: () => ({
    routes: ctx.spent.routes + ctx.ws.spent.routes,
    expansions: ctx.spent.expansions + ctx.ws.spent.expansions,
    stretches: ctx.streets.length,
  }),
  grow: (front, standing, unplaced) => {
    claimLots(ctx, standing, unplaced);
    const path = ctx.paths.find((entry) => entry.id === front) ?? lowest;
    if (!path) return false;
    const best = bestStretch(ctx, path, stations(ctx, path.street), lengthFor(ctx, path), false);
    return best !== null && keep(ctx, path.id, path, best.cells, true, best.key);
  },
  reserve: (lots) => {
    if (lots.length === 0) return;
    const margin = Math.max(0, ...ctx.paths.map((path) => sideOf(path.street)));
    ctx.reserved = lots.flatMap(({ bounds, footprintBounds }) => [
      bounds,
      expandBounds(footprintBounds, margin),
    ]);
    restamp(ctx);
  },
  retreat: () => {
    if (ctx.streets.length <= declared) return false;
    ctx.streets.pop();
    const { key } = ctx.grown.pop()!;
    if (ctx.banned.has(key)) return false;
    ctx.banned.add(key);
    restamp(ctx);
    return true;
  },
  close: () => {
    const before = ctx.streets.length;
    closeLoops(ctx);
    if (ctx.streets.length === before) return undefined;
    return () => {
      ctx.streets.length = before;
      ctx.grown.length = before;
      restamp(ctx);
    };
  },
});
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
  const ctx = createNetworkCtx({
    terrain,
    input,
    demand,
    comp,
    placed,
    paths,
    places,
    spacing,
    cutFill,
  });
  const err = main ? layDeclared(ctx, main) : applyLinks(ctx, undefined);
  if (err) return { ok: false, error: err };
  return {
    ok: true,
    builder: makeBuilder(ctx, main, byRank[byRank.length - 1], ctx.streets.length),
  };
};
