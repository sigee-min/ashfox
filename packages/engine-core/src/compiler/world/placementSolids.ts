import type { WorldCompiledPlacement, WorldStructureRef } from './contract';
import {
  placementBounds,
  placementLocalOffset,
  placementWorldPoint,
  placementsOverlap,
  type PlacementBox,
} from './footprint';
import { structureFrameOffset } from '../structure/meta/frame';
import { WorldSpatialBins } from './spatialBins';
import { buildingAt } from './village/shell';

type Point = PlacementBox['position'];
interface Building {
  readonly placement: WorldCompiledPlacement;
  readonly structureRef: WorldStructureRef;
}
const edge = 1e-7;

const wallContact = (entry: Building, [x, y, z]: Point, [dx, , dz]: Point): boolean => {
  const grid = entry.structureRef.grid;
  if (!grid) return false;
  const [u, v] = placementLocalOffset(entry.placement, x, z);
  const [ox, , oz] = structureFrameOffset(grid);
  const atFace = (a: number) => Math.abs(a - Math.round(a)) < edge;
  if (!atFace(u - ox) && !atFace(v - oz)) return false;
  return (
    buildingAt(entry, x + dx * edge, y, z + dz * edge) === 'solid' &&
    buildingAt(entry, x - dx * edge, y, z - dz * edge) === 'open'
  );
};

const columnIntersects = (
  entry: Building,
  box: PlacementBox,
  x: number,
  z: number,
  bottom: number,
  top: number,
) => {
  const at = placementWorldPoint(entry.placement, [x, 0, z]);
  if (!placementsOverlap(box, { position: at, footprint: [1, 1], facingDeg: 0 })) return false;
  for (let y = Math.floor(bottom); y < top - edge; y++) {
    if (buildingAt(entry, at[0], y + 0.5, at[2]) !== 'open') return true;
  }
  return false;
};

const intersects = (entry: Building, box: PlacementBox, bottom: number, top: number) => {
  const { placement, structureRef } = entry;
  if (!placementsOverlap(placement, box)) return false;
  const grid = structureRef.grid;
  if (!grid)
    return top > placement.position[1] && bottom < placement.position[1] + structureRef.size[1];
  const [ox, , oz] = structureFrameOffset(grid);
  const [lx, lz] = placementLocalOffset(placement, box.position[0], box.position[2]);
  const local = placementBounds({
    ...box,
    position: [lx, 0, lz],
    facingDeg: box.facingDeg - placement.facingDeg,
  });
  for (
    let z = Math.max(0, Math.floor(local.minZ - oz));
    z < Math.min(grid.size[2], local.maxZ - oz);
    z++
  ) {
    for (
      let x = Math.max(0, Math.floor(local.minX - ox));
      x < Math.min(grid.size[0], local.maxX - ox);
      x++
    ) {
      if (columnIntersects(entry, box, x + ox + 0.5, z + oz + 0.5, bottom, top)) return true;
    }
  }
  return false;
};

/** Static structures keep their sparse voxel grids. Only the intersecting patch is inspected. */
export class PlacementSolids {
  private readonly buildings = new WorldSpatialBins<Building>(16);
  add(placement: WorldCompiledPlacement, structureRef: WorldStructureRef) {
    this.buildings.add(placementBounds(placement), { placement, structureRef });
  }
  wall(point: Point, inward: Point) {
    return this.buildings
      .queryRadius(point[0], point[2], 1)
      .find((b) => wallContact(b, point, inward))?.placement;
  }
  conflict(box: PlacementBox, bottom: number, top: number) {
    return this.buildings.findFirst(placementBounds(box), (b) => intersects(b, box, bottom, top))
      ?.placement.alias;
  }
}
