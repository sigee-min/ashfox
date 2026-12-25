/**
 * The ground that buildings change, one entry per cell. Where a column of a house rests on the
 * ground, the ground is brought to its level; beside those columns and under what overhangs,
 * higher ground is cut back to it. Every other cell keeps the terrain, and water stays.
 */
import type { Bounds2, LotBoundary } from '../frontage';
import { cellKey } from './surfaceMix';
import { worldCell, type StructureShape } from './shape';
import type { ZoneGround } from './terrain';
import type { ContactCell, PlacedStructure } from './types';

/** A lot with what stands on it. */
export interface StandingLot {
  readonly structure: PlacedStructure;
  readonly shape: StructureShape;
  readonly lot: LotBoundary;
}

export const contactCells = (ground: ZoneGround, sites: readonly StandingLot[]): ContactCell[] => {
  const { minX, minZ, sizeX, sizeZ, water, heightTicks } = ground.grid;
  const cells = new Map<string, ContactCell>();
  const put = (x: number, z: number, y: number, bearing: boolean) => {
    if (x < minX || x >= minX + sizeX || z < minZ || z >= minZ + sizeZ) return;
    const at = (z - minZ) * sizeX + (x - minX);
    const held = cells.get(cellKey(x, z));
    if (water[at] || held?.bearing || (!bearing && heightTicks[at]! <= y)) return;
    const level = bearing ? y : Math.min(y, held?.y ?? y);
    cells.set(cellKey(x, z), { x, z, y: level, bearing });
  };
  /** Cuts higher ground in `box` down to `y`; lower ground stays. */
  const cut = (box: Bounds2, y: number) => {
    for (let z = box.minZ; z <= box.maxZ; z += 1) {
      for (let x = box.minX; x <= box.maxX; x += 1) put(x, z, y, false);
    }
  };
  for (const { structure, shape, lot } of sites) {
    if (lot.support === 'water') continue;
    const { y } = structure.origin;
    // The porches are walked on, so the ground holds them as it holds a wall.
    for (const cell of [...shape.bearing, ...shape.ports.flatMap((port) => port.porch)]) {
      const { x, z } = worldCell(structure, cell);
      put(x, z, y, true);
      cut({ minX: x - 1, maxX: x + 1, minZ: z - 1, maxZ: z + 1 }, y);
    }
    cut(structure.footprint, y);
  }
  return [...cells.values()];
};
