/**
 * Routes every input path into street centerlines, or fails naming it. Order of steps:
 * 1. Plazas are stamped first, so streets start at their borders.
 * 2. The main path (highest rank, tie ID) runs through the plazas to the far ends of the land.
 * 3. Paths with `from`/`to` follow, each after the paths it names.
 * 4. The others branch off across the main street, near the squares (else the middle) when lots
 *    are requested and evenly spread when not: long places first, then short ones.
 * 5. `links` join whatever is still unconnected.
 * Each step sees the streets before it, so nothing is laid beside an earlier street.
 */
import {
  BRANCH_STUB,
  CARDINALS,
  DEFAULT_MAX_CUT_FILL,
  RANK_ORDER,
  STREET_GAP,
  compareText,
  fail,
  gridIndex,
  inGrid,
  resolveStreetWidth,
} from './grid';
import {
  createRouterWorkspace,
  rayReachLand,
  routeSegment,
  type RouteEnds,
  stampPlaza,
  stampStreet,
  type RouterWorkspace,
} from './router';
import {
  findMainComponent,
  findSite,
  pickMainSideEnds,
  placePlazas,
  plazaBorderCell,
  type MainComp,
  type PlacedPlaza,
} from './topology';
import type {
  Cardinal,
  Cell2,
  FrontageError,
  FrontageInput,
  PathInput,
  PathRank,
  WalkCell,
} from './types';

const JOIN_TRIES = 8;

export interface Street {
  readonly pathId: string;
  readonly rank: PathRank;
  readonly width: number;
  readonly line: readonly WalkCell[];
  /** The stretches the router laid; their cells are the street's cells. */
  readonly pieces: readonly (readonly WalkCell[])[];
}
export interface Network {
  readonly plazas: readonly PlacedPlaza[];
  readonly streets: readonly Street[];
  readonly mainId: string | null;
  /** Paths without `from`/`to` besides the main one: they end behind their last house. */
  readonly branchIds: ReadonlySet<string>;
}
interface NetCtx {
  readonly ws: RouterWorkspace;
  readonly input: FrontageInput;
  readonly comp: MainComp;
  readonly plazaById: Map<string, PlacedPlaza>;
  readonly pathById: Map<string, PathInput>;
  readonly streets: Map<string, Street>;
  /** See `deepestLot`; the entry passes it in. */
  readonly lotDepth: number;
}
const widthOf = (ctx: NetCtx, rank: PathRank): number =>
  resolveStreetWidth(ctx.input.zone.scale, rank)!;
const addStreet = (
  ctx: NetCtx,
  pathId: string,
  rank: PathRank,
  line: readonly WalkCell[],
  pieces: readonly (readonly WalkCell[])[],
): null => {
  ctx.streets.set(pathId, { pathId, rank, width: widthOf(ctx, rank), line, pieces });
  return null;
};
const unusable = (pathId: string): FrontageError =>
  fail('invalid_input', 'unusable', { pathId }).error;
const lay = (ctx: NetCtx, id: string, rank: PathRank, line: readonly WalkCell[]) =>
  stampStreet(ctx.ws, line, widthOf(ctx, rank))
    ? addStreet(ctx, id, rank, line, [line])
    : unusable(id);
