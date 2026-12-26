/**
 * The quays of a zone: the land that its waterfront streets build out to the water, at the level
 * of the way it is reached from, and every cell of street or quay that stands at the water.
 */
import { CARDINAL_DIRS, type CardinalDir } from '../access';
import { toWater, type Cell2, type StreetClass } from '../frontage';
import type { LotPlan } from './lots';
import { cellKey } from './surfaceMix';
import type { ZoneGround } from './terrain';

export interface QuayCell extends Cell2 {
  readonly y: number;
  readonly pathId: string;
  /** A step of a water stair, below the way. */
  readonly step?: true;
}

export interface Quay {
  /** The built land between a waterfront way and the water. */
  readonly cells: ReadonlyMap<string, QuayCell>;
  /** Way and quay cells of a waterfront street with water beside them, each towards it. */
  readonly edge: ReadonlyMap<string, QuayCell & { readonly away: CardinalDir }>;
}

/** The way cells of the paths that build a quay, each with its class's quay. */
const waysOf = (
  { publicCells, sides, edges }: LotPlan['frontage'],
  classes: ReadonlyMap<string, StreetClass['waterfront']>,
) => {
  const quays = new Map(edges.map((edge) => [edge.pathId, classes.get(edge.classPathId)]));
  const own = [
    ...publicCells.map((cell) => ({ ...cell, pathId: cell.routeIds.find((id) => quays.get(id)) })),
    ...sides.map((cell) => ({ ...cell, pathId: cell.routeId })),
  ];
  return own.flatMap(({ x, z, y, pathId }) => {
    const quay = pathId === undefined ? undefined : quays.get(pathId);
    return quay ? [{ x, z, y, pathId: pathId!, quay }] : [];
  });
};

export const quayOf = (
  ground: ZoneGround,
  frontage: LotPlan['frontage'],
  classes: ReadonlyMap<string, StreetClass['waterfront']>,
): Quay => {
  const { grid } = ground;
  const all = [...frontage.publicCells, ...frontage.sides];
  const taken = new Set(all.map((cell) => cellKey(cell.x, cell.z)));
  const isWay = (x: number, z: number) => taken.has(cellKey(x, z));
  const ways = waysOf(frontage, classes);
  const built = new Map<string, QuayCell & { readonly run: number }>();
  for (const { quay, ...from } of ways) {
    for (const dir of CARDINAL_DIRS) {
      for (const [run, { x, z }] of (toWater(grid, from, dir, quay, isWay) ?? []).entries()) {
        const key = cellKey(x, z);
        // The nearest way gives the level and the surfaces.
        if (run >= (built.get(key)?.run ?? Infinity)) continue;
        built.set(key, { x, z, y: from.y, pathId: from.pathId, run });
      }
    }
  }
  const wet = (x: number, z: number) => {
    const [dx, dz] = [x - grid.minX, z - grid.minZ];
    if (dx < 0 || dz < 0 || dx >= grid.sizeX || dz >= grid.sizeZ) return false;
    return grid.water[dz * grid.sizeX + dx] !== 0 && !isWay(x, z);
  };
  const edge = [...ways, ...built.values()].flatMap(({ x, z, y, pathId }) => {
    const away = CARDINAL_DIRS.find(({ dx, dz }) => wet(x + dx, z + dz));
    return away ? [[cellKey(x, z), { x, z, y, pathId, away }] as const] : [];
  });
  return { cells: built, edge: new Map(edge) };
};
