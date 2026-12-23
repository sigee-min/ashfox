/**
 * Turns plazas and street lines into the exported records: surfaced cells, crossings, shoulders,
 * one connected distance field (0 on every plaza cell, else the middle of the main path) and
 * fixtures. Branches are trimmed by shortening their line and assembling again, so nothing of a
 * removed stretch is left.
 */
import {
  BRANCH_STUB,
  BRANCH_TAIL,
  CARDINALS,
  axisOf,
  compareText,
  crossOffsets,
  fail,
  forEachCrossCell,
  forEachStreetCell,
  gridIndex,
  inGrid,
  isLandCell,
  shoulderForRank,
  stableId,
  waterBeside,
} from './grid';
import type { Network, Street } from './network';
import type {
  Bounds2,
  Cell2,
  FixturePlacement,
  FrontageError,
  FrontageInput,
  LotBoundary,
  PathRank,
  PublicCell,
  PublicEdge,
  ShoulderCell,
  UsableGrid,
  WalkCell,
} from './types';

interface Draft extends WalkCell {
  surface: PublicCell['surface'];
  rank?: PathRank;
  readonly routeIds: string[];
  networkDistance: number;
}
type Drafts = Map<number, Draft>;
export interface Assembly {
  readonly publicMap: ReadonlyMap<number, PublicCell>;
  readonly publicCells: readonly PublicCell[];
  readonly shoulders: readonly ShoulderCell[];
  readonly crossings: ReadonlyMap<string, readonly Cell2[]>;
  readonly rootCell: WalkCell;
}

const at = (grid: UsableGrid, cells: Drafts, x: number, z: number): Draft | undefined =>
  inGrid(grid, x, z) ? cells.get(gridIndex(grid, x, z)) : undefined;