const pushLine = (dst: WalkCell[], seg: readonly WalkCell[]) => {
  for (let i = dst.length > 0 ? 1 : 0; i < seg.length; i += 1) dst.push(seg[i]!);
};
const straightLine = (a: Cell2, b: Cell2, y: number): WalkCell[] => {
  const out: WalkCell[] = [{ x: a.x, z: a.z, y }];
  let x = a.x;
  let z = a.z;
  while (x !== b.x) out.push({ x: (x += b.x > x ? 1 : -1), z, y });
  while (z !== b.z) out.push({ x, z: (z += b.z > z ? 1 : -1), y });
  return out;
};
/** A straight ray from `anc`: where it ends and how far that is. */
const rayFrom = (ctx: NetCtx, anc: WalkCell, dir: Cardinal, w: number, max?: number) => {
  const { sizeX, sizeZ } = ctx.ws.grid;
  const end = rayReachLand(ctx.ws, anc, dir, w, max ?? Math.max(sizeX, sizeZ));
  return { anc, end, length: Math.abs(end.x - anc.x) + Math.abs(end.z - anc.z) };
};
/** Where a main leg can head from `anc`: the border first, then a straight ray. */
const sideEnds = (ctx: NetCtx, anc: WalkCell, w: number, sign: -1 | 1): Cell2[] => {
  const dir = CARDINALS[(ctx.comp.majorX ? 0 : 1) + (sign > 0 ? 0 : 2)]!;
  const border = pickMainSideEnds(ctx.comp, ctx.ws.grid, anc, sign);
  return [...border, rayFrom(ctx, anc, dir, w).end];
};
/** The cells of the first pair of ends a route joins, or null. */
const firstRoute = (
  ctx: NetCtx,
  id: string,
  heads: readonly Cell2[],
  tails: readonly Cell2[],
  w: number,
  ends?: RouteEnds,
): WalkCell[] | null => {
  for (const a of heads) {
    for (const b of tails) {
      const r = routeSegment(ctx.ws, id, a, b, w, ends);
      if (r.ok && r.cells.length > 1) return r.cells;
    }
  }
  return null;
};
/** One line from the first plaza's far side through every plaza centre, or null. */
const chainPlazas = (
  ctx: NetCtx,
  id: string,
  w: number,
  plazas: readonly PlacedPlaza[],
  lead: readonly WalkCell[],
): WalkCell[] | null => {
  const out = lead.slice();
  for (let i = 0; i + 1 < plazas.length; i += 1) {
    const from = plazas[i]!;
    const to = plazas[i + 1]!;
    const ends = { startY: from.y, goalY: to.y, behind: [out] };
    const r = routeSegment(ctx.ws, id, from.center, to.center, w, ends);
    if (!r.ok) return null;
    pushLine(out, r.cells);
  }
  return out;
};
/** Where the main path leaves the plazas in both directions, and its line between them. */
const mainCore = (ctx: NetCtx, id: string, w: number) => {
  const { comp, ws } = ctx;
  const back = CARDINALS[comp.majorX ? 2 : 3]!;
  const ahead = CARDINALS[comp.majorX ? 0 : 1]!;
  const along = (p: PlacedPlaza) => (comp.majorX ? p.center.x : p.center.z);
  const plazas = [...ctx.plazaById.values()].sort(
    (a, b) => along(a) - along(b) || compareText(a.id, b.id),
  );
  if (plazas.length === 0) {
    const mean = { x: comp.meanX, z: comp.meanZ };
    const site = findSite(ws.grid, comp, [1, 1], mean, ws.maxCutFill, [], 0);
    const anc = site && { ...site.center, y: site.y };
    return anc ? { neg: anc, pos: anc, mid: [] } : null;
  }
  const lead = (p: PlacedPlaza) => straightLine(plazaBorderCell(ws, p, back, w), p.center, p.y);
  let mid = plazas.length > 1 ? chainPlazas(ctx, id, w, plazas, lead(plazas[0]!)) : null;
  let last = plazas[plazas.length - 1]!;
  if (!mid) {
    const off = (p: PlacedPlaza) => (p.center.x - comp.meanX) ** 2 + (p.center.z - comp.meanZ) ** 2;
    last = plazas.reduce((a, b) => (off(b) < off(a) ? b : a));
    mid = lead(last);
  }
  const pos = { ...plazaBorderCell(ws, last, ahead, w), y: last.y };
  pushLine(mid, straightLine(last.center, pos, last.y));
  return { neg: mid[0]!, pos, mid };
};
const routeMain = (ctx: NetCtx, p: PathInput): FrontageError | null => {
  const w = widthOf(ctx, p.rank);
  const noRoom = fail('no_frontage', 'no_room_for_width', { pathId: p.id, required: w }).error;
  const core = mainCore(ctx, p.id, w);
  if (!core) return noRoom;
  const ends = (anc: WalkCell, sign: -1 | 1) => sideEnds(ctx, anc, w, sign);
  if (core.mid.length === 0) {
    // Without plazas one search runs from end to end, so land can lead it either way.
    const through = firstRoute(ctx, p.id, ends(core.neg, -1), ends(core.neg, 1), w);
    return through ? lay(ctx, p.id, p.rank, through) : noRoom;
  }
  if (!stampStreet(ctx.ws, core.mid, w)) return unusable(p.id);
  const leg = (anc: WalkCell, sign: -1 | 1, behind: readonly (readonly WalkCell[])[]) =>
    firstRoute(ctx, p.id, [anc], ends(anc, sign), w, { startY: anc.y, behind }) ?? [anc];
  const neg = leg(core.neg, -1, [core.mid]);
  if (!stampStreet(ctx.ws, neg, w)) return unusable(p.id);
  const pos = leg(core.pos, 1, [core.mid, neg]);
  if (!stampStreet(ctx.ws, pos, w)) return unusable(p.id);
  const line = neg.slice().reverse();
  pushLine(line, core.mid);
  pushLine(line, pos);
  return addStreet(ctx, p.id, p.rank, line, [core.mid, neg, pos]);
};
const cellsOf = (ctx: NetCtx, id: string): readonly WalkCell[] => {
  const pl = ctx.plazaById.get(id);
  if (!pl) return ctx.streets.get(id)?.line ?? [];
  const { minX, maxX, minZ, maxZ } = pl.bounds;
  const out: WalkCell[] = [];
  for (let x = minX; x <= maxX; x += 1) out.push({ x, z: minZ, y: pl.y }, { x, z: maxZ, y: pl.y });
  for (let z = minZ + 1; z < maxZ; z += 1)
    out.push({ x: minX, z, y: pl.y }, { x: maxX, z, y: pl.y });
  return out;
};
/** Joins two streets or plazas at their closest cells, else at the next ones along the target. */
const routeBetween = (
  ctx: NetCtx,
  id: string,
  rank: PathRank,
  from: readonly WalkCell[],
  to: readonly WalkCell[],
): FrontageError | null => {
  let error = fail('invalid_input', 'empty_link', { pathId: id }).error;
  if (from.length === 0) return error;
  const span = (a: Cell2, b: Cell2) => Math.abs(a.x - b.x) + Math.abs(a.z - b.z);
  const joins = to.map((b) => {
    const a = from.reduce((best, c) => (span(c, b) < span(best, b) ? c : best));
    return { a, b };
  });
  const tried: WalkCell[] = [];
  for (const { a, b } of joins.sort((p, q) => span(p.a, p.b) - span(q.a, q.b))) {
    if (tried.length === JOIN_TRIES) break;
    if (tried.some((t) => span(t, b) < STREET_GAP)) continue;
    tried.push(b);
    const ends = { startY: a.y, goalY: b.y };
    const r = routeSegment(ctx.ws, id, a, b, widthOf(ctx, rank), ends);
    if (r.ok) return lay(ctx, id, rank, r.cells);
    error = r.error;
  }
  return error;
};
/** Joins the two named ends; a path with one end runs straight from it as far as it can. */
const routeExplicit = (ctx: NetCtx, p: PathInput): FrontageError | null => {
  if (p.from && p.to)
    return routeBetween(ctx, p.id, p.rank, cellsOf(ctx, p.from), cellsOf(ctx, p.to));
  const ref = (p.from ?? p.to)!;
  const w = widthOf(ctx, p.rank);
  const pl = ctx.plazaById.get(ref);
  const line = cellsOf(ctx, ref);
  const rays = CARDINALS.map((dir) => {
    const anc = pl
      ? { ...plazaBorderCell(ctx.ws, pl, dir, w), y: pl.y }
      : line[Math.floor(line.length / 2)]!;
    return rayFrom(ctx, anc, dir, w);
  });
  const best = rays.reduce((a, b) => (b.length > a.length ? b : a));
  if (best.length < BRANCH_STUB)
    return fail('no_frontage', 'no_room_for_branch', { pathId: p.id }).error;
  const r = routeSegment(ctx.ws, p.id, best.anc, best.end, w, { startY: best.anc.y });
  return r.ok ? lay(ctx, p.id, p.rank, r.cells) : r.error;
};
/** Both legs of a branch across the main street at `c`, or null when neither reaches `minLeg`. */
const branchLine = (
  ctx: NetCtx,
  id: string,
  w: number,
  c: WalkCell,
  axis: 0 | 1,
  minLeg: number,
): WalkCell[] | null => {
  const { comp, ws } = ctx;
  const sides = axis === 0 ? [CARDINALS[3]!, CARDINALS[1]!] : [CARDINALS[2]!, CARDINALS[0]!];
  const span = Math.min(comp.maxX - comp.minX, comp.maxZ - comp.minZ);
  const maxLeg = Math.max(minLeg, Math.floor(span * 0.4));
  const pl = [...ctx.plazaById.values()].find(
    (z) =>
      c.x >= z.bounds.minX && c.x <= z.bounds.maxX && c.z >= z.bounds.minZ && c.z <= z.bounds.maxZ,
  );
  const rays = sides.map((dir) => {
    const anc = pl ? { ...plazaBorderCell(ws, pl, dir, w), y: pl.y } : c;
    return rayFrom(ctx, anc, dir, w, maxLeg);
  });
  if (Math.max(rays[0]!.length, rays[1]!.length) < minLeg) return null;
  const legs = rays.map((ray) => {
    if (ray.length < BRANCH_STUB) return [];
    const r = routeSegment(ws, id, ray.anc, ray.end, w, { startY: ray.anc.y });
    return r.ok ? r.cells : [];
  });
  const back = legs[0]!;
  const ahead = legs[1]!;
  if (Math.max(back.length, ahead.length) <= minLeg) return null;
  const line = back.slice().reverse();
  if (back.length && ahead.length)
    pushLine(line, straightLine(rays[0]!.anc, rays[1]!.anc, rays[0]!.anc.y));
  pushLine(line, ahead);
  return line;
};
/** The axis the main street runs straight along around `i`, or null near a bend. */
const straightAxis = (main: Street, i: number): 0 | 1 | null => {
  const around = main.line.slice(Math.max(0, i - main.width), i + main.width + 1);
  if (around.every((c) => c.z === around[0]!.z)) return 0;
  return around.every((c) => c.x === around[0]!.x) ? 1 : null;
};
/**
 * Where on the main line each branch starts, in ID order. With lots requested, two rows of the
 * deepest lot and a street lie between neighbours: one step along the street from a square (else
 * the middle), then the other side, then two steps. Else, or once the line has no such place
 * left, the branches spread evenly.
 */
