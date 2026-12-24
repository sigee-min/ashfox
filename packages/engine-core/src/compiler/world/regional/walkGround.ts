/**
 * What the access solver walks on in one zone: the terrain with the contact of each building,
 * streets and shoulders at their height, structures as solid volumes. Also the water check of a
 * lot.
 */
import type { AccessFailureReason, AccessTerrain, AccessVolume, WalkCell } from '../access';
import type { LotBoundary, PublicCell } from '../frontage';
import type { ShapePort, StructureShape } from './shape';
import type { ZoneGround } from './terrain';
import type { ContactCell, PlacedStructure } from './types';

/** A lot with what stands on it. */
export interface StandingLot {
  readonly structure: PlacedStructure;
  readonly port: ShapePort;
  readonly shape: StructureShape;
  readonly lot: LotBoundary;
}

export type DoorObstacle = WalkCell & {
  readonly reason: AccessFailureReason | 'below-water';
  readonly sourceId?: string;
};

/** The first water beside a lot that stands higher than its level ground; none afloat. */
export const wetCell = (ground: ZoneGround, lot: LotBoundary): DoorObstacle | null => {
  if (lot.support === 'water') return null;
  const { minX, minZ, sizeX, sizeZ, water, waterLevelTicks } = ground.grid;
  const { bounds } = lot;
  const lastZ = Math.min(minZ + sizeZ - 1, bounds.maxZ + 1);
  const lastX = Math.min(minX + sizeX - 1, bounds.maxX + 1);
  for (let z = Math.max(minZ, bounds.minZ - 1); z <= lastZ; z += 1) {
    for (let x = Math.max(minX, bounds.minX - 1); x <= lastX; x += 1) {
      const index = (z - minZ) * sizeX + (x - minX);
      const level = waterLevelTicks[index]!;
      if (water[index] && level > lot.padTick) return { x, z, y: level, reason: 'below-water' };
    }
  }
  return null;
};

const columnsOf = (site: StandingLot): AccessVolume[] => {
  const { structure, port, shape, lot } = site;
  const { footprint, origin } = structure;
  const out: AccessVolume[] = [];
  const bounds = { minY: origin.y + shape.minTick, maxY: origin.y + shape.maxTick };
  const open = new Set<string>();
  // The threshold lanes stay free: the doorway cells on the edge of the footprint.
  if (lot.support !== 'water') {
    const { entryCell, entryNormal: inward } = lot;
    const hi = Math.floor(port.width / 2);
    for (let lane = 0; lane < port.width; lane += 1) {
      const across = hi - lane;
      open.add(`${entryCell.x - inward.dz * across},${entryCell.z + inward.dx * across}`);
    }
  }
  for (let x = footprint.minX; x <= footprint.maxX; x += 1) {
    for (let z = footprint.minZ; z <= footprint.maxZ; z += 1) {
      if (open.has(`${x},${z}`)) continue;
      const column = { minX: x, maxX: x, minZ: z, maxZ: z, ...bounds };
      out.push({ id: structure.id, bounds: column });
    }
  }
  return out;
};

export const walkGround = (
  ground: ZoneGround,
  streets: {
    readonly publicCells: readonly PublicCell[];
    readonly shoulders: readonly WalkCell[];
  },
  sites: readonly StandingLot[],
  contacts: readonly ContactCell[],
): { readonly terrain: AccessTerrain; readonly volumes: readonly AccessVolume[] } => {
  const { minX, minZ, sizeX, sizeZ, water, heightTicks, waterLevelTicks } = ground.grid;
  const heights = Int32Array.from(heightTicks);
  const at = (x: number, z: number) => (z - minZ) * sizeX + (x - minX);
  for (const { x, z, y } of contacts) heights[at(x, z)] = y;
  const streetLevel = new Map(streets.publicCells.map((cell) => [cell.id, cell.y]));
  // A walk may cut through its own lot down to the level of its ends; only its cells change.
  for (const { lot } of sites) {
    if (lot.support === 'water') continue;
    const low = Math.min(lot.padTick, streetLevel.get(lot.frontageId) ?? lot.padTick);
    for (let z = lot.bounds.minZ; z <= lot.bounds.maxZ; z += 1) {
      for (let x = lot.bounds.minX; x <= lot.bounds.maxX; x += 1) {
        if (!water[at(x, z)]) heights[at(x, z)] = Math.min(heights[at(x, z)]!, low);
      }
    }
  }
  for (const cell of [...streets.shoulders, ...streets.publicCells]) {
    heights[at(cell.x, cell.z)] = cell.y;
  }
  const bounds = { minX, minZ, maxX: minX + sizeX - 1, maxZ: minZ + sizeZ - 1 };
  const sample = (x: number, z: number) => {
    if (x < bounds.minX || x > bounds.maxX || z < bounds.minZ || z > bounds.maxZ) return null;
    const index = at(x, z);
    return {
      groundY: heights[index]!,
      waterY: water[index] ? waterLevelTicks[index]! : null,
    };
  };
  return { terrain: { bounds, sample }, volumes: sites.flatMap(columnsOf) };
};
