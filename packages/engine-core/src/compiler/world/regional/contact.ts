/**
 * The ground that buildings change, one entry per cell. Where a column of a house rests on the
 * ground, the ground is brought to its level; beside those columns and under what overhangs,
 * higher ground is cut back to it. Every other cell keeps the terrain, and water stays.
 * A structure's foundation faces the columns that carry it and the higher ones that hold back
 * its cut.
 */
import type { Bounds2, LotBoundary } from '../frontage';
import { cellKey, mixLayer } from './surfaceMix';
import { worldCell, type StructureShape } from './shape';
import type { ZoneGround } from './terrain';
import type { ContactCell, PlacedStructure, PlanSurface } from './types';

/** A lot with what stands on it. */
export interface StandingLot {
  readonly structure: PlacedStructure;
  readonly shape: StructureShape;
  readonly lot: LotBoundary;
  readonly foundation?: PlanSurface;
}

const SIDES = [
  [1, 0],
  [-1, 0],
  [0, 1],
  [0, -1],
] as const;

/** The column of a dry cell of the grid, -1 elsewhere. */
const dryAt = ({ grid }: ZoneGround, x: number, z: number): number => {
  const { minX, minZ, sizeX, sizeZ, water } = grid;
  if (x < minX || x >= minX + sizeX || z < minZ || z >= minZ + sizeZ) return -1;
  const at = (z - minZ) * sizeX + (x - minX);
  return water[at] ? -1 : at;
};

/** A cell a building set, with the foundation of that building. */
interface Worked {
  readonly cell: ContactCell;
  readonly foundation: PlanSurface;
}

/**
 * Faces the worked cells that bear and the dry neighbours standing higher than any worked cell.
 * Runs when every lot has set its levels. `groundAt` is the terrain tick of a dry cell.
 */
const faceWorked = (
  cells: Map<string, ContactCell>,
  worked: Iterable<Worked>,
  seed: number,
  groundAt: (x: number, z: number) => number | undefined,
): void => {
  const face = (cell: ContactCell, surface: PlanSurface) => {
    const material = mixLayer(seed, surface, cell.x, cell.z, 0);
    cells.set(cellKey(cell.x, cell.z), { ...cell, face: { paving: surface.id, material } });
  };
  for (const { cell, foundation } of worked) {
    const { y, bearing } = cells.get(cellKey(cell.x, cell.z))!;
    if (bearing) face({ ...cell, y, bearing }, foundation);
    for (const [dx, dz] of SIDES) {
      const x = cell.x + dx;
      const z = cell.z + dz;
      const height = groundAt(x, z);
      if (height === undefined) continue;
      const beside = cells.get(cellKey(x, z)) ?? { x, z, y: height, bearing: false };
      if (beside.y > y) face(beside, foundation);
    }
  }
};

export const contactCells = (
  ground: ZoneGround,
  sites: readonly StandingLot[],
  seed: number,
): ContactCell[] => {
  const { heightTicks } = ground.grid;
  const cells = new Map<string, ContactCell>();
  const worked = new Map<string, Worked>();
  let foundation: PlanSurface | undefined;
  const put = (x: number, z: number, y: number, bearing: boolean) => {
    const at = dryAt(ground, x, z);
    if (at < 0) return;
    const held = cells.get(cellKey(x, z));
    if (held?.bearing || (!bearing && heightTicks[at]! <= y)) return;
    const level = bearing ? y : Math.min(y, held?.y ?? y);
    const cell = { x, z, y: level, bearing };
    cells.set(cellKey(x, z), cell);
    if (foundation) worked.set(cellKey(x, z), { cell, foundation });
  };
  /** Cuts higher ground in `box` down to `y`; lower ground stays. */
  const cut = (box: Bounds2, y: number) => {
    for (let z = box.minZ; z <= box.maxZ; z += 1) {
      for (let x = box.minX; x <= box.maxX; x += 1) put(x, z, y, false);
    }
  };
  for (const site of sites) {
    const { structure, shape, lot } = site;
    if (lot.support === 'water') continue;
    foundation = site.foundation;
    const { y } = structure.origin;
    // The porches are walked on, so the ground holds them as it holds a wall.
    for (const cell of [...shape.bearing, ...shape.ports.flatMap((port) => port.porch)]) {
      const { x, z } = worldCell(structure, cell);
      put(x, z, y, true);
      cut({ minX: x - 1, maxX: x + 1, minZ: z - 1, maxZ: z + 1 }, y);
    }
    cut(structure.footprint, y);
  }
  faceWorked(cells, worked.values(), seed, (x, z) => {
    const at = dryAt(ground, x, z);
    return at < 0 ? undefined : heightTicks[at]!;
  });
  return [...cells.values()];
};
