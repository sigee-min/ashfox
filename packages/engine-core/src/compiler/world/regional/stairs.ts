import { groundLine } from '../support';
/**
 * The water stairs of a quay: beside what berths along its street, a run of the edge is stepped
 * down from the way to the water.
 */
import { CARDINAL_DIRS, type CardinalDir } from '../access';
import type { Bounds2, Cell2 } from '../frontage';
import type { Quay, QuayCell } from './quay';
import { RESERVED, type Reservations } from './reserve';
import { cellKey } from './surfaceMix';

/** A thing that floats at or stands on the shore of a street that states water stairs. */
export interface Berth {
  readonly pathId: string;
  readonly footprint: Bounds2;
  readonly width: number;
}

type EdgeCell = QuayCell & { readonly away: CardinalDir };

/** The cells a stair from a run of the edge takes, each at its level; null where it cannot go. */
const flightFrom = (
  { cells, edge }: Quay,
  { ground, mask, index }: Reservations,
  start: EdgeCell,
  width: number,
): QuayCell[] | null => {
  const { dx, dz } = start.away;
  const water = groundLine(ground.grid, index(start.x + dx, start.z + dz));
  const closed = RESERVED.walk | RESERVED.sight | RESERVED.house | RESERVED.taken;
  const flight: QuayCell[] = [];
  for (let k = 0; k < width; k += 1) {
    const [x, z] = [start.x - k * dz, start.z + k * dx];
    const head = edge.get(cellKey(x, z));
    if (head?.away !== start.away || head.y !== start.y) return null;
    // Open water in front: a stair under a jetty's deck or behind a hull leads nowhere.
    if (mask[index(x + dx, z + dz)]! & RESERVED.taken) return null;
    // A tick a cell from just over the water up to the way.
    for (let i = 0; i < start.y - water - 1; i += 1) {
      const cell = cells.get(cellKey(x - i * dx, z - i * dz));
      if (!cell || cell.step || mask[index(cell.x, cell.z)]! & closed) return null;
      flight.push({ ...cell, y: water + 1 + i, step: true });
    }
  }
  return flight.length > 0 ? flight : null;
};

/**
 * Cuts a stair beside each berth: the nearest run of the edge of its street that has the room.
 * The steps end the edge there.
 */
export const cutSteps = (quay: Quay, reserved: Reservations, berths: readonly Berth[]): Quay => {
  const [cells, edge] = [new Map(quay.cells), new Map(quay.edge)];
  for (const { pathId, footprint, width } of berths) {
    const [x, z] = [(footprint.minX + footprint.maxX) / 2, (footprint.minZ + footprint.maxZ) / 2];
    const off = (cell: Cell2) => Math.abs(cell.x - x) + Math.abs(cell.z - z);
    const starts = [...edge.values()]
      .filter((cell) => cell.pathId === pathId)
      .sort((a, b) => off(a) - off(b) || a.x - b.x || a.z - b.z);
    for (const start of starts) {
      const flight = flightFrom({ cells, edge }, reserved, start, width);
      if (!flight) continue;
      // A stair already there serves this berth too.
      const served = flight.some(({ x, z }) =>
        CARDINAL_DIRS.some(({ dx, dz }) => cells.get(cellKey(x + dx, z + dz))?.step),
      );
      for (const step of served ? [] : flight) {
        const key = cellKey(step.x, step.z);
        cells.set(key, step);
        edge.delete(key);
        const at = reserved.index(step.x, step.z);
        reserved.level[at] = step.y;
        reserved.mask[at]! |= RESERVED.walk;
      }
      break;
    }
  }
  return { cells, edge };
};
