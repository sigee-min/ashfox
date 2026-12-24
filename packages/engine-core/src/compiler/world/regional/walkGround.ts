/**
 * What the access solver walks on in one zone: the terrain with the contact of each building,
 * streets and the bands beside them at their height, structures as solid volumes. Also the water check of a
 * lot.
 */
import {
  transformExteriorPort,
  type AccessFailureReason,
  type AccessRequest,
  type AccessTerrain,
  type AccessVolume,
  type WalkCell,
} from '../access';
import type { LotBoundary, PublicCell } from '../frontage';
import type { ShapePort, StructureShape } from './shape';
import type { ZoneGround } from './terrain';
import type { ContactCell, PlacedStructure } from './types';

/** A lot with what stands on it. */
export interface StandingLot {
  readonly structure: PlacedStructure;
  /** The port that faces the street of the lot. */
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

/** The walk asked for one entrance of a placed structure. */
export const accessRequest = (structure: PlacedStructure, port: ShapePort): AccessRequest => ({
  placement: { origin: structure.origin, rotation: structure.rotation },
  port: {
    portId: `${structure.id}/${port.portId}`,
    sourceId: structure.id,
    localThreshold: port.edge,
    localOutward: port.outward,
    width: port.width,
    headroomTicks: port.headroomTicks,
    swingDepth: port.porchDepth === 0 ? 1 : 0,
    stoopDepth: 1,
  },
});

const columnsOf = (site: StandingLot): AccessVolume[] => {
  const { structure, shape } = site;
  const { footprint, origin } = structure;
  const out: AccessVolume[] = [];
  const bounds = { minY: origin.y + shape.minTick, maxY: origin.y + shape.maxTick };
  const open = new Set<string>();
  // The threshold lanes stay free: the doorway cells on the edge of the footprint.
  for (const port of shape.ports) {
    const { placement, port: spec } = accessRequest(structure, port);
    const { threshold, right, width } = transformExteriorPort(placement, spec);
    for (let lane = 0; lane < width; lane += 1) {
      open.add(`${threshold.x + lane * right.dx},${threshold.z + lane * right.dz}`);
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
    readonly sides: readonly WalkCell[];
  },
  sites: readonly StandingLot[],
  contacts: readonly ContactCell[],
): { readonly terrain: AccessTerrain; readonly volumes: readonly AccessVolume[] } => {
  const { minX, minZ, sizeX, sizeZ, water, heightTicks, waterLevelTicks } = ground.grid;
  const heights = Int32Array.from(heightTicks);
  const at = (x: number, z: number) => (z - minZ) * sizeX + (x - minX);
  for (const { x, z, y } of contacts) heights[at(x, z)] = y;
  for (const cell of [...streets.sides, ...streets.publicCells]) {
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
