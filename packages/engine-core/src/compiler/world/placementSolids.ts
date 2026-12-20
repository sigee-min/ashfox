import type { WorldCompiledPlacement, WorldStructureRef } from './contract';
import {
  placementBounds,
  placementWorldDirection,
  placementLocalOffset,
  placementWorldPoint,
  placementsOverlap,
  type PlacementBox,
} from './footprint';
import { measureFixture } from './placementShape';
import { structureFrameOffset } from '../structure/spatial';
import { WorldSpatialBins } from './spatialBins';
import { buildingAt } from './village/shell';

type Point = PlacementBox['position'];
export interface SupportColumn {
  readonly x: number;
  readonly z: number;
  readonly height: number;
}
export const civilBox = (x: number, y: number, z: number): PlacementBox => ({
  position: [x + 0.5, y, z + 0.5],
  facingDeg: 0,
  footprint: [1, 1],
});

interface Support {
  readonly box: PlacementBox;
  readonly top: number;
  readonly alias: string;
}
interface Building {
  readonly placement: WorldCompiledPlacement;
  readonly structureRef: WorldStructureRef;
}
const edge = 1e-7;

const frameOffsetXZ = (grid: WorldStructureRef['grid'], w: number, d: number) =>
  grid ? structureFrameOffset(grid) : ([-w / 2, 0, -d / 2] as const);

const wallContact = (entry: Building, [x, y, z]: Point, [dx, , dz]: Point): boolean => {
  const grid = entry.structureRef.grid;
  const [u, v] = placementLocalOffset(entry.placement, x, z);
  const [w, d] = entry.placement.footprint;
  const [ox, , oz] = frameOffsetXZ(grid, w, d);
  const atFace = (a: number) => Math.abs(a - Math.round(a)) < edge;
  if (!atFace(u - ox) && !atFace(v - oz)) return false;
  return (
    buildingAt(entry, x + dx * edge, y, z + dz * edge) === 'solid' &&
    buildingAt(entry, x - dx * edge, y, z - dz * edge) === 'open'
  );
};

interface Interval {
  readonly bottom: number;
  readonly top: number;
  readonly rise?: number;
}

/** Project a square column onto the span axis and clip it to the endpoints. */
export const sliceInterval = (
  box: PlacementBox,
  interval: Interval,
  x: number,
  z: number,
  step: number,
) => {
  const { bottom, top, rise } = interval;
  if (!rise) return interval;
  const [mid] = placementLocalOffset(box, x, z);
  const [dx, , dz] = placementWorldDirection(box, [1, 0, 0]);
  const reach = ((Math.abs(dx) + Math.abs(dz)) * step) / 2;
  const delta = (u: number) => rise * Math.max(-0.5, Math.min(0.5, u / box.footprint[0]));
  const a = delta(mid - reach),
    b = delta(mid + reach);
  return {
    bottom: bottom + Math.abs(rise) / 2 + Math.min(a, b),
    top: top - Math.abs(rise) / 2 + Math.max(a, b),
  };
};

const overlapsHeight = ({ placement, structureRef }: Building, bottom: number, top: number) => {
  const base = placement.position[1];
  return top > base && bottom < base + structureRef.size[1];
};

const columnIntersects = (
  entry: Building,
  box: PlacementBox,
  x: number,
  z: number,
  interval: Interval,
) => {
  const at = placementWorldPoint(entry.placement, [x, 0, z]);
  if (!placementsOverlap(box, { position: at, footprint: [1, 1], facingDeg: 0 })) return false;
  const { bottom, top } = sliceInterval(box, interval, at[0], at[2], 1);
  if (!entry.structureRef.grid) return overlapsHeight(entry, bottom, top);
  for (let y = Math.floor(bottom); y < top - edge; y++) {
    if (buildingAt(entry, at[0], y + 0.5, at[2]) !== 'open') return true;
  }
  return false;
};

const intersects = (entry: Building, box: PlacementBox, bottom: number, top: number, rise = 0) => {
  const { placement, structureRef } = entry;
  if (!placementsOverlap(placement, box)) return false;
  const grid = structureRef.grid;
  if (!grid && !rise) return overlapsHeight(entry, bottom, top);
  const [w, , d] = (grid ?? structureRef).size;
  const [ox, , oz] = frameOffsetXZ(grid, w, d);
  const interval = { bottom, top, rise };
  const [lx, lz] = placementLocalOffset(placement, box.position[0], box.position[2]);
  const local = placementBounds({
    ...box,
    position: [lx, 0, lz],
    facingDeg: box.facingDeg - placement.facingDeg,
  });
  for (let z = Math.max(0, Math.floor(local.minZ - oz)); z < Math.min(d, local.maxZ - oz); z++) {
    for (let x = Math.max(0, Math.floor(local.minX - ox)); x < Math.min(w, local.maxX - ox); x++) {
      if (columnIntersects(entry, box, x + ox + 0.5, z + oz + 0.5, interval)) return true;
    }
  }
  return false;
};

