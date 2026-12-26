/**
 * Where the edge rules of a zone may set something. A line is a run of stations, one behind the
 * other: along one side of a street, along the front or a wall of a lot, or round a ring of a
 * square. A station lists the cells that would do, the best first, each with the way out of what
 * it borders.
 */
import type { WorldEdge } from '../../../project/world/intent';
import { CARDINAL_DIRS, type CardinalDir } from '../access';
import type { Bounds2, Cell2, PublicCell, PublicEdge, SideCell, StreetLot } from '../frontage';
import type { LotPlan } from './lots';
import type { Quay } from './quay';
import { cellKey } from './surfaceMix';
import type { ZoneGround } from './terrain';

export type SlotKind = WorldEdge['at'][number];
export interface Slot extends Cell2 {
  readonly away: CardinalDir;
}
export interface Line {
  readonly at: SlotKind;
  readonly stations: readonly (readonly Slot[])[];
  /** The two sides of one stretch share a pair; -1 left, 1 right, 0 for a line without sides. */
  readonly pair: string;
  readonly side: -1 | 0 | 1;
}

/** Half a block of difference in level is a step; a whole block is a drop. */
const DROP_TICKS = 2;

type Frontage = LotPlan['frontage'];

interface Built {
  readonly ground: ZoneGround;
  /** Public cells and side cells by key. */
  readonly ways: ReadonlyMap<string, PublicCell | SideCell>;
}

const builtOf = (ground: ZoneGround, { publicCells, sides }: Frontage): Built => ({
  ground,
  ways: new Map([...sides, ...publicCells].map((cell) => [cellKey(cell.x, cell.z), cell])),
});

const lineOf = (at: SlotKind, pair: string, slots: readonly Slot[]): Line => ({
  at,
  pair,
  side: 0,
  stations: slots.map((slot) => [slot]),
});

/** A quay is level ground to the street beside it: no drop lies between them. */
const withQuay = ({ ground, ways }: Built, quay: Quay): Built => {
  const cells = [...quay.cells].map(([key, { x, z, y, pathId }]) => {
    const cell = { x, z, y, routeId: pathId, id: key, band: 'sidewalk' as const };
    return [key, cell] as const;
  });
  return { ground, ways: new Map([...ways, ...cells]) };
};

/** The drops of a quay towards the water, a line for each side they face, in order along it. */
const quayLines = ({ cells, edge }: Quay, pathIds: ReadonlySet<string>): Line[] =>
  CARDINAL_DIRS.flatMap((away, at) => {
    const own = [...edge.values()]
      .filter((c) => pathIds.has(c.pathId) && c.away === away && cells.has(cellKey(c.x, c.z)))
      .sort((a, b) => (away.dx === 0 ? a.x - b.x || a.z - b.z : a.z - b.z || a.x - b.x));
    const slots = own.map(({ x, z }) => ({ x, z, away }));
    return slots.length > 0 ? [lineOf('drop', `quay:${at}`, slots)] : [];
  });

const indexOf = ({ grid }: ZoneGround, x: number, z: number): number => {
  const [dx, dz] = [x - grid.minX, z - grid.minZ];
  return dx < 0 || dz < 0 || dx >= grid.sizeX || dz >= grid.sizeZ ? -1 : dz * grid.sizeX + dx;
};

/** Whether the ground past a cell lies a block or more under it, or is water. */
const falls = ({ ground, ways }: Built, { x, z }: Cell2, { dx, dz }: CardinalDir, y: number) => {
  if (ways.has(cellKey(x + dx, z + dz))) return false;
  const at = indexOf(ground, x + dx, z + dz);
  if (at < 0) return false;
  return ground.grid.water[at] !== 0 || y - ground.grid.heightTicks[at]! >= DROP_TICKS;
};

/** The centre cell of a stretch that a cell beside it belongs to. */
interface Station {
  readonly edge: number;
  readonly at: number;
}

/** Each cell of the ways of a path, by the nearest centre cell of one of its stretches. */
const stationsOf = (
  edges: readonly PublicEdge[],
  { ways }: Built,
): ReadonlyMap<string, Station> => {
  const found = new Map<string, Station>();
  const queue: (Cell2 & Station & { readonly path: string })[] = [];
  const offer = (x: number, z: number, station: Station, path: string) => {
    const key = cellKey(x, z);
    const way = ways.get(key);
    if (!way || found.has(key)) return;
    const own = 'routeId' in way ? way.routeId === path : way.routeIds.includes(path);
    if (!own) return;
    found.set(key, station);
    queue.push({ x, z, ...station, path });
  };
  edges.forEach(({ centerline, pathId }, edge) =>
    centerline.forEach(({ x, z }, at) => offer(x, z, { edge, at }, pathId)),
  );
  for (const { x, z, edge, at, path } of queue) {
    for (const { dx, dz } of CARDINAL_DIRS) offer(x + dx, z + dz, { edge, at }, path);
  }
  return found;
};

