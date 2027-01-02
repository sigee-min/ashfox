/**
 * Turns plazas, squares and street lines into the exported records: surfaced cells, junctions
 * where three or more arms meet, crossings, the bands of each class, and one connected distance
 * field (0 on every plaza cell, else the middle of the main path).
 */
import {
  CARDINALS,
  axisOf,
  compareText,
  crossOffsets,
  fail,
  forEachCrossCell,
  gridIndex,
  inGrid,
  isLandCell,
  sideOf,
  stableId,
  waterBeside,
} from './grid';
import { forEachStreetCell, widthAt } from './crossSection';
import type { Network, Street } from './networkState';
import type {
  Bounds2,
  Band,
  Cell2,
  FrontageError,
  FrontageInput,
  PathRank,
  PublicCell,
  PublicEdge,
  SideCell,
  StreetSquare,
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
  readonly sides: readonly SideCell[];
  /** Per street, in the order of the network. */
  readonly crossings: readonly (readonly Cell2[])[];
  readonly rootCell: WalkCell;
}

const at = (grid: UsableGrid, cells: Drafts, x: number, z: number): Draft | undefined =>
  inGrid(grid, x, z) ? cells.get(gridIndex(grid, x, z)) : undefined;

/** A centerline cell with every heading a street leaves it by. */
interface Meeting extends WalkCell {
  readonly headings: ReadonlySet<string>;
  readonly streets: readonly Street[];
  /** The widest of the streets that meet here, where they meet. */
  readonly width: number;
}
export const meetingsOf = (
  grid: UsableGrid,
  streets: readonly Street[],
): ReadonlyMap<number, Meeting> => {
  type Found = WalkCell & {
    headings: Set<string>;
    streets: Street[];
    width: number;
  };
  const out = new Map<number, Found>();
  for (const s of streets) {
    s.line.forEach((c, i) => {
      const key = gridIndex(grid, c.x, c.z);
      const none = { headings: new Set<string>(), streets: [], width: 0 };
      const here = out.get(key) ?? { ...c, ...none };
      out.set(key, here);
      if (!here.streets.includes(s)) here.streets.push(s);
      here.width = Math.max(here.width, widthAt(s.street.profile, s.along[i]!));
      for (const n of [s.line[i - 1], s.line[i + 1]])
        if (n) here.headings.add(`${n.x - c.x},${n.z - c.z}`);
    });
  }
  return out;
};

/** Lays the cells of the plazas and squares. */
const pave = (
  grid: UsableGrid,
  cells: Drafts,
  plazas: readonly { readonly id: string; readonly bounds: Bounds2; readonly y: number }[],
): void => {
  for (const { id, bounds, y } of plazas) {
    for (let z = bounds.minZ; z <= bounds.maxZ; z += 1) {
      for (let x = bounds.minX; x <= bounds.maxX; x += 1) {
        const cell: Draft = { x, z, y, surface: 'plaza', routeIds: [id], networkDistance: -1 };
        cells.set(gridIndex(grid, x, z), cell);
      }
    }
  }
};

const rasterize = (
  grid: UsableGrid,
  net: Network,
  squares: readonly StreetSquare[],
  streets: readonly Street[],
): Drafts => {
  const cells: Drafts = new Map();
  pave(grid, cells, [...net.plazas, ...squares]);
  const onPlaza = (c: WalkCell) => at(grid, cells, c.x, c.z)?.surface === 'plaza';
  for (const s of streets) {
    // Inside a plaza a street adds no ground: its width must not stick out past the border. A
    // slanting run keeps its mouth, or its band would leave the square corner to corner only.
    const put = (x: number, z: number, from: WalkCell, lie: number) => {
      const i = gridIndex(grid, x, z);
      const cur = cells.get(i);
      if (!cur && (lie % 2 === 1 || !onPlaza(from))) {
        const surface = grid.water[i] !== 0 ? 'bridge' : 'street';
        const routeIds = [s.pathId];
        cells.set(i, { x, z, y: from.y, surface, rank: s.rank, routeIds, networkDistance: -1 });
      } else if (cur && !cur.routeIds.includes(s.pathId)) {
        cur.routeIds.push(s.pathId);
      }
    };
    forEachStreetCell(s, 0, put);
  }
  for (const meeting of meetingsOf(grid, streets).values()) {
    if (meeting.headings.size < 3) continue;
    const { lo, hi } = crossOffsets(meeting.width);
    forEachCrossCell(meeting.x, meeting.z, 0, true, lo, hi, (x, z) => {
      const cell = at(grid, cells, x, z);
      if (cell?.surface === 'street') cell.surface = 'junction';
    });
  }
  return cells;
};