const rasterize = (grid: UsableGrid, net: Network, streets: readonly Street[]): Drafts => {
  const cells: Drafts = new Map();
  for (const pl of net.plazas) {
    for (let z = pl.bounds.minZ; z <= pl.bounds.maxZ; z += 1) {
      for (let x = pl.bounds.minX; x <= pl.bounds.maxX; x += 1) {
        const routeIds = [pl.id];
        const cell: Draft = { x, z, y: pl.y, surface: 'plaza', routeIds, networkDistance: -1 };
        cells.set(gridIndex(grid, x, z), cell);
      }
    }
  }
  for (const s of streets) {
    const { lo, hi } = crossOffsets(s.width);
    // Inside a plaza a street adds no ground: its width must not stick out past the border.
    const put = (x: number, z: number, from: WalkCell) => {
      const i = gridIndex(grid, x, z);
      const cur = cells.get(i);
      if (!cur && at(grid, cells, from.x, from.z)?.surface !== 'plaza') {
        const surface = grid.water[i] !== 0 ? 'bridge' : 'street';
        const routeIds = [s.pathId];
        cells.set(i, { x, z, y: from.y, surface, rank: s.rank, routeIds, networkDistance: -1 });
      } else if (cur && !cur.routeIds.includes(s.pathId)) {
        cur.routeIds.push(s.pathId);
        if (cur.surface !== 'plaza' && cur.surface !== 'bridge') cur.surface = 'junction';
      }
    };
    for (const piece of s.pieces) forEachStreetCell(piece, lo, hi, put);
  }
  return cells;
};
/** Turns the street cells next to a junction or plaza into crossings. */
const markCrossings = (grid: UsableGrid, cells: Drafts, s: Street): Cell2[] => {
  const { lo, hi } = crossOffsets(s.width);
  const out: Cell2[] = [];
  const meeting = (c: WalkCell | undefined) => {
    const surface = c ? at(grid, cells, c.x, c.z)?.surface : undefined;
    return surface === 'junction' || surface === 'plaza';
  };
  s.line.forEach((c, i) => {
    const prev = s.line[i - 1];
    const next = s.line[i + 1];
    if (at(grid, cells, c.x, c.z)?.surface !== 'street' || !(meeting(prev) || meeting(next)))
      return;
    const axis = (prev && axisOf(prev, c) === 0) || (next && axisOf(c, next) === 0) ? 0 : 1;
    forEachCrossCell(c.x, c.z, axis, false, lo, hi, (x, z) => {
      const cell = at(grid, cells, x, z);
      if (cell?.surface !== 'street') return;
      cell.surface = 'crossing';
      out.push({ x, z });
    });
  });
  return out.sort((a, b) => a.x - b.x || a.z - b.z);
};
const flood = (grid: UsableGrid, cells: Drafts, seeds: readonly Draft[]): void => {
  for (const c of cells.values()) c.networkDistance = -1;
  for (const c of seeds) c.networkDistance = 0;
  const q = seeds.slice();
  for (let h = 0; h < q.length; h += 1) {
    const cur = q[h]!;
    for (const d of CARDINALS) {
      const next = at(grid, cells, cur.x + d.dx, cur.z + d.dz);
      if (!next || next.networkDistance >= 0 || Math.abs(next.y - cur.y) > 1) continue;
      next.networkDistance = cur.networkDistance + 1;
      q.push(next);
    }
  }
};
const check = (
  grid: UsableGrid,
  cells: Drafts,
  streets: readonly Street[],
): FrontageError | null => {
  const near = (c: Draft) => CARDINALS.map((d) => at(grid, cells, c.x + d.dx, c.z + d.dz));
  const hubs = new Set<string>();
  for (const c of cells.values()) {
    const around = near(c);
    const pathId = c.routeIds[0];
    if (around.some((n) => n !== undefined && Math.abs(n.y - c.y) > 1))
      return fail('slope', 'adjacent_cell_slope', { pathId }).error;
    if (c.networkDistance < 0) return fail('disconnected', 'reachability', { pathId }).error;
    if ([c, ...around].some((n) => n?.surface === 'plaza'))
      for (const id of c.routeIds) hubs.add(id);
  }
  const miss = streets.find((s) => s.rank === 'central' && !hubs.has(s.pathId));
  return miss ? fail('central_hub', 'central_requires_plaza', { pathId: miss.pathId }).error : null;
};
const shouldersOf = (
  input: FrontageInput,
  cells: Drafts,
  streets: readonly Street[],
): ShoulderCell[] => {
  const { grid, seed } = input;
  const out = new Map<number, ShoulderCell>();
  for (const s of streets) {
    const sw = shoulderForRank(s.rank);
    if (sw === 0) continue;
    const { lo, hi } = crossOffsets(s.width);
    const put = (x: number, z: number, from: WalkCell) => {
      if (!inGrid(grid, x, z)) return;
      const i = gridIndex(grid, x, z);
      if (!isLandCell(grid, i) || cells.has(i) || out.has(i)) return;
      if (waterBeside(grid, x, z) > from.y) return;
      if (at(grid, cells, from.x, from.z)?.surface === 'plaza') return;
      const id = stableId('shoulder', seed, s.pathId, { x, z });
      out.set(i, { id, x, z, y: from.y, routeId: s.pathId });
    };
    for (const piece of s.pieces) forEachStreetCell(piece, lo - sw, hi + sw, put);
  }
  return [...out.values()].sort(
    (a, b) => compareText(a.routeId, b.routeId) || a.x - b.x || a.z - b.z,
  );
};
export const assemble = (
  input: FrontageInput,
  net: Network,
  streets: readonly Street[],
): { ok: true; built: Assembly } | { ok: false; error: FrontageError } => {
  const { grid, seed } = input;
  const cells = rasterize(grid, net, streets);
  const crossings = new Map<string, Cell2[]>();
  for (const s of streets)
    crossings.set(s.pathId, s.rank === 'access' ? [] : markCrossings(grid, cells, s));
  const main = streets.find((s) => s.pathId === net.mainId);
  const middle = net.plazas[0]?.center ?? main?.line[Math.floor(main.line.length / 2)];
  const root = middle ? at(grid, cells, middle.x, middle.z) : undefined;
  if (!root) return fail('invalid_input', 'empty_network');
  flood(grid, cells, [root]);
  const err = check(grid, cells, streets);
  if (err) return { ok: false, error: err };
  const squares = [...cells.values()].filter((c) => c.surface === 'plaza');
  if (squares.length > 0) flood(grid, cells, squares);
  const publicMap = new Map<number, PublicCell>();
  for (const [i, c] of cells) {
    const routeIds = c.routeIds.slice().sort(compareText);
    const id = stableId(c.surface, seed, routeIds[0]!, c);
    publicMap.set(i, { ...c, id, routeIds });
  }
  const publicCells = [...publicMap.values()].sort(
    (a, b) => a.networkDistance - b.networkDistance || a.x - b.x || a.z - b.z,
  );
  const rootCell = { x: root.x, z: root.z, y: root.y };
  const shoulders = shouldersOf(input, cells, streets);
  return { ok: true, built: { publicMap, publicCells, shoulders, crossings, rootCell } };
};
const fixturesOf = (input: FrontageInput, built: Assembly, s: Street): FixturePlacement[] => {
  const spacing = input.fixtureSpacing;
  const out: FixturePlacement[] = [];
  if (spacing === undefined) return out;
  const seen = new Set<number>();
  for (const c of s.line) {
    const cell = built.publicMap.get(gridIndex(input.grid, c.x, c.z));
    if (!cell || (cell.surface !== 'street' && cell.surface !== 'bridge')) continue;
    const { x, z, y, networkDistance } = cell;
    if (networkDistance % spacing !== 0 || seen.has(networkDistance)) continue;
    seen.add(networkDistance);
    const id = stableId('fixture', input.seed, s.pathId, cell);
    out.push({ id, x, z, y, pathId: s.pathId, networkDistance });
  }
  return out;
};
export const edgesOf = (
  input: FrontageInput,
  built: Assembly,
  streets: readonly Street[],
): PublicEdge[] =>
  streets.map((s) => ({
    id: stableId('edge', input.seed, s.pathId, s.line[0]!),
    pathId: s.pathId,
    rank: s.rank,
    width: s.width,
    centerline: s.line,
    crossings: built.crossings.get(s.pathId)!,
    fixtures: fixturesOf(input, built, s),
  }));