/** The side of the stretch a cell lies on, and the cardinal way out of it. */
const acrossFrom = ({ centerline }: PublicEdge, at: number, { x, z }: Cell2) => {
  const last = centerline.length - 1;
  const [a, b] = [centerline[Math.max(0, at - 1)]!, centerline[Math.min(last, at + 1)]!];
  const [tx, tz] = [b.x - a.x, b.z - a.z];
  const [ox, oz] = [x - centerline[at]!.x, z - centerline[at]!.z];
  const side: -1 | 1 = tx * oz - tz * ox < 0 ? -1 : 1;
  // Square to the stretch on the cell's side: on a slant the offset alone may point along it.
  const away: CardinalDir =
    Math.abs(tx) >= Math.abs(tz)
      ? { dx: 0, dz: tx * side < 0 ? -1 : 1 }
      : { dx: tz * side > 0 ? -1 : 1, dz: 0 };
  return { side, away, reach: Math.abs(ox) + Math.abs(oz) };
};

interface Beside extends Slot {
  readonly edge: number;
  readonly at: number;
  readonly side: -1 | 1;
  readonly reach: number;
  readonly y: number;
  readonly band: SideCell['band'];
}

const besideOf = (built: Built, edges: readonly PublicEdge[], sides: readonly SideCell[]) => {
  const stations = stationsOf(edges, built);
  return sides.flatMap(({ x, z, y, band }): Beside[] => {
    const station = stations.get(cellKey(x, z));
    if (!station) return [];
    const { side, away, reach } = acrossFrom(edges[station.edge]!, station.at, { x, z });
    return [{ x, z, y, band, away, side, reach, ...station }];
  });
};

/** The slot kinds a cell beside a way offers, the outermost cell of its station or not. */
const kindsOf = (
  built: Built,
  { centerline }: PublicEdge,
  cell: Beside,
  outer: boolean,
): SlotKind[] => {
  const kinds: SlotKind[] = [];
  if (cell.band === 'curb' || cell.band === 'verge') kinds.push(cell.band);
  if (!outer) return kinds;
  if (falls(built, cell, cell.away, cell.y)) kinds.push('drop');
  const y = centerline[cell.at]!.y;
  const next = [centerline[cell.at - 1]?.y, centerline[cell.at + 1]?.y];
  if (next.some((other) => other !== undefined && other !== y)) kinds.push('stair');
  if (next.some((other) => other !== undefined && other > y)) kinds.push('stair_foot');
  return kinds;
};

/** The open cell past the outermost cell of a way that stands off its level: a planted step. */
const terraceOf = (built: Built, { x, z, y, away }: Beside): Slot | null => {
  const [tx, tz] = [x + away.dx, z + away.dz];
  if (built.ways.has(cellKey(tx, tz))) return null;
  const at = indexOf(built.ground, tx, tz);
  const level = at < 0 ? y : built.ground.grid.heightTicks[at]!;
  return level === y ? null : { x: tx, z: tz, away };
};

/** The lines along both sides of every stretch, for the slot kinds its cells offer. */
const sideLines = (built: Built, frontage: Frontage, edges: readonly PublicEdge[]): Line[] => {
  const beside = besideOf(built, edges, frontage.sides);
  const outer = new Map<string, number>();
  const stationKey = ({ edge, side, at }: Beside) => `${edge}:${side}:${at}`;
  for (const cell of beside)
    outer.set(stationKey(cell), Math.max(outer.get(stationKey(cell)) ?? 0, cell.reach));
  const lines = new Map<string, { line: Omit<Line, 'stations'>; at: Map<number, Slot[]> }>();
  const add = (kind: SlotKind, cell: Beside, slot: Slot) => {
    const { edge, side, at } = cell;
    const key = `${edge}:${side}:${kind}`;
    let line = lines.get(key);
    if (!line) {
      line = { line: { at: kind, pair: `${edge}:${kind}`, side }, at: new Map() };
      lines.set(key, line);
    }
    const station = line.at.get(at) ?? [];
    line.at.set(at, station);
    station.push(slot);
  };
  // The farthest cell of a station first: a tree stands back from the way.
  for (const cell of [...beside].sort((a, b) => b.reach - a.reach || a.x - b.x || a.z - b.z)) {
    const isOuter = outer.get(stationKey(cell)) === cell.reach;
    const slot = { x: cell.x, z: cell.z, away: cell.away };
    for (const kind of kindsOf(built, edges[cell.edge]!, cell, isOuter)) add(kind, cell, slot);
    const terrace = isOuter ? terraceOf(built, cell) : null;
    if (terrace) add('terrace', cell, terrace);
  }
  return [...lines.values()].map(({ line, at }) => ({
    ...line,
    stations: [...at.keys()].sort((a, b) => a - b).map((station) => at.get(station)!),
  }));
};

