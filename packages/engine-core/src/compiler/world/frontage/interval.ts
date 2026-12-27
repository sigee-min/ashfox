/**
 * Where a lot and its doors stand along the finished frontage: the edge or plaza, the side of it,
 * the way it runs there, and stations in cells along it.
 */
import type { SolvedLot, TakenLot } from './lots';
import type { PlacedPlaza } from './topology';
import type {
  Cardinal,
  Cell2,
  FrontInterval,
  PublicCell,
  PublicEdge,
  StreetLot,
  WaterLot,
} from './types';

interface Line {
  readonly edgeId: string;
  /** The way the line runs at `cell`, the point of it nearest there, and its station. */
  readonly at: (cell: Cell2) => { station: number; tangent: Cardinal; on: Cell2 };
}

const apart = (a: Cell2, b: Cell2): number => Math.abs(a.x - b.x) + Math.abs(a.z - b.z);

const nearest = (line: readonly Cell2[], cell: Cell2): number =>
  line.reduce((best, c, i) => (apart(c, cell) < apart(line[best]!, cell) ? i : best), 0);

const alongEdge = (edge: PublicEdge): Line => ({
  edgeId: edge.id,
  at: (cell) => {
    const line = edge.centerline;
    const station = nearest(line, cell);
    const from = line[station + 1] ? line[station]! : line[station - 1]!;
    const to = line[station + 1] ?? line[station]!;
    const tangent = { dx: Math.sign(to.x - from.x), dz: Math.sign(to.z - from.z) } as Cardinal;
    return { station, tangent, on: line[station]! };
  },
});

/** A face of a square runs to the right of the way off it; `away` points from it to the lot. */
const alongPlaza = ({ id, bounds }: PlacedPlaza, away: Cardinal): Line => ({
  edgeId: id,
  at: (cell) => {
    const tangent = { dx: -away.dz, dz: away.dx } as Cardinal;
    const station = tangent.dx !== 0 ? cell.x - bounds.minX : cell.z - bounds.minZ;
    return { station, tangent, on: cell };
  },
});

/** The plaza the lot fronts, else the nearest stretch of its path. */
const lineOf = (
  lot: TakenLot,
  first: Cell2,
  edges: readonly PublicEdge[],
  plazas: readonly PlacedPlaza[],
): Line => {
  const plaza = plazas.find(({ id }) => id === lot.frontPathId);
  if (plaza) {
    const { dx, dz } = lot.entryNormal;
    return alongPlaza(plaza, { dx: -dx, dz: -dz } as Cardinal);
  }
  const gap = ({ centerline }: PublicEdge) => apart(centerline[nearest(centerline, first)]!, first);
  const own = edges.filter((edge) => edge.pathId === lot.frontPathId);
  return alongEdge(own.reduce((best, edge) => (gap(edge) < gap(best) ? edge : best)));
};

/** `now` gives the public cell that stands where a cell of the lot's solve stood. */
export const finishLot = (
  lot: Exclude<SolvedLot, WaterLot>,
  now: (id: string) => PublicCell,
  edges: readonly PublicEdge[],
  plazas: readonly PlacedPlaza[],
): StreetLot => {
  const { walked, front, ...taken } = lot;
  const cells = front.map((cell) => now(cell.id));
  const line = lineOf(lot, cells[0]!, edges, plazas);
  const stations = cells.map((cell) => line.at(cell).station);
  const { tangent, on } = line.at(lot.entryCell);
  const right = (lot.entryCell.x - on.x) * -tangent.dz + (lot.entryCell.z - on.z) * tangent.dx >= 0;
  const interval: FrontInterval = {
    edgeId: line.edgeId,
    side: right ? 1 : -1,
    tangent,
    from: Math.min(...stations),
    to: Math.max(...stations),
  };
  const doors = walked.map(({ targetId, ...door }) => {
    const cell = now(targetId);
    const { station } = line.at(cell);
    return { ...door, targetId: cell.id, station, climb: door.threshold.y - cell.y };
  });
  return { ...taken, frontageId: now(lot.frontageId).id, interval, doors };
};