/** The street cells next to a junction or plaza, and those the class spaces along the line. */
const markCrossings = (grid: UsableGrid, cells: Drafts, s: Street): Cell2[] => {
  const out: Cell2[] = [];
  const every = s.street.crossingEvery;
  const meeting = (c: WalkCell | undefined) => {
    const surface = c ? at(grid, cells, c.x, c.z)?.surface : undefined;
    return surface === 'junction' || surface === 'plaza';
  };
  s.line.forEach((c, i) => {
    const prev = s.line[i - 1];
    const next = s.line[i + 1];
    // Stripes lie square to the grid, so only a street running along it takes them.
    if ([prev, next].some((n) => n !== undefined && n.x !== c.x && n.z !== c.z)) return;
    const spaced = every !== undefined && i > 0 && i % every === 0;
    if (at(grid, cells, c.x, c.z)?.surface !== 'street') return;
    if (!spaced && !meeting(prev) && !meeting(next)) return;
    const { lo, hi } = crossOffsets(widthAt(s.street.profile, s.along[i]!));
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
  net: Network,
  streets: readonly Street[],
): FrontageError | null => {
  const squares = new Set(net.plazas.map((pl) => pl.id));
  const near = (c: Draft) => CARDINALS.map((d) => at(grid, cells, c.x + d.dx, c.z + d.dz));
  const hubs = new Set<string>();
  for (const c of cells.values()) {
    const around = near(c);
    const pathId = c.routeIds[0];
    if (around.some((n) => n !== undefined && Math.abs(n.y - c.y) > 1))
      return fail('slope', 'adjacent_cell_slope', { pathId }).error;
    if (c.networkDistance < 0) return fail('disconnected', 'reachability', { pathId }).error;
    if ([c, ...around].some((n) => n?.routeIds.some((id) => squares.has(id))))
      for (const id of c.routeIds) hubs.add(id);
  }
  const miss = streets.find((s) => s.rank === 'central' && !hubs.has(s.pathId));
  return miss ? fail('central_hub', 'central_requires_plaza', { pathId: miss.pathId }).error : null;
};

/** The bands of each class beside its way; where two meet, the one nearer its way wins. */
const sidesOf = (input: FrontageInput, cells: Drafts, streets: readonly Street[]): SideCell[] => {
  const { grid, seed } = input;
  const out = new Map<number, SideCell & { readonly step: number }>();
  for (const s of streets) {
    const { curb, shoulder, sidewalk, verge } = s.street;
    const bands: Band[] = [
      ...Array<Band>(curb).fill('curb'),
      ...Array<Band>(shoulder).fill('shoulder'),
      ...Array<Band>(sidewalk).fill('sidewalk'),
      ...Array<Band>(verge).fill('verge'),
    ];
    for (const [step, band] of bands.entries()) {
      const put = (x: number, z: number, from: WalkCell) => {
        if (!inGrid(grid, x, z)) return;
        const i = gridIndex(grid, x, z);
        if (!isLandCell(grid, i) || cells.has(i) || (out.get(i)?.step ?? sideOf(s.street)) <= step)
          return;
        if (waterBeside(grid, x, z) > from.y) return;
        if (at(grid, cells, from.x, from.z)?.surface === 'plaza') return;
        const id = stableId(band, seed, s.pathId, { x, z });
        out.set(i, { id, x, z, y: from.y, routeId: s.pathId, band, step });
      };
      forEachStreetCell(s, step + 1, put);
    }
  }
  return [...out.values()]
    .map(({ step: _, ...cell }) => cell)
    .sort((a, b) => compareText(a.routeId, b.routeId) || a.x - b.x || a.z - b.z);
};

export const assemble = (
  input: FrontageInput,
  net: Network,
  squares: readonly StreetSquare[],
  streets: readonly Street[],
): { ok: true; built: Assembly } | { ok: false; error: FrontageError } => {
  const { grid, seed } = input;
  const cells = rasterize(grid, net, squares, streets);
  const crossings = streets.map((s) => markCrossings(grid, cells, s));
  const main = streets.find((s) => s.pathId === net.mainId);
  const middle = net.plazas[0]?.center ?? main?.line[Math.floor(main.line.length / 2)];
  const root = middle ? at(grid, cells, middle.x, middle.z) : undefined;
  if (!root) return fail('invalid_input', 'empty_network');
  const civic = net.plazas[0]?.id;
  const seeds = [...cells.values()].filter((c) => c.routeIds.some((id) => id === civic));
  flood(grid, cells, seeds.length > 0 ? seeds : [root]);
  const err = check(grid, cells, net, streets);
  if (err) return { ok: false, error: err };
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
  const sides = sidesOf(input, cells, streets);
  return { ok: true, built: { publicMap, publicCells, sides, crossings, rootCell } };
};

export const edgesOf = (
  input: FrontageInput,
  built: Assembly,
  streets: readonly Street[],
): PublicEdge[] =>
  streets.map((s, index) => ({
    id: stableId('edge', input.seed, `${s.pathId}:${index}`, s.line[0]!),
    pathId: s.pathId,
    classPathId: s.classPathId,
    rank: s.rank,
    profile: s.street.profile,
    centerline: s.line,
    along: s.along,
    crossings: built.crossings[index]!,
  }));