const structuresOverlap = (a: Building, b: Building): boolean => {
  if (!placementsOverlap(a.placement, b.placement)) return false;
  const base = (e: Building) => e.placement.position[1] + (e.structureRef.grid?.originY ?? 0);
  const top = (e: Building) => base(e) + (e.structureRef.grid ?? e.structureRef).size[1];
  if (base(a) >= top(b) || base(b) >= top(a)) return false;
  const grid = a.structureRef.grid;
  if (!grid) return intersects(b, a.placement, base(a), top(a));
  return measureFixture(grid).parts!.some((part) => {
    const position = placementWorldPoint(a.placement, part.center);
    return intersects(
      b,
      { position, facingDeg: a.placement.facingDeg, footprint: part.footprint },
      position[1],
      position[1] + part.height,
    );
  });
};

/** Static structures keep their sparse voxel grids. Only the intersecting patch is inspected. */
export class PlacementSolids {
  private readonly buildings = new WorldSpatialBins<Building>(16);
  private readonly supports = new WorldSpatialBins<Support>(16);

  add(
    placement: WorldCompiledPlacement,
    structureRef: WorldStructureRef,
    columns: Iterable<SupportColumn> = [],
  ) {
    const entry = { placement, structureRef };
    const bounds = placementBounds(placement);
    const conflict = this.buildings.findFirst(bounds, (b) => structuresOverlap(entry, b));
    if (conflict) return conflict.placement.alias;
    // A raised kit can clear a lower neighbour while its mandatory masonry cuts through it.
    // Check both placement orders before publishing any part of this candidate.
    const prior = this.supports.findFirst(bounds, ({ box, top }) =>
      intersects(entry, box, box.position[1], top),
    );
    if (prior) return prior.alias;
    const pending: Support[] = [];
    const top = placement.position[1];
    for (const { x, z, height } of columns) {
      if (height >= top) continue;
      const box = civilBox(x, height, z);
      const obstacle = this.conflict(box, height, top);
      if (obstacle) return obstacle;
      pending.push({ box, top, alias: placement.alias });
    }
    for (const support of pending) this.supports.add(placementBounds(support.box), support);
    this.buildings.add(bounds, entry);
    return null;
  }
  supportsLevel(placement: WorldCompiledPlacement, ref: WorldStructureRef) {
    const grid = ref.grid;
    if (!grid) return true;
    const shape = measureFixture(grid);
    if (shape.pivot[1] !== 0) return false;
    return shape.parts!.every((part) => {
      if (part.center[1] !== 0) return true;
      const [x, y, z] = placementWorldPoint(placement, part.center);
      return this.buildings.queryRadius(x, z, 1).some((b) => {
        if (!b.structureRef.grid)
          return (
            b.placement.position[1] + b.structureRef.size[1] === y &&
            placementsOverlap(b.placement, { position: [x, y, z], footprint: [1, 1], facingDeg: 0 })
          );
        return buildingAt(b, x, y - 0.5, z) === 'solid';
      });
    });
  }
  supportsBack(box: PlacementBox, hi: number) {
    if (box.facingDeg % 90 !== 0) return false;
    const inward = placementWorldDirection(box, [0, 0, -1]);
    const [width, depth] = box.footprint;
    const point = (x: number) => placementWorldPoint(box, [x, hi - 1e-8, -depth / 2]);
    const entry = this.wall(point(0), inward);
    if (!entry) return false;
    const [x, , z] = point(0);
    const [u, v] = placementLocalOffset(entry, x, z);
    const across =
      box.facingDeg % 180 === entry.facingDeg % 180
        ? u + entry.footprint[0] / 2
        : v + entry.footprint[1] / 2;
    if (Math.abs(across - Math.floor(across) - 0.5) > edge) return false;
    const limit = Math.ceil((width - 1) / 2 - edge);
    for (let i = 1; i <= limit; i++) {
      const offset = Math.min(i, width / 2 - edge);
      if (this.wall(point(offset), inward) !== entry || this.wall(point(-offset), inward) !== entry)
        return false;
    }
    return true;
  }
  wall(point: Point, inward: Point) {
    return this.buildings
      .queryRadius(point[0], point[2], 1)
      .find((b) => wallContact(b, point, inward))?.placement;
  }
  conflict(box: PlacementBox, bottom: number, top: number, rise = 0) {
    return this.buildings.findFirst(placementBounds(box), (b) =>
      intersects(b, box, bottom, top, rise),
    )?.placement.alias;
  }
}
