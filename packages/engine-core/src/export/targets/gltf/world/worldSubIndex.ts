import type {
  WorldCaveChamber,
  WorldCavePortal,
  WorldCaveSegment,
  WorldCompiledCave,
  WorldPlacementBasement,
  WorldProduct,
} from '../../../../compiler/world/contract';
import { WorldSpatialBins, type WorldXzBounds } from '../../../../compiler/world/spatialBins';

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

interface BoundedEntry<T> {
  readonly bounds: WorldXzBounds;
  readonly order: number;
  readonly value: T;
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
const WATER_LEVEL_PADDING = 0.5;

const includeBounds = (a: WorldXzBounds, b: WorldXzBounds): WorldXzBounds => ({
  minX: Math.min(a.minX, b.minX),
  maxX: Math.max(a.maxX, b.maxX),
  minZ: Math.min(a.minZ, b.minZ),
  maxZ: Math.max(a.maxZ, b.maxZ),
});

const around = (x: number, z: number, rx: number, rz = rx): WorldXzBounds => ({
  minX: x - rx,
  maxX: x + rx,
  minZ: z - rz,
  maxZ: z + rz,
});

const conservativeAround = (x: number, z: number, rx: number, rz = rx): WorldXzBounds => {
  const slack = Number.EPSILON * 4 * Math.max(1, Math.abs(x), Math.abs(z), rx, rz);
  return around(x, z, rx + slack, rz + slack);
};

const padBounds = (bounds: WorldXzBounds, padding: number): WorldXzBounds => ({
  minX: bounds.minX - padding,
  maxX: bounds.maxX + padding,
  minZ: bounds.minZ - padding,
  maxZ: bounds.maxZ + padding,
});

const overlaps = (a: WorldXzBounds, b: WorldXzBounds): boolean =>
  a.minX <= b.maxX && b.minX <= a.maxX && a.minZ <= b.maxZ && b.minZ <= a.maxZ;

const finiteBound = (value: number): number =>
  Math.min(Number.MAX_VALUE, Math.max(-Number.MAX_VALUE, value));

const binSpan = (bounds: WorldXzBounds, minSpan: number): number => {
  // Bound both the number of bins per entry and the integer bin coordinates.
  const scale = Math.max(
    minSpan,
    bounds.maxX / 2 - bounds.minX / 2,
    bounds.maxZ / 2 - bounds.minZ / 2,
    Math.abs(bounds.minX) * Number.EPSILON,
    Math.abs(bounds.maxX) * Number.EPSILON,
    Math.abs(bounds.minZ) * Number.EPSILON,
    Math.abs(bounds.maxZ) * Number.EPSILON,
  );
  return 2 ** Math.min(1023, Math.ceil(Math.log2(scale)));
};

/** Large features use larger bins so their bounding boxes cannot exhaust memory. */
class SubterraneanBins<T> {
  private readonly tiers = new Map<number, WorldSpatialBins<BoundedEntry<T>>>();
  private nextOrder = 0;

  constructor(private readonly minSpan: number) {}

  add(bounds: WorldXzBounds, value: T): void {
    const span = binSpan(bounds, this.minSpan);
    let bins = this.tiers.get(span);
    if (!bins) {
      bins = new WorldSpatialBins(span);
      this.tiers.set(span, bins);
    }
    bins.add(
      {
        minX: finiteBound(bounds.minX),
        maxX: finiteBound(bounds.maxX),
        minZ: finiteBound(bounds.minZ),
        maxZ: finiteBound(bounds.maxZ),
      },
      { bounds, value, order: this.nextOrder++ },
    );
  }

  private appendPointEntries(
    bins: WorldSpatialBins<BoundedEntry<T>>,
    bounds: WorldXzBounds,
    entries: BoundedEntry<T>[],
  ): void {
    const bin = bins.at(bounds.minX, bounds.minZ);
    if (!bin) return;
    for (const { value: entry } of bin) {
      if (overlaps(entry.bounds, bounds)) entries.push(entry);
    }
  }