/** The corners of the bands where streets meet: beside a junction only across a corner. */
const cornerLines = (built: Built, { sides }: Frontage): Line[] => {
  const meets = (x: number, z: number) => {
    const cell = built.ways.get(cellKey(x, z));
    return cell !== undefined && 'surface' in cell && cell.surface === 'junction';
  };
  return sides.flatMap(({ x, z, id }) => {
    if (CARDINAL_DIRS.some(({ dx, dz }) => meets(x + dx, z + dz))) return [];
    const across = [-1, 1].flatMap((dx) => [-1, 1].map((dz) => ({ dx, dz })));
    const corner = across.find(({ dx, dz }) => meets(x + dx, z + dz));
    if (!corner) return [];
    const away: CardinalDir = { dx: corner.dx < 0 ? 1 : -1, dz: 0 };
    return [{ at: 'corner' as const, pair: id, side: 0 as const, stations: [[{ x, z, away }]] }];
  });
};

/** The lines along every street of a zone, by the path whose class gives the street its edges. */
export const streetLines = (
  ground: ZoneGround,
  frontage: Frontage,
  quay: Quay,
): ReadonlyMap<string, readonly Line[]> => {
  const built = withQuay(builtOf(ground, frontage), quay);
  const classes = new Set(frontage.edges.map((edge) => edge.classPathId));
  return new Map(
    [...classes].map((classPathId) => {
      const edges = frontage.edges.filter((edge) => edge.classPathId === classPathId);
      const paths = new Set(edges.map((edge) => edge.pathId));
      const sides = frontage.sides.filter((cell) => paths.has(cell.routeId));
      const own = { ...frontage, sides };
      const lines = [...sideLines(built, own, edges), ...cornerLines(built, own)];
      return [classPathId, [...lines, ...quayLines(quay, paths)]] as const;
    }),
  );
};

/** The cells outside a box along one of its sides, in a row. */
export const rowBeyond = (b: Bounds2, away: CardinalDir, gap: number): Slot[] => {
  const along = away.dx === 0;
  const [from, to] = along ? [b.minX, b.maxX] : [b.minZ, b.maxZ];
  const edge = along ? (away.dz < 0 ? b.minZ : b.maxZ) : away.dx < 0 ? b.minX : b.maxX;
  const out = edge + (along ? away.dz : away.dx) * gap;
  return Array.from({ length: to - from + 1 }, (_, i) =>
    along ? { x: from + i, z: out, away } : { x: out, z: from + i, away },
  );
};

/**
 * The lines of one lot: its front, the last row before the street that its house is set back
 * from, and the foot of each of its walls.
 */
export const lotLines = (ground: ZoneGround, frontage: Frontage, lot: StreetLot): Line[] => {
  const { ways } = builtOf(ground, frontage);
  const { footprintBounds: house, entryNormal, id } = lot;
  let front: Slot[] = [];
  for (let gap = 1; ; gap += 1) {
    const row = rowBeyond(house, entryNormal, gap);
    if (row.some(({ x, z }) => ways.has(cellKey(x, z))) || gap > 64) break;
    front = row;
  }
  // The wall foot looks back at the house it stands against.
  const walls = CARDINAL_DIRS.map((side) =>
    rowBeyond(house, side, 1).filter(({ x, z }) => !ways.has(cellKey(x, z))),
  );
  return [
    ...(front.length > 0 ? [lineOf('lot', id, front)] : []),
    ...walls.map((wall, at) => lineOf('wall_foot', `${id}:${at}`, wall)),
  ];
};

/** The cells round the edge of a box, clockwise from its least corner, each looking outwards. */
const roundOf = ({ minX, minZ, maxX, maxZ }: Bounds2): Slot[] => {
  const span = (from: number, to: number) =>
    Array.from({ length: Math.max(0, to - from) }, (_, i) => from + i);
  return [
    ...span(minX, maxX).map((x) => ({ x, z: minZ, away: CARDINAL_DIRS[0]! })),
    ...span(minZ, maxZ).map((z) => ({ x: maxX, z, away: CARDINAL_DIRS[1]! })),
    ...span(minX, maxX).map((x) => ({ x: maxX + minX - x, z: maxZ, away: CARDINAL_DIRS[2]! })),
    ...span(minZ, maxZ).map((z) => ({ x: minX, z: maxZ + minZ - z, away: CARDINAL_DIRS[3]! })),
  ];
};

/**
 * One ring of a square: its cells, and its four corners apart. `open` keeps that much free on
 * both sides of where a street or a walk crosses the ring.
 */
export const ringLines = (
  box: Bounds2,
  pair: string,
  crosses: (slot: Slot) => boolean,
  open: number,
): Line[] => {
  const ring = roundOf(box);
  const gaps = ring.filter(crosses);
  const free = ring.filter(
    (slot) => !gaps.some((gap) => Math.abs(gap.x - slot.x) + Math.abs(gap.z - slot.z) <= open),
  );
  const corner = ({ x, z }: Slot) =>
    (x === box.minX || x === box.maxX) && (z === box.minZ || z === box.maxZ);
  return [
    lineOf('curb', pair, free),
    lineOf(
      'corner',
      pair,
      free.filter((slot) => corner(slot)),
    ),
  ];
};
