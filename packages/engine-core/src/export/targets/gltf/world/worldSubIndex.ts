import type {
  WorldCaveChamber,
  WorldCavePortal,
  WorldCaveSegment,
  WorldCompiledCave,
  WorldPlacementBasement,
  WorldProduct,
} from '../../../../compiler/world/contract';
import {
  colliderCenter,
  includeBounds,
  conservativeAround,
  segmentBounds,
  chamberBounds,
  basementFootprint,
} from '../../../../compiler/world/subCoverage';
import {
  boundsOverlap,
  radiusBounds as around,
  WorldBoundsIndex,
  type BoundedEntry,
  type WorldXzBounds,
} from '../../../../compiler/world/spatialBins';

interface SegmentPair {
  readonly kind: 'segment';
  readonly cave: WorldCompiledCave;
  readonly a: WorldCaveSegment;
  readonly b: WorldCaveSegment;
}

interface Chamber {
  readonly kind: 'chamber';
  readonly cave: WorldCompiledCave;
  readonly chamber: WorldCaveChamber;
}

export interface IndexedBasement {
  readonly kind: 'basement';
  readonly volume: WorldPlacementBasement;
  readonly cos: number;
  readonly sin: number;
}

interface CavePortal {
  readonly cave: WorldCompiledCave;
  readonly portal: WorldCavePortal;
}

interface CaveNode {
  readonly cave: WorldCompiledCave;
  readonly segment: WorldCaveSegment;
}

type Cut = SegmentPair | Chamber | IndexedBasement;

const EMPTY_BOUNDS: WorldXzBounds = {
  minX: Infinity,
  maxX: -Infinity,
  minZ: Infinity,
  maxZ: -Infinity,
};

const PORTAL_FLAG_PADDING = 1.5;
const ROAD_FLAG_PADDING = 1;

const padBounds = (bounds: WorldXzBounds, padding: number): WorldXzBounds => ({
  minX: bounds.minX - padding,
  maxX: bounds.maxX + padding,
  minZ: bounds.minZ - padding,
  maxZ: bounds.maxZ + padding,
});

const isNearPortal = (portal: WorldCavePortal, x: number, z: number, padding: number): boolean =>
  Math.hypot(x - portal.position[0], z - portal.position[2]) <= portal.radius + padding;

class WorldSubterraneanIndex {
  private readonly cuts: WorldBoundsIndex<Cut>;
  private readonly portals: WorldBoundsIndex<CavePortal>;
  private readonly nodes: WorldBoundsIndex<CaveNode>;
  private wet = false;

  get hasWater(): boolean {
    return this.wet;
  }

  private colliderEnvelope = EMPTY_BOUNDS;

  constructor(product: WorldProduct) {
    this.cuts = new WorldBoundsIndex();
    this.portals = new WorldBoundsIndex();
    this.nodes = new WorldBoundsIndex();
    for (const cave of product.caves) this.addCave(cave);
    for (const settlement of product.settlements) {
      for (const placement of settlement.placements) {
        for (const volume of placement.subterraneanVolumes ?? []) this.addBasement(volume);
      }
    }
  }

  private addCave(cave: WorldCompiledCave): void {
    let previous: WorldCaveSegment | undefined;
    for (const segment of cave.segments) {
      this.addSegment(cave, previous, segment);
      previous = segment;
    }
    for (const chamber of cave.chambers) {
      if (chamber.waterLevel !== undefined) this.wet = true;
      const [x, , z] = chamber.center;
      this.cuts.add(chamberBounds(chamber), {
        kind: 'chamber',
        cave,
        chamber,
      });
      this.colliderEnvelope = includeBounds(
        this.colliderEnvelope,
        padBounds(around(x, z, chamber.rx, chamber.rz), 2),
      );
    }
    for (const portal of cave.portals) {
      const [x, , z] = portal.position;
      this.portals.add(conservativeAround(x, z, portal.radius), { cave, portal });
    }
  }