  query(bounds: WorldXzBounds): readonly BoundedEntry<T>[] {
    const entries: BoundedEntry<T>[] = [];
    if (!Number.isFinite(bounds.minX) || !Number.isFinite(bounds.maxX)) return entries;
    if (!Number.isFinite(bounds.minZ) || !Number.isFinite(bounds.maxZ)) return entries;
    const isPoint = bounds.minX === bounds.maxX && bounds.minZ === bounds.maxZ;
    for (const bins of this.tiers.values()) {
      if (isPoint) {
        this.appendPointEntries(bins, bounds, entries);
        continue;
      }
      for (const entry of bins.query(bounds)) {
        if (overlaps(entry.bounds, bounds)) entries.push(entry);
      }
    }
    if (this.tiers.size > 1) entries.sort((a, b) => a.order - b.order);
    return entries;
  }
}

const isNearPortal = (portal: WorldCavePortal, x: number, z: number, padding: number): boolean =>
  Math.hypot(x - portal.position[0], z - portal.position[2]) <= portal.radius + padding;

class WorldSubterraneanIndex {
  private readonly cuts: SubterraneanBins<Cut>;
  private readonly portals: SubterraneanBins<CavePortal>;
  private readonly nodes: SubterraneanBins<CaveNode>;
  private wet = false;
  get hasWater(): boolean {
    return this.wet;
  }
  private colliderEnvelope = EMPTY_BOUNDS;

  constructor(product: WorldProduct) {
    const span = product.heightfield.chunkSize;
    this.cuts = new SubterraneanBins(span);
    this.portals = new SubterraneanBins(span);
    this.nodes = new SubterraneanBins(span);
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
      if (chamber.waterLevel !== undefined && chamber.waterLevel > chamber.center[1])
        this.wet = true;
      const [x, , z] = chamber.center;
      this.cuts.add(conservativeAround(x, z, chamber.rx, chamber.rz), {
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
    if (b.waterLevel !== undefined && b.waterLevel > b.floorY) this.wet = true;
    if (b.waterLevel !== undefined || (cave.connectRoads && !b.branchId)) {
      this.nodes.add(conservativeAround(x, z, b.radius + ROAD_FLAG_PADDING), { cave, segment: b });
    }
    if (!a || b.breakBefore) return;
    const radius = Math.max(0.5, a.radius, b.radius);
    const bounds = includeBounds(
      conservativeAround(a.center[0], a.center[2], radius),
      conservativeAround(x, z, radius),
    );
    this.cuts.add(bounds, { kind: 'segment', cave, a, b });
  }

  private addBasement(volume: WorldPlacementBasement): void {
    const rad = (volume.facingDeg * Math.PI) / 180;
    const cos = Math.cos(rad);
    const sin = Math.sin(rad);
    const [hx, hz] = volume.halfExtents;
    const rx = Math.abs(cos) * hx + Math.abs(sin) * hz;
    const rz = Math.abs(sin) * hx + Math.abs(cos) * hz;
    this.cuts.add(conservativeAround(volume.center[0], volume.center[1], rx, rz), {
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

  private segmentWaterAt(x: number, z: number): number {
    let level = -Infinity;
    let nearest = Infinity;
    for (const {
      value: { segment },
    } of this.nodes.query(around(x, z, 0))) {
      if (segment.waterLevel === undefined) continue;
      const distance = Math.hypot(x - segment.center[0], z - segment.center[2]);
      if (distance > segment.radius + WATER_LEVEL_PADDING || distance >= nearest) continue;
      nearest = distance;
      level = segment.waterLevel > segment.floorY ? segment.waterLevel : -Infinity;
    }
    return level;
  }

  waterLevelAt(x: number, z: number): number {
    for (const { value } of this.cutsNear(x, z, 0)) {
      if (value.kind !== 'chamber') continue;
      const { center, rx, rz, waterLevel } = value.chamber;
      if (waterLevel !== undefined && Math.hypot((x - center[0]) / rx, (z - center[2]) / rz) <= 1)
        return waterLevel > center[1] ? waterLevel : -Infinity;
    }
    return this.segmentWaterAt(x, z);
  }

  portalsIn(bounds: WorldXzBounds): readonly WorldCavePortal[] {
    return this.portals
      .query(bounds)
      .flatMap(({ value: { portal } }) =>
        overlaps(bounds, around(portal.position[0], portal.position[2], 0)) ? [portal] : [],
      );
  }

  hasCutsIn(region: WorldXzBounds): boolean {
    return this.cuts.query(region).length > 0;
  }

  colliderBounds(region: WorldXzBounds): WorldXzBounds {
    let local = EMPTY_BOUNDS;
    const centers = {
      minX: region.minX + 0.5,
      maxX: region.maxX + 0.5,
      minZ: region.minZ + 0.5,
      maxZ: region.maxZ + 0.5,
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