/** A line cell is alongside a lot when the lot lies within one street width straight across. */
const alongside = (b: Bounds2, c: Cell2, width: number): boolean => {
  const dx = Math.max(b.minX - c.x, c.x - b.maxX);
  const dz = Math.max(b.minZ - c.z, c.z - b.maxZ);
  return Math.min(dx, dz) <= 0 && Math.max(dx, dz) <= width;
};
/**
 * Keeps a branch between its outermost houses and junctions on both sides. Every branch reaches
 * the main street by itself, so a crossing of two branches holds neither of them open.
 */
const trim = (
  grid: UsableGrid,
  built: Assembly,
  branches: ReadonlySet<string>,
  s: Street,
  lots: readonly LotBoundary[],
): Street => {
  const { lo, hi } = crossOffsets(s.width);
  const end = s.line.length - 1;
  let first = end;
  let last = 0;
  s.line.forEach((c, i) => {
    const axis = i > 0 ? axisOf(s.line[i - 1]!, c) : axisOf(c, s.line[1]!);
    const joins = !forEachCrossCell(c.x, c.z, axis, false, lo, hi, (x, z) => {
      const ids = built.publicMap.get(gridIndex(grid, x, z))?.routeIds ?? [];
      return ids.every((id) => branches.has(id));
    });
    const house = lots.some((l) => alongside(l.bounds, c, s.width));
    if (!joins && !house) return;
    first = Math.min(first, i - (house ? BRANCH_TAIL : 0));
    last = Math.max(last, i + (house ? BRANCH_TAIL : 0));
  });
  if (lots.length === 0) {
    const short = Math.max(0, last + BRANCH_STUB - end);
    last += BRANCH_STUB;
    first -= short;
  }
  const line = s.line.slice(Math.max(0, first), Math.min(end, last) + 1);
  return { ...s, line, pieces: [line] };
};
export const trimBranches = (
  grid: UsableGrid,
  built: Assembly,
  net: Network,
  lots: readonly LotBoundary[],
): Street[] =>
  net.streets.map((s) =>
    net.branchIds.has(s.pathId)
      ? trim(
          grid,
          built,
          net.branchIds,
          s,
          lots.filter((l) => l.support !== 'water' && l.frontPathId === s.pathId),
        )
      : s,
  );