const branchSpots = (ctx: NetCtx, main: Street, branches: readonly PathInput[]): number[] => {
  const last = main.line.length - 1;
  const even = branches.map((_, i) => Math.round(((i + 1) / (branches.length + 1)) * last));
  if (ctx.lotDepth === 0) return even;
  const step = 2 * ctx.lotDepth + Math.max(...branches.map((p) => widthOf(ctx, p.rank)));
  const off = (i: number, c: Cell2) =>
    Math.abs(main.line[i]!.x - c.x) + Math.abs(main.line[i]!.z - c.z);
  const squares = [...ctx.plazaById.values()].map(({ center }) =>
    main.line.reduce((best, _, i) => (off(i, center) < off(best, center) ? i : best), 0),
  );
  const roots = squares.length > 0 ? squares : [Math.floor(main.line.length / 2)];
  const spots: number[] = [];
  for (let far = step; far <= last && spots.length < branches.length; far += step) {
    for (const at of roots.flatMap((root) => [root + far, root - far])) {
      const nearest = roots.every((root) => Math.abs(at - root) >= far);
      if (at >= 0 && at <= last && nearest) spots.push(at);
    }
  }
  return even.map((share, i) => spots[i] ?? share);
};
/** Places a branch as near its spot on the main path as the other streets allow. */
const routeBranch = (ctx: NetCtx, main: Street, p: PathInput, at: number) => {
  const w = widthOf(ctx, p.rank);
  for (const minLeg of [3 * BRANCH_STUB, BRANCH_STUB]) {
    for (let off = 0; off < main.line.length; off += 2) {
      for (const idx of off === 0 ? [at] : [at + off, at - off]) {
        const c = main.line[idx];
        const axis = c ? straightAxis(main, idx) : null;
        const line = c && axis !== null ? branchLine(ctx, p.id, w, c, axis, minLeg) : null;
        if (line) return lay(ctx, p.id, p.rank, line);
      }
    }
  }
  return fail('no_frontage', 'no_room_for_branch', { pathId: p.id }).error;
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
const linkPair = (ctx: NetCtx, a: string, b: string): FrontageError | null => {
  const from = cellsOf(ctx, a);
  const to = cellsOf(ctx, b);
  if (connected(ctx.ws, from, to)) return null;
  const ranks = [a, b].flatMap((id) => ctx.pathById.get(id)?.rank ?? []);
  const rank = ranks.sort((x, y) => RANK_ORDER[y] - RANK_ORDER[x])[0] ?? 'local';
  return routeBetween(ctx, `link:${a}:${b}`, rank, from, to);
};
const applyLinks = (ctx: NetCtx, mainId: string | null): FrontageError | null => {
  const pairs = new Map<string, readonly [string, string]>();
  const add = (a: string, refs: readonly string[] = []) => {
    for (const b of refs) {
      if (a === b) continue;
      const pair = compareText(a, b) < 0 ? ([a, b] as const) : ([b, a] as const);
      pairs.set(pair.join('\0'), pair);
    }
  };
  for (const pl of ctx.plazaById.values()) {
    add(pl.id, pl.links);
    if (pl.auto && mainId) add(pl.id, [mainId]);
  }
  for (const pa of ctx.pathById.values()) add(pa.id, pa.links);
  for (const key of [...pairs.keys()].sort(compareText)) {
    const pair = pairs.get(key)!;
    const err = linkPair(ctx, pair[0], pair[1]);
    if (err) return err;
  }
  return null;
};
const validateNet = (
  input: FrontageInput,
  plazasIn: readonly { id: string; links?: readonly string[] }[],
  pathsIn: readonly PathInput[],
) => {
  const ids = new Set<string>();
  for (const pl of plazasIn) {
    if (ids.has(pl.id)) return fail('invalid_input', 'duplicate_plaza', { pathId: pl.id }).error;
    ids.add(pl.id);
  }
  for (const pa of pathsIn) {
    if (ids.has(pa.id)) return fail('invalid_input', 'duplicate_path', { pathId: pa.id }).error;
    ids.add(pa.id);
    if (resolveStreetWidth(input.zone.scale, pa.rank) === null) {
      return fail('rank_scale', 'central_forbidden_in_small', { pathId: pa.id }).error;
    }
    if (pa.rank === 'central' && plazasIn.length === 0) {
      return fail('central_hub', 'central_requires_plaza', { pathId: pa.id }).error;
    }
  }
  for (const el of [...plazasIn, ...pathsIn]) {
    const refs = [...(el.links ?? []), 'from' in el ? el.from : null, 'to' in el ? el.to : null];
    if (refs.some((r) => r && !ids.has(r)))
      return fail('invalid_input', 'unknown_ref', { pathId: el.id }).error;
  }
  return null;
};
const routePaths = (ctx: NetCtx, pathsIn: readonly PathInput[], main: PathInput) => {
  const mainErr = main.from || main.to ? routeExplicit(ctx, main) : routeMain(ctx, main);
  if (mainErr) return mainErr;
  const pend = pathsIn.filter((p) => p.id !== main.id && (p.from || p.to));
  while (pend.length > 0) {
    const i = pend.findIndex((p) =>
      [p.from, p.to].every((r) => !r || ctx.plazaById.has(r) || ctx.streets.has(r)),
    );
    if (i < 0) return fail('invalid_input', 'cyclic_ref', { pathId: pend[0]!.id }).error;
    const err = routeExplicit(ctx, pend.splice(i, 1)[0]!);
    if (err) return err;
  }
  const mainStreet = ctx.streets.get(main.id)!;
  const branches = pathsIn.filter((p) => p.id !== main.id && !p.from && !p.to);
  const spots = branchSpots(ctx, mainStreet, branches);
  for (const [i, p] of branches.entries()) {
    const err = routeBranch(ctx, mainStreet, p, spots[i]!);
    if (err) return err;
  }
  return null;
};
export const solveNetwork = (
  input: FrontageInput,
  lotDepth: number,
): { ok: true; network: Network } | { ok: false; error: FrontageError } => {
  const cutFill = input.maxCutFill ?? DEFAULT_MAX_CUT_FILL;
  const plazasIn = (input.plazas ?? []).slice().sort((a, b) => compareText(a.id, b.id));
  const pathsIn = input.paths.slice().sort((a, b) => compareText(a.id, b.id));
  const bad = validateNet(input, plazasIn, pathsIn);
  if (bad) return { ok: false, error: bad };
  const reqW = Math.max(1, ...pathsIn.map((p) => resolveStreetWidth(input.zone.scale, p.rank)!));
  const comp = findMainComponent(input.grid, reqW, cutFill);
  if (!comp) return fail('no_frontage', 'no_room_for_width', { required: reqW });
  const plazaRes = placePlazas(input.grid, comp, plazasIn, cutFill);
  if (!plazaRes.ok) return plazaRes;
  const ctx: NetCtx = {
    ws: createRouterWorkspace(input.grid, cutFill),
    input,
    comp,
    plazaById: new Map(plazaRes.placed.map((p) => [p.id, p])),
    pathById: new Map(pathsIn.map((p) => [p.id, p])),
    streets: new Map(),
    lotDepth,
  };
  for (const pl of plazaRes.placed) stampPlaza(ctx.ws, pl.bounds, pl.y);
  // The main path is the highest rank; `pathsIn` is in ID order, which breaks ties.
  const main = pathsIn.slice().sort((a, b) => RANK_ORDER[a.rank] - RANK_ORDER[b.rank])[0];
  const err = (main ? routePaths(ctx, pathsIn, main) : null) ?? applyLinks(ctx, main?.id ?? null);
  if (err) return { ok: false, error: err };
  const branches = pathsIn.filter((p) => p !== main && !p.from && !p.to);
  return {
    ok: true,
    network: {
      plazas: plazaRes.placed,
      streets: [...ctx.streets.values()],
      mainId: main?.id ?? null,
      branchIds: new Set(branches.map((p) => p.id)),
    },
  };
};