  private addSegment(
    cave: WorldCompiledCave,
    a: WorldCaveSegment | undefined,
    b: WorldCaveSegment,
  ): void {
    const [x, , z] = b.center;
    this.colliderEnvelope = includeBounds(
      this.colliderEnvelope,
      padBounds(around(x, z, b.radius), 2),
    );
    if (b.waterLevel !== undefined) this.wet = true;
    if (cave.connectRoads && !b.branchId) {
      this.nodes.add(conservativeAround(x, z, b.radius + ROAD_FLAG_PADDING), { cave, segment: b });
    }
    if (!a || b.breakBefore) return;
    this.cuts.add(segmentBounds(a, b), { kind: 'segment', cave, a, b });
  }

  private addBasement(volume: WorldPlacementBasement): void {
    const { bounds, cos, sin } = basementFootprint(volume);
    this.cuts.add(bounds, {
      kind: 'basement',
      volume,
      cos,
      sin,
    });
  }

  cutsNear(x: number, z: number, padding: number): readonly BoundedEntry<Cut>[] {
    return this.cuts.query(around(x, z, padding));
  }

  boostedCaves(x: number, z: number, padding: number): ReadonlySet<WorldCompiledCave> {
    const caves = new Set<WorldCompiledCave>();
    for (const {
      value: { cave, portal },
    } of this.portals.query(around(x, z, padding))) {
      if (!caves.has(cave) && isNearPortal(portal, x, z, padding)) caves.add(cave);
    }
    return caves;
  }

  subFlagsAt(x: number, z: number): number {
    const portal = this.portals
      .query(around(x, z, PORTAL_FLAG_PADDING))
      .some(({ value }) => isNearPortal(value.portal, x, z, PORTAL_FLAG_PADDING));
    const road = this.nodes
      .query(around(x, z, 0))
      .some(
        ({ value: { cave, segment } }) =>
          cave.connectRoads &&
          !segment.branchId &&
          Math.hypot(x - segment.center[0], z - segment.center[2]) <=
            segment.radius + ROAD_FLAG_PADDING,
      );
    return 1 | (portal ? 2 : 0) | (road ? 4 : 0);
  }

  portalsIn(bounds: WorldXzBounds): readonly WorldCavePortal[] {
    return this.portals
      .query(bounds)
      .flatMap(({ value: { portal } }) =>
        boundsOverlap(bounds, around(portal.position[0], portal.position[2], 0)) ? [portal] : [],
      );
  }

  chamberFloorIn(region: WorldXzBounds): number {
    let floor = Infinity;
    for (const { value } of this.cuts.query(region)) {
      if (value.kind !== 'chamber') continue;
      const {
        center: [x, y, z],
        rx,
        rz,
      } = value.chamber;
      // Reject corners of the bounding box outside the chamber ellipse.
      const dx = Math.max(0, region.minX - x, x - region.maxX);
      const dz = Math.max(0, region.minZ - z, z - region.maxZ);
      if (Math.hypot(dx / rx, dz / rz) <= 1) floor = Math.min(floor, y);
    }
    return floor;
  }

  hasCutsIn(region: WorldXzBounds): boolean {
    return this.cuts.query(region).length > 0;
  }

  colliderBounds(region: WorldXzBounds): WorldXzBounds {
    let local = EMPTY_BOUNDS;
    const centers = {
      minX: colliderCenter(region.minX),
      maxX: colliderCenter(region.maxX),
      minZ: colliderCenter(region.minZ),
      maxZ: colliderCenter(region.maxZ),
    };
    for (const { bounds } of this.cuts.query(centers)) local = includeBounds(local, bounds);
    // Basement colliders historically occupy only cells inside the cave collider envelope.
    return {
      minX: Math.max(region.minX, Math.floor(this.colliderEnvelope.minX), Math.floor(local.minX)),
      maxX: Math.min(region.maxX, Math.ceil(this.colliderEnvelope.maxX), Math.ceil(local.maxX)),
      minZ: Math.max(region.minZ, Math.floor(this.colliderEnvelope.minZ), Math.floor(local.minZ)),
      maxZ: Math.min(region.maxZ, Math.ceil(this.colliderEnvelope.maxZ), Math.ceil(local.maxZ)),
    };
  }
}

const INDEXES = new WeakMap<WorldProduct, WorldSubterraneanIndex>();

export const subterraneanIndex = (product: WorldProduct): WorldSubterraneanIndex => {
  const cached = INDEXES.get(product);
  if (cached) return cached;
  const index = new WorldSubterraneanIndex(product);
  INDEXES.set(product, index);
  return index;
};
