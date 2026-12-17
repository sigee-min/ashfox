import { round2 } from '@ashfox/internal-contracts';
import { AMBIENT_STAGE_BITS } from '../../../../library/sdk/spec/ambient';
import { MinHeap } from '../../math/minHeap';
import type { Vec3 } from '../../model/identity';
import type { AshfoxExpr } from '../../project/program/syntax/blockAst';
import type { SourceSpan } from '../../project/source/contract';
import type { RecordRegistry } from '../../project/stdlib/records';
import type { WorldSourceUnit } from '../../project/world/contract';
import { failWorld } from '../../project/world/parseSpec';
import type { StructureGrid } from '../structure/contract';
import { voxelAt } from '../structure/gridQuery';
import { structureFrameOffset } from '../structure/meta/frame';
import { describeBlockState } from '../structure/tiles/blocks';
import { ZERO_SPAN } from './contract';
import type {
  WorldCompiledPlacement,
  WorldCompiledRoad,
  WorldKitStamp,
  WorldLightEnclosure,
  WorldPlacementFacing,
  WorldProduct,
  WorldStructureCatalog,
  WorldStructureRef,
  WorldZ3VoxelBlock,
} from './contract';
import {
  columnAddress,
  columnCoordinate,
  type ColumnGrid,
  columnGridIndex,
  type ColumnTerrain,
  columnTopHeight,
  gridWorldCoord,
  worldLod0ColumnGrid,
} from './terrain';

export interface WorldXzBounds {
  readonly minX: number;
  readonly maxX: number;
  readonly minZ: number;
  readonly maxZ: number;
}

// Keep edge contact for the exact test, which owns the separation tolerance.
export const boundsOverlap = (a: WorldXzBounds, b: WorldXzBounds): boolean =>
  a.minX <= b.maxX && b.minX <= a.maxX && a.minZ <= b.maxZ && b.minZ <= a.maxZ;

export interface BinEntry<T> {
  readonly order: number;
  readonly value: T;
}

export const radiusBounds = (x: number, z: number, rx: number, rz = rx): WorldXzBounds => ({
  minX: x - rx,
  maxX: x + rx,
  minZ: z - rz,
  maxZ: z + rz,
});

/** XZ bins with inclusive boundaries and stable insertion order across regional queries. */
export class WorldSpatialBins<T> {
  private readonly rows = new Map<number, Map<number, BinEntry<T>[]>>();
  private count = 0;

  constructor(private readonly span: number) {}

  private visit(
    bounds: WorldXzBounds,
    visitBin: (x: number, z: number) => boolean | void,
    maxBins: number | 'occupied' = Infinity,
  ): boolean | undefined {
    const x0 = Math.floor(bounds.minX / this.span);
    const x1 = Math.floor(bounds.maxX / this.span);
    const z0 = Math.floor(bounds.minZ / this.span);
    const z1 = Math.floor(bounds.maxZ / this.span);
    if (!(x0 <= x1 && z0 <= z1)) return false;
    const width = x1 - x0 + 1;
    const depth = z1 - z0 + 1;
    const area = width * depth;
    if (maxBins === 'occupied' && area > Math.max(64, this.count))
      return this.visitOccupied({ minX: x0, maxX: x1, minZ: z0, maxZ: z1 }, visitBin);
    if (typeof maxBins === 'number' && area > maxBins) return undefined;
    // Count offsets so even a single point beyond the safe integer range advances.
    for (let dz = 0; dz < depth; dz += 1) {
      for (let dx = 0; dx < width; dx += 1) {
        if (visitBin(x0 + dx, z0 + dz)) return true;
      }
    }
    return false;
  }

  private visitOccupied(
    bounds: WorldXzBounds,
    visitBin: (x: number, z: number) => boolean | void,
  ): boolean {
    for (const [z, row] of this.rows) {
      if (z < bounds.minZ || z > bounds.maxZ) continue;
      for (const x of row.keys()) {
        if (x >= bounds.minX && x <= bounds.maxX && visitBin(x, z)) return true;
      }
    }
    return false;
  }

  private search(bounds: WorldXzBounds, visitBin: (x: number, z: number) => boolean | void): void {
    // A large authored radius can cover more empty bins than there are entries.
    this.visit(bounds, visitBin, 'occupied');
  }

  add(bounds: WorldXzBounds, value: T): void {
    const entry = { order: this.count++, value };
    this.visit(bounds, (x, z) => {
      let row = this.rows.get(z);
      if (!row) {
        row = new Map();
        this.rows.set(z, row);
      }
      const bin = row.get(x);
      if (bin) bin.push(entry);
      else row.set(x, [entry]);
    });
  }

  addPoint(x: number, z: number, value: T): void {
    this.add({ minX: x, maxX: x, minZ: z, maxZ: z }, value);
  }

  at(x: number, z: number): readonly BinEntry<T>[] | undefined {
    return this.rows.get(Math.floor(z / this.span))?.get(Math.floor(x / this.span));
  }

  queryRadius(x: number, z: number, radius: number): readonly T[] {
    return this.query(radiusBounds(x, z, radius));
  }

  private someIn(
    bounds: WorldXzBounds,
    accept: (value: T) => boolean,
    maxBins: number | 'occupied',
  ) {
    return this.visit(
      bounds,
      (x, z) => {
        const bin = this.rows.get(z)?.get(x);
        if (bin) for (const entry of bin) if (accept(entry.value)) return true;
        return false;
      },
      maxBins,
    );
  }

  someBounds(bounds: WorldXzBounds, accept: (value: T) => boolean): boolean {
    return this.someIn(bounds, accept, 'occupied') === true;
  }

  /** Merge local bins by insertion order. Copies of a spanning entry arrive consecutively. */
  someInOrder(bounds: WorldXzBounds, accept: (value: T) => boolean): boolean {
    const bins: BinEntry<T>[][] = [];
    this.search(bounds, (x, z) => {
      const bin = this.rows.get(z)?.get(x);
      if (bin) bins.push(bin);
    });
    if (bins.length === 0) return false;
    if (bins.length === 1) return bins[0]!.some((entry) => accept(entry.value));

    const heads = new MinHeap(bins.length);
    const offsets = new Uint32Array(bins.length);
    bins.forEach((bin, index) => heads.push(index, bin[0]!.order));
    let previous: BinEntry<T> | undefined;
    while (heads.size) {
      const index = heads.popIndex();
      const bin = bins[index]!;
      const offset = offsets[index]!;
      const entry = bin[offset]!;
      if (entry !== previous && accept(entry.value)) return true;
      previous = entry;
      offsets[index] = offset + 1;
      const next = bin[offset + 1];
      if (next) heads.push(index, next.order);
    }
    return false;
  }

  /** Earliest-inserted entry inside `bounds` that `accept` admits; scans bins without sorting. */
  findFirst(bounds: WorldXzBounds, accept: (value: T) => boolean): T | undefined {
    let best: BinEntry<T> | undefined;
    this.search(bounds, (x, z) => {
      const bin = this.rows.get(z)?.get(x);
      if (!bin) return;
      for (const entry of bin) {
        if (best && entry.order >= best.order) return;
        if (accept(entry.value)) {
          best = entry;
          return;
        }
      }
    });
    return best?.value;
  }

  /**
   * Stops at any match, using all indexed values directly when fewer than the query's bins.
   * The predicate must reject out-of-range entries in either path.
   */
  some(bounds: WorldXzBounds, allValues: readonly T[], accept: (value: T) => boolean): boolean {
    return this.someIn(bounds, accept, allValues.length) ?? allValues.some(accept);
  }

  visitCandidates(bounds: WorldXzBounds, visit: (entry: BinEntry<T>) => void): void {
    this.search(bounds, (x, z) => {
      this.rows.get(z)?.get(x)?.forEach(visit);
    });
  }

  query(bounds: WorldXzBounds): readonly T[] {
    const entries = new Set<BinEntry<T>>();
    this.visitCandidates(bounds, (entry) => entries.add(entry));
    return [...entries].sort((a, b) => a.order - b.order).map((entry) => entry.value);
  }
}

/**
 * Largest tier span. Entries whose reach exceeds half of it share one unbinned overflow tier, so
 * every finite reach maps to a finite span and padded bounds (point +/- span) never overflow.
 */
const WORLD_REACH_OVERFLOW_SPAN = 2 ** 1023;

/**
 * Point entries tiered by reach. Each entry lands in exactly one bin of the smallest power-of-two
 * span (at least `minSpan`) covering its reach, so insertion cost never scales with reach area and
 * narrow entries keep fine bins even when a very wide entry exists elsewhere. Reaches beyond
 * 2^1022 go to the overflow tier (span WORLD_REACH_OVERFLOW_SPAN): a flat insertion-ordered list
 * that ignores query bounds and visits no bins, because its reaches may exceed any finite span.
 */
export class WorldReachTieredBins<T> {
  private readonly tiers = new Map<number, WorldSpatialBins<T>>();
  private readonly overflow: T[] = [];
  private spans: readonly number[] = [];

  constructor(private readonly minSpan: number) {}

  spanFor(reach: number): number {
    if (!(reach > this.minSpan)) return this.minSpan;
    if (reach > WORLD_REACH_OVERFLOW_SPAN / 2) return WORLD_REACH_OVERFLOW_SPAN;
    let span = 2 ** Math.ceil(Math.log2(reach));
    if (span < reach) span *= 2;
    return span;
  }

  add(x: number, z: number, reach: number, value: T): void {
    const span = this.spanFor(reach);
    if (span === WORLD_REACH_OVERFLOW_SPAN) {
      if (this.overflow.length === 0) this.spans = [...this.spans, span];
      this.overflow.push(value);
      return;
    }
    let bins = this.tiers.get(span);
    if (!bins) {
      bins = new WorldSpatialBins<T>(span);
      this.tiers.set(span, bins);
      this.spans = [...this.tiers.keys()].sort((a, b) => a - b);
      if (this.overflow.length > 0) this.spans = [...this.spans, WORLD_REACH_OVERFLOW_SPAN];
    }
    bins.addPoint(x, z, value);
  }

  /** Ascending tier spans whose entries may reach at least as far as `reach`. */
  spansFrom(reach: number): readonly number[] {
    const floor = this.spanFor(reach);
    return this.spans.filter((span) => span >= floor);
  }

  /**
   * Entries of one tier whose points fall in `bounds`, in insertion order. The overflow tier
   * returns all of its entries: callers filter by exact reach.
   */
  queryTier(span: number, bounds: WorldXzBounds): readonly T[] {
    if (span === WORLD_REACH_OVERFLOW_SPAN) return [...this.overflow];
    return this.tiers.get(span)?.query(bounds) ?? [];
  }

  /**
   * True when `accept` admits an entry within its tier span of (x, z); visits at most 4x4 bins per
   * binned tier and scans the overflow tier flat.
   */
  someNear(x: number, z: number, pad: number, accept: (value: T) => boolean): boolean {
    for (const span of this.spans) {
      // A coordinate difference can round down to the inclusive radius. Expand only the search.
      const radius = (span + pad) * (1 + Number.EPSILON);
      if (
        span === WORLD_REACH_OVERFLOW_SPAN
          ? this.overflow.some(accept)
          : this.tiers.get(span)!.someBounds(radiusBounds(x, z, radius), accept)
      )
        return true;
    }
    return false;
  }
}

export interface BoundedEntry<T> {
  readonly bounds: WorldXzBounds;
  readonly order: number;
  readonly value: T;
}

const finiteBound = (value: number): number =>
  Math.min(Number.MAX_VALUE, Math.max(-Number.MAX_VALUE, value));

const binSpan = (bounds: WorldXzBounds): number => {
  // Bound both the number of bins per entry and the integer bin coordinates.
  const scale = Math.max(
    1, // A metre is the finest collider cell, independent of export partitions.
    bounds.maxX / 2 - bounds.minX / 2,
    bounds.maxZ / 2 - bounds.minZ / 2,
    Math.abs(bounds.minX) * Number.EPSILON,
    Math.abs(bounds.maxX) * Number.EPSILON,
    Math.abs(bounds.minZ) * Number.EPSILON,
    Math.abs(bounds.maxZ) * Number.EPSILON,
  );
  return 2 ** Math.min(1023, Math.ceil(Math.log2(scale)));
};

const finiteBounds = (bounds: WorldXzBounds): boolean =>
  Number.isFinite(bounds.minX) &&
  Number.isFinite(bounds.maxX) &&
  Number.isFinite(bounds.minZ) &&
  Number.isFinite(bounds.maxZ);

/** Large features use larger bins so their bounding boxes cannot exhaust memory. */
export class WorldBoundsIndex<T> {
  private readonly tiers = new Map<number, WorldSpatialBins<BoundedEntry<T>>>();
  private nextOrder = 0;

  add(bounds: WorldXzBounds, value: T): void {
    const span = binSpan(bounds);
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

  /** Unordered existence check. A spanning entry may be tested in more than one bin. */
  some(bounds: WorldXzBounds, accept: (value: T) => boolean): boolean {
    if (!finiteBounds(bounds)) return false;
    const matches = (entry: BoundedEntry<T>) =>
      boundsOverlap(entry.bounds, bounds) && accept(entry.value);
    for (const bins of this.tiers.values()) if (bins.someBounds(bounds, matches)) return true;
    return false;
  }

  private appendPointEntries(
    bins: WorldSpatialBins<BoundedEntry<T>>,
    bounds: WorldXzBounds,
    entries: BoundedEntry<T>[],
  ): void {
    const bin = bins.at(bounds.minX, bounds.minZ);
    if (!bin) return;
    for (const { value: entry } of bin) {
      if (boundsOverlap(entry.bounds, bounds)) entries.push(entry);
    }
  }

  private regionEntries(bounds: WorldXzBounds): BoundedEntry<T>[] {
    const seen = new Set<BoundedEntry<T>>();
    for (const bins of this.tiers.values()) {
      bins.visitCandidates(bounds, ({ value: entry }) => {
        if (boundsOverlap(entry.bounds, bounds)) seen.add(entry);
      });
    }
    return [...seen];
  }

  query(bounds: WorldXzBounds): readonly BoundedEntry<T>[] {
    if (this.tiers.size === 0) return [];
    if (!finiteBounds(bounds)) return [];
    const isPoint = bounds.minX === bounds.maxX && bounds.minZ === bounds.maxZ;
    const entries: BoundedEntry<T>[] = isPoint ? [] : this.regionEntries(bounds);
    if (isPoint)
      for (const bins of this.tiers.values()) this.appendPointEntries(bins, bounds, entries);
    if (entries.length > 1 && (!isPoint || this.tiers.size > 1))
      entries.sort((a, b) => a.order - b.order);
    return entries;
  }
}

interface SampleAxis {
  readonly origin: number;
  readonly step: number;
  readonly count: number;
}

// Collider columns occupy whole metre cells between the two floored edges.
export const colliderAxis = (start: number, span: number): SampleAxis => {
  const origin = Math.floor(start);
  return { origin, step: 1, count: Math.floor(start + span) - origin };
};

// Charge each clipped cell centre once per cut per output grid, even at identical resolutions.
export const coverageGrid = ({ origin, step, count }: SampleAxis, pad: number) => {
  const axis = (lo: number, hi: number) => {
    const first = Math.max(0, Math.ceil((lo - pad - origin) / step - 0.5));
    const last = Math.min(count - 1, Math.floor((hi + pad - origin) / step - 0.5));
    return Math.max(0, last - first + 1);
  };
  return (b: WorldXzBounds) => axis(b.minX, b.maxX) * axis(b.minZ, b.maxZ);
};

export const colliderCoverage = (size: number) => coverageGrid(colliderAxis(-size / 2, size), 0);

export type Xz = readonly [number, number];

interface TerrainGrid {
  readonly size: number;
  readonly gridSize: number;
  readonly cellSize: number;
}

export interface GridCellHit {
  readonly idx: number;
  readonly cx: number;
  readonly cz: number;
}

const PATH_GAP_M = 0.1;

export const PROP_GAP_M = 0.1;

export const growPlacementBox = (box: PlacementBox, gap: number): PlacementBox => ({
  ...box,
  footprint: [box.footprint[0] + gap * 2, box.footprint[1] + gap * 2],
});

export const pathHalfClearance = (width: number): number => width * 0.5 + PATH_GAP_M;

/** Visit overlapping sample-centred cells in row order, excluding edge-only contact. */
export function* intersectingCells(
  { size, gridSize, cellSize }: TerrainGrid,
  box: PlacementBox,
): Generator<GridCellHit> {
  const b = placementBounds(box);
  const half = size * 0.5;
  const minGx = Math.max(0, Math.floor((b.minX + half) / cellSize));
  const maxGx = Math.min(gridSize - 1, Math.ceil((b.maxX + half) / cellSize));
  const minGz = Math.max(0, Math.floor((b.minZ + half) / cellSize));
  const maxGz = Math.min(gridSize - 1, Math.ceil((b.maxZ + half) / cellSize));
  const footprint: Xz = [cellSize, cellSize];
  for (let gz = minGz; gz <= maxGz; gz += 1) {
    const cz = gz * cellSize - half;
    for (let gx = minGx; gx <= maxGx; gx += 1) {
      const cx = gx * cellSize - half;
      if (placementsOverlap(box, { position: [cx, 0, cz], facingDeg: 0, footprint })) {
        yield { idx: gz * gridSize + gx, cx, cz };
      }
    }
  }
}

export type SiteExclusions = (
  index: number,
  distance: number,
  core: number,
  radius: number,
) => boolean;

const addSpan = (
  rows: Array<Int32Array | undefined>,
  row: number,
  width: number,
  size: number,
  grid: (v: number) => number,
  x: number,
  dz: number,
  r: number,
): void => {
  const span = Math.sqrt(Math.max(0, r * r - dz * dz));
  let left = Math.max(0, Math.floor(grid(x - span)) - 1);
  let right = Math.min(width - 1, Math.ceil(grid(x + span)) + 1);
  const outside = (col: number) => Math.hypot(gridWorldCoord(col, width, size) - x, dz) > r;
  while (left <= right && outside(left)) left++;
  while (left <= right && outside(right)) right--;
  if (left > right) return;
  const counts = (rows[row] ??= new Int32Array(width + 1));
  counts[left]!++;
  counts[right + 1]!--;
};

// Sparse rows of interval differences. Check endpoints with the same inclusive
// distance predicate as the envelope so exact boundary cells survive rounding.
const coverage = (width: number, size: number) => {
  const rows: Array<Int32Array | undefined> = [];
  const scale = (width - 1) / size;
  const grid = (v: number) => (v + size / 2) * scale;
  const add = (x: number, z: number, r: number) => {
    const last = Math.min(width - 1, Math.ceil(grid(z + r)));
    for (let row = Math.max(0, Math.floor(grid(z - r))); row <= last; row++) {
      const dz = gridWorldCoord(row, width, size) - z;
      if (Math.abs(dz) > r) continue;
      addSpan(rows, row, width, size, grid, x, dz, r);
    }
  };
  const finish = () => {
    for (const row of rows) {
      if (!row) continue;
      for (let x = 1; x < width; x++) row[x]! += row[x - 1]!;
    }
    return (i: number) => rows[Math.floor(i / width)]?.[i % width] ?? 0;
  };
  return { add, finish };
};

export const indexSiteExclusions = (
  source: WorldSourceUnit,
  width: number,
  size: number,
): SiteExclusions => {
  const portals = coverage(width, size);
  for (const b of source.bridges) portals.add(b.at[0], b.at[1], b.span / 2 + 4);
  for (const c of source.caves) portals.add(c.entrance[0], c.entrance[2], c.radius + 6);
  const sites = coverage(width, size);
  if (source.settlements.length > 1) {
    for (const s of source.settlements) sites.add(s.at[0], s.at[1], s.radius + 1);
  }
  const protectedAt = portals.finish();
  const sitesAt = sites.finish();
  return (i, dist, core, radius) =>
    protectedAt(i) > 0 || (dist > core && sitesAt(i) > (dist <= radius + 1 ? 1 : 0));
};

export type PlacementBox = Pick<WorldCompiledPlacement, 'position' | 'footprint'> & {
  readonly facingDeg: number;
};

const CARDINAL_YAW: Readonly<Record<WorldPlacementFacing, Xz>> = {
  0: [1, 0],
  90: [0, 1],
  180: [-1, 0],
  270: [0, -1],
};

const yawOf = (p: { readonly facingDeg: number }): Xz => {
  const cardinal = CARDINAL_YAW[p.facingDeg as WorldPlacementFacing];
  if (cardinal) return cardinal;
  const rad = (p.facingDeg * Math.PI) / 180;
  return [Math.cos(rad), Math.sin(rad)];
};

const rotatedHalfSize = (p: PlacementBox): Xz => {
  const [c, s] = yawOf(p);
  const [w, d] = p.footprint;
  return [(Math.abs(c) * w + Math.abs(s) * d) / 2, (Math.abs(s) * w + Math.abs(c) * d) / 2];
};

export const placementBounds = (p: PlacementBox): WorldXzBounds => {
  const [x, , z] = p.position;
  const [hw, hd] = rotatedHalfSize(p);
  return { minX: x - hw, maxX: x + hw, minZ: z - hd, maxZ: z + hd };
};

export const placementWorldDirection = (
  p: Pick<PlacementBox, 'facingDeg'>,
  [x, y, z]: WorldCompiledPlacement['position'],
): WorldCompiledPlacement['position'] => {
  const [c, s] = yawOf(p);
  return [c * x + s * z, y, -s * x + c * z];
};

export const placementWorldPoint = (
  p: Pick<PlacementBox, 'position' | 'facingDeg'>,
  point: WorldCompiledPlacement['position'],
): WorldCompiledPlacement['position'] => {
  const [x, y, z] = placementWorldDirection(p, point);
  return [p.position[0] + x, p.position[1] + y, p.position[2] + z];
};

/**
 * World `(wx, wz)` in the placement's structure-local frame. Facing is a Y rotation of the
 * structure's south-facing frame (the runtime's `rotation.y = facingDeg`).
 */
const toLocal = (p: PlacementBox, wx: number, wz: number): Xz => {
  const [c, s] = yawOf(p);
  const dx = wx - p.position[0];
  const dz = wz - p.position[2];
  return [c * dx - s * dz, s * dx + c * dz];
};

/** The one oriented-footprint test used by nav, spawns, scatter, QA and audit. */
export const isPointInPlacement = (
  p: PlacementBox,
  wx: number,
  wz: number,
  margin = 0,
): boolean => {
  const yaw = yawOf(p);
  const dx = wx - p.position[0];
  const dz = wz - p.position[2];
  const lx = yaw[0] * dx - yaw[1] * dz;
  const lz = yaw[1] * dx + yaw[0] * dz;
  return (
    Math.abs(lx) <= p.footprint[0] * 0.5 + margin && Math.abs(lz) <= p.footprint[1] * 0.5 + margin
  );
};

/** Placement-local `[x, z]` offset from its centre, for shading that reads the local frame. */
export const placementLocalOffset = (p: PlacementBox, wx: number, wz: number): Xz =>
  toLocal(p, wx, wz);

/** Euclidean distance in metres from `(wx, wz)` to the oriented footprint box (0 inside). */
export const distToPlacementBox = (p: PlacementBox, wx: number, wz: number): number => {
  const [lx, lz] = toLocal(p, wx, wz);
  const dx = Math.max(0, Math.abs(lx) - p.footprint[0] * 0.5);
  const dz = Math.max(0, Math.abs(lz) - p.footprint[1] * 0.5);
  return Math.hypot(dx, dz);
};

/** World-space corners of the oriented footprint. */
export const placementCorners = (p: PlacementBox): readonly Xz[] => {
  const hw = p.footprint[0] * 0.5;
  const hd = p.footprint[1] * 0.5;
  return (
    [
      [-hw, -hd],
      [hw, -hd],
      [hw, hd],
      [-hw, hd],
    ] as const
  ).map(([lx, lz]) => {
    const [x, , z] = placementWorldPoint(p, [lx, 0, lz]);
    return [x, z];
  });
};

const EDGE_EPS = 1e-6;

/** Project centre separation and half extents onto both local frames, without building corners. */
export const placementsOverlap = (a: PlacementBox, b: PlacementBox): boolean => {
  const [cosA, sinA] = yawOf(a);
  const [cosB, sinB] = yawOf(b);
  const dx = b.position[0] - a.position[0];
  const dz = b.position[2] - a.position[2];
  // Absolute projections of one frame onto the other are symmetric under frame exchange.
  const parallel = Math.abs(cosA * cosB + sinA * sinB);
  const cross = Math.abs(cosA * sinB - sinA * cosB);
  const [aw, ad] = a.footprint;
  const [bw, bd] = b.footprint;
  return (
    Math.abs(cosA * dx - sinA * dz) + EDGE_EPS < (aw + parallel * bw + cross * bd) / 2 &&
    Math.abs(sinA * dx + cosA * dz) + EDGE_EPS < (ad + cross * bw + parallel * bd) / 2 &&
    Math.abs(cosB * dx - sinB * dz) + EDGE_EPS < (bw + parallel * aw + cross * ad) / 2 &&
    Math.abs(sinB * dx + cosB * dz) + EDGE_EPS < (bd + cross * aw + parallel * ad) / 2
  );
};

const aabbSegmentIntersects = (
  ax: number,
  az: number,
  bx: number,
  bz: number,
  hw: number,
  hd: number,
): boolean => {
  let tMin = 0;
  let tMax = 1;
  for (const [p0, dp, half] of [
    [ax, bx - ax, hw],
    [az, bz - az, hd],
  ] as const) {
    if (Math.abs(dp) < 1e-9) {
      if (Math.abs(p0) > half) return false;
      continue;
    }
    const inv = 1 / dp;
    const t1 = (-half - p0) * inv;
    const t2 = (half - p0) * inv;
    tMin = Math.max(tMin, Math.min(t1, t2));
    tMax = Math.min(tMax, Math.max(t1, t2));
    if (tMin > tMax) return false;
  }
  return true;
};

const distLocalPointToAabb = (lx: number, lz: number, hw: number, hd: number): number =>
  Math.hypot(Math.max(0, Math.abs(lx) - hw), Math.max(0, Math.abs(lz) - hd));

const distPointToSeg = (
  px: number,
  pz: number,
  ax: number,
  az: number,
  bx: number,
  bz: number,
): number => {
  const vx = bx - ax;
  const vz = bz - az;
  const len2 = vx * vx + vz * vz;
  const t = len2 > 1e-9 ? Math.max(0, Math.min(1, ((px - ax) * vx + (pz - az) * vz) / len2)) : 0;
  return Math.hypot(px - (ax + vx * t), pz - (az + vz * t));
};

/** Exact Euclidean distance in metres from 2D segment `[a, b]` to oriented footprint `p` (0 if intersecting). */
export const distSegmentToPlacementBox = (p: PlacementBox, a: Xz, b: Xz): number => {
  const [ax, az] = toLocal(p, a[0], a[1]);
  const [bx, bz] = toLocal(p, b[0], b[1]);
  const [hw, hd] = [p.footprint[0] * 0.5, p.footprint[1] * 0.5];
  if (aabbSegmentIntersects(ax, az, bx, bz, hw, hd)) return 0;
  let best = Math.min(distLocalPointToAabb(ax, az, hw, hd), distLocalPointToAabb(bx, bz, hw, hd));
  for (const [cx, cz] of [
    [-hw, -hd],
    [hw, -hd],
    [hw, hd],
    [-hw, hd],
  ] as const) {
    best = Math.min(best, distPointToSeg(cx, cz, ax, az, bx, bz));
  }
  return best;
};

/** The physical contact rectangle can be offset from the emitted model origin. */
export const contactBox = (
  pose: Pick<PlacementBox, 'position' | 'facingDeg'>,
  geometry: PlacementGeometry,
): PlacementBox => ({
  position: placementWorldPoint(pose, geometry.pivot),
  footprint: geometry.footprint,
  facingDeg: pose.facingDeg,
});

export const placementPartBox = (
  pose: Pick<PlacementBox, 'position' | 'facingDeg'>,
  part: PlacementPart,
): PlacementBox => ({
  position: placementWorldPoint(pose, part.center),
  footprint: part.footprint,
  facingDeg: pose.facingDeg,
});

export const distantBuilding = (p: WorldCompiledPlacement, ref?: WorldStructureRef) => {
  const proxy = ref?.distantProxy;
  const [x, z] = proxy?.offset ?? [0, 0];
  const position = placementWorldPoint(p, [x, 0, z]);
  const bounds = placementBounds({
    position,
    facingDeg: p.facingDeg,
    footprint: proxy?.footprint ?? p.footprint,
  });
  return {
    bounds,
    topY: p.position[1] + (proxy?.height ?? ref?.size[1] ?? 10),
    surface: proxy?.surface,
  };
};

export type Point = Vec3;

export interface PlacementPart {
  readonly center: Point;
  readonly footprint: readonly [number, number];
  readonly height: number;
}

export interface PlacementGeometry {
  readonly clearance?: number;
  readonly footprint: readonly [number, number];
  readonly pivot: Point;
  readonly height: number;
  /** Vertical runs relative to the model origin. Only runs starting at pivot Y need support. */
  readonly parts?: readonly PlacementPart[];
}

export const measureFixture = (grid: StructureGrid): PlacementGeometry => {
  const [w, h, d] = grid.size;
  const [ox, oy, oz] = structureFrameOffset(grid);
  const parts: PlacementPart[] = [];
  let bottom = Infinity,
    top = -Infinity;
  for (let i = 0; i < w * d; i++) {
    const x = i % w,
      z = Math.floor(i / w);

    let start = 0;
    for (let y = 0; y <= h; y++) {
      if (y < h && grid.voxels[(y * d + z) * w + x]! > 0) continue;
      if (y > start) {
        parts.push({
          center: [x + ox + 0.5, start + oy, z + oz + 0.5],
          footprint: [1, 1],
          height: y - start,
        });
        bottom = Math.min(bottom, start + oy);
        top = Math.max(top, y + oy);
      }
      start = y + 1;
    }
  }
  return contactBounds(parts, bottom, top);
};

export const contactBounds = (
  parts: readonly PlacementPart[],
  bottom: number,
  top: number,
): PlacementGeometry => {
  let x0 = Infinity,
    x1 = -Infinity,
    z0 = Infinity,
    z1 = -Infinity;
  for (const {
    center: [x, y, z],
    footprint: [w, d],
  } of parts) {
    if (y !== bottom) continue;
    x0 = Math.min(x0, x - w / 2);
    x1 = Math.max(x1, x + w / 2);
    z0 = Math.min(z0, z - d / 2);
    z1 = Math.max(z1, z + d / 2);
  }
  return {
    footprint: [x1 - x0, z1 - z0],
    pivot: [(x0 + x1) / 2, bottom, (z0 + z1) / 2],
    height: top - bottom,
    parts,
  };
};

export const scaleGeometry = (g: PlacementGeometry, s: number): PlacementGeometry => {
  if (s === 1) return g;
  const point = ([x, y, z]: Point): Point => [x * s, y * s, z * s];
  const footprint = ([w, d]: readonly [number, number]): readonly [number, number] => [
    w * s,
    d * s,
  ];
  return {
    footprint: footprint(g.footprint),
    ...(g.clearance ? { clearance: g.clearance * s } : {}),
    pivot: point(g.pivot),
    height: g.height * s,
    ...(g.parts
      ? {
          parts: g.parts.map((p) => ({
            center: point(p.center),
            footprint: footprint(p.footprint),
            height: p.height * s,
          })),
        }
      : {}),
  };
};

/** Preserve source order across bin sizes. Pad locally before rotating, allowing
 * for rounding at inclusive edges only in the broad phase. */
export const indexPlacementBounds = <T extends { readonly placement: PlacementBox }>(
  entries: Iterable<T>,
  margin: number,
) => {
  const index = new WorldBoundsIndex<T>();
  for (const entry of entries) {
    const box = growPlacementBox(entry.placement, margin + 1e-9);
    index.add(placementBounds(box), entry);
  }
  return index.query.bind(index);
};

export const indexPlacements = <T extends { readonly placement: PlacementBox }>(
  entries: Iterable<T>,
  margin: number,
) => {
  const query = indexPlacementBounds(entries, margin);
  return (x: number, z: number): T | undefined => {
    for (const { value } of query(radiusBounds(x, z, 0))) {
      if (isPointInPlacement(value.placement, x, z, margin)) return value;
    }
    return undefined;
  };
};

export interface SupportColumn {
  readonly x: number;
  readonly z: number;
  readonly height: number;
}

type Fields = ReadonlyMap<string, AshfoxExpr>;

export const readStr = (fields: Fields, key: string, file: string, design: string) => {
  const expr = fields.get(key);
  if (expr?.kind === 'string') return expr.value;
  const span = expr?.span ?? ZERO_SPAN;
  return failWorld(file, span, design + '.' + key + ' string', expr?.kind ?? 'missing');
};

const bits: Readonly<Record<string, number>> = AMBIENT_STAGE_BITS;

export const stageMaskFor = (
  stages: string | readonly string[],
  file: string,
  label: string,
  span = ZERO_SPAN,
) => {
  const effect = typeof stages === 'string';
  const tokens = effect ? stages.split(',').map((s) => s.trim()) : stages;
  const expected = label + (effect ? ' stage token (day|dusk|night)' : ' stage token');
  let mask = 0;
  for (const token of tokens) {
    const allowed = effect ? ['day', 'dusk', 'night'].includes(token) : token !== 'all';
    if (!allowed || !Number.isInteger(bits[token]))
      failWorld(file, span, expected, token || (effect ? stages : ''));
    mask |= bits[token]!;
  }
  return mask;
};

export const ruleComponents = (
  raw: string,
  count: number,
  file: string,
  span: SourceSpan,
  label: string,
) => {
  const parts = raw.split(':');
  const preset = parts[0]!;
  if (parts.length !== count || parts.some((part) => !part.trim()))
    return failWorld(
      file,
      span,
      `${label} with ${count} nonempty colon-separated components starting with a preset`,
      raw,
    );
  return { preset, parts };
};

const decode = (raw: string, file: string, span: SourceSpan, label: string, effects?: object) => {
  const [preset, coords] = effects
    ? raw.split(':')
    : ruleComponents(raw, 2, file, span, label).parts;
  if (!preset || !coords || (effects && !Object.hasOwn(effects, preset)))
    return failWorld(file, span, label + ' "<preset>:x,y,z"', raw);
  const nums = coords.split(',').map((n) => (!effects && !n.trim() ? NaN : Number(n)));
  if (nums.length !== 3 || !nums.every(Number.isFinite))
    return failWorld(file, span, label + ' finite vec3 offset', effects ? coords : raw);
  const offset: Vec3 = [nums[0]!, nums[1]!, nums[2]!];
  return Object.freeze({ preset, offset });
};

export const propAttachments = (
  records: RecordRegistry,
  fields: Fields,
  file: string,
  effects?: object,
) => {
  const fixtures = new Set(records.all('world_fixture').map((row) => row.value.asset));
  const out: Record<string, readonly { preset: string; offset: Vec3 }[]> = {};
  for (const [id, expr] of fields) {
    if (!fixtures.has(id)) failWorld(file, expr.span, 'fixture asset', id);
    const raw = readStr(fields, id, file, effects ? 'object attachments' : 'props attachments');
    const label = 'PropRules.' + id;
    const span = effects ? ZERO_SPAN : expr.span;
    const parse = (part: string) => decode(part.trim(), file, span, label, effects);
    out[id] = Object.freeze(raw.split('|').map(parse));
  }
  return Object.freeze(out);
};

export const attachmentFields =
  (designs: ReadonlyMap<string, Fields>, file: string, audio?: object) => (name: string) => {
    const fields = designs.get(name);
    if (!fields) return failWorld(file, ZERO_SPAN, `exported design ${name}`, 'missing');
    if (!audio) return fields;
    for (const [key, expr] of fields) {
      for (const item of readStr(fields, key, file, name).split('|')) {
        const id = item.trim().split(':')[0]!;
        if (!Object.hasOwn(audio, id))
          failWorld(file, expr.span, name + '.' + key + ' ambience preset', id, Object.keys(audio));
      }
    }
    return fields;
  };

export const attachmentLayout = <V>(
  entries: readonly { readonly file: string; readonly value: V }[],
  file: string,
): V => {
  const rows = entries.filter((r) => r.file === file);
  if (rows.length !== 1)
    return failWorld(file, ZERO_SPAN, 'one attachment layout', String(rows.length));
  return rows[0]!.value;
};

export type PlacementTerrain = ColumnGrid & ColumnTerrain;

export type Cell = Readonly<{ x: number; z: number }>;

export interface Occupant {
  readonly box: PlacementBox;
  readonly anchors: readonly Occupant[];
  readonly owner?: PlacementBox;
  readonly rise?: number;
  readonly source: string;
  readonly bottom: number;
  readonly top: number;
}

export const epsilon = 1e-8;

export const columnLevel = (terrain: PlacementTerrain, x: number, z: number): number => {
  const idx = columnGridIndex(terrain, x, z);
  return columnTopHeight(terrain, idx, x, z) + 0;
};

/** Align the centre of the rotated support pattern, then restore the model origin. */
export const placementCenter = (grid: ColumnGrid, at: Xz, footprint: Xz, facingDeg: number): Xz => {
  const { step } = worldLod0ColumnGrid(grid);
  const b = placementBounds({ position: [0, 0, 0], footprint, facingDeg });
  const align = (v: number, extent: number) => {
    const count = Math.max(1, Math.ceil(extent / step - epsilon));
    const first = Math.round((v + grid.size / 2) / step - count / 2 + epsilon);
    return columnCoordinate(grid, first, step) + ((count - 1) * step) / 2;
  };
  return [align(at[0], b.maxX - b.minX), align(at[1], b.maxZ - b.minZ)];
};

export const cellsFor = function* (grid: ColumnGrid, box: PlacementBox): Generator<Cell> {
  const { step } = worldLod0ColumnGrid(grid);
  const b = placementBounds(box);
  const index = (value: number) => columnAddress(grid, value, step);
  const coord = (i: number) => columnCoordinate(grid, i, step);
  const cardinal = box.facingDeg % 90 === 0;
  const maxX = index(b.maxX - epsilon),
    maxZ = index(b.maxZ - epsilon);
  for (let z = index(b.minZ); z <= maxZ; z++) {
    for (let x = index(b.minX); x <= maxX; x++) {
      if (
        cardinal ||
        placementsOverlap(box, {
          position: [coord(x), 0, coord(z)],
          facingDeg: 0,
          footprint: [step, step],
        })
      )
        yield { x, z };
    }
  }
};

export const visitPlacementColumns = (
  grid: ColumnGrid,
  box: PlacementBox,
  visit: (x: number, y: number, z: number) => void,
) => {
  const { step } = worldLod0ColumnGrid(grid);
  for (const cell of cellsFor(grid, box)) {
    visit(
      columnCoordinate(grid, cell.x, step),
      box.position[1],
      columnCoordinate(grid, cell.z, step),
    );
  }
};

export const placementError = (source: string, { x, z }: Cell, reason: string): string =>
  source + ' cell (' + x + ', ' + z + '): ' + reason;

export const civilInterval = (b: WorldZ3VoxelBlock) =>
  [
    b.y + (b.shape === 'slab' && b.half === 'top' ? 0.5 : 0),
    b.y + (b.shape === 'slab' && b.half !== 'top' ? 0.5 : 1),
  ] as const;

export type StampCatalog = Pick<WorldProduct, 'growth' | 'source' | 'trees' | 'naturalProps'>;

interface FrameBox {
  readonly from: Vec3;
  readonly to: Vec3;
}

type InteriorRoom = NonNullable<StructureGrid['interiors']>[number];

export const roomFrameBox = (grid: StructureGrid, room: InteriorRoom): FrameBox => {
  const [dx, dy, dz] = structureFrameOffset(grid);
  const [ax, ay, az] = room.input.bounds_from;
  const [bx, by, bz] = room.input.bounds_to;
  return { from: [ax + dx, ay + dy, az + dz], to: [bx + 1 + dx, by + 1 + dy, bz + 1 + dz] };
};

const shellFrameBox = (grid: StructureGrid): FrameBox => {
  const [dx, dy, dz] = structureFrameOffset(grid);
  return { from: [dx, dy, dz], to: [grid.size[0] + dx, grid.size[1] + dy, grid.size[2] + dz] };
};

export const placedBox = (placement: WorldCompiledPlacement, { from, to }: FrameBox) => {
  const a = placementWorldPoint(placement, from);
  const b = placementWorldPoint(placement, to);
  return {
    min: [Math.min(a[0], b[0]), a[1], Math.min(a[2], b[2])] as Vec3,
    max: [Math.max(a[0], b[0]), b[1], Math.max(a[2], b[2])] as Vec3,
  };
};

const zoneFrameBox = (grid: StructureGrid, zone: StructureGrid['rooms'][number]): FrameBox => {
  const [dx, dy, dz] = structureFrameOffset(grid);
  return {
    from: [zone.from[0] + dx, zone.from[1] + dy, zone.from[2] + dz],
    to: [zone.to[0] + 1 + dx, zone.to[1] + 1 + dy, zone.to[2] + 1 + dz],
  };
};

const frameBoxVolume = ({ from, to }: FrameBox): number =>
  (to[0] - from[0]) * (to[1] - from[1]) * (to[2] - from[2]);

/**
 * The box a viewer must stand in for a fixture's reserved indoor slot. The smallest declared zone
 * holding the fixture decides first: an open zone (a porch) leaves it with no enclosure, so it
 * ranks like any outdoor light, and an enclosed zone bounds it. Only a fixture in no zone falls
 * back to the whole building shell.
 */
export const indexLightEnclosures = (grid: StructureGrid) => {
  const shell = shellFrameBox(grid);
  const bins = new WorldSpatialBins<{ box: FrameBox; enclosed: boolean }>(
    Math.max(8, ...grid.size.map((n) => n / 16)),
  );
  const zones = grid.rooms.map((room) => ({
    enclosed: room.enclosed,
    box: zoneFrameBox(grid, room),
  }));
  zones.sort((a, b) => frameBoxVolume(a.box) - frameBoxVolume(b.box));
  for (const zone of zones) {
    const { from, to } = zone.box;
    bins.add({ minX: from[0], maxX: to[0], minZ: from[2], maxZ: to[2] }, zone);
  }
  return ([x, y, z]: Vec3): FrameBox | undefined => {
    const zone = bins.at(x, z)?.find(
      ({
        value: {
          box: { from, to },
        },
      }) => x >= from[0] && x <= to[0] && y >= from[1] && y <= to[1] && z >= from[2] && z <= to[2],
    )?.value;
    return zone && !zone.enclosed ? undefined : (zone?.box ?? shell);
  };
};

export const placedLightEnclosure = (
  placement: WorldCompiledPlacement,
  box: FrameBox,
): WorldLightEnclosure => {
  const { min, max } = placedBox(placement, box);
  return {
    min: [round2(min[0]), round2(min[1]), round2(min[2])],
    max: [round2(max[0]), round2(max[1]), round2(max[2])],
  };
};

interface ClearanceSegment {
  readonly a: Xz;
  readonly b: Xz;
  readonly halfClear: number;
  readonly owners: readonly string[];
}

/** A square margin in the building frame can project by sqrt(2) on a world axis. */
export class ClearanceIndex {
  private readonly segments = new WorldBoundsIndex<ClearanceSegment>();

  add(segment: ClearanceSegment): void {
    const { a, b, halfClear } = segment;
    const pad = halfClear * Math.SQRT2;
    this.segments.add(
      {
        minX: Math.min(a[0], b[0]) - pad,
        maxX: Math.max(a[0], b[0]) + pad,
        minZ: Math.min(a[1], b[1]) - pad,
        maxZ: Math.max(a[1], b[1]) + pad,
      },
      segment,
    );
  }

  hits(box: PlacementBox, extra = 0, excludeOwner?: string): boolean {
    const bounds = placementBounds(extra ? growPlacementBox(box, extra) : box);
    return this.segments.query(bounds).some(({ value: s }) => {
      if (excludeOwner !== undefined && s.owners.includes(excludeOwner)) return false;
      return distSegmentToPlacementBox(growPlacementBox(box, s.halfClear + extra), s.a, s.b) === 0;
    });
  }
}

interface RoadClearanceSegment {
  readonly road: WorldCompiledRoad;
  readonly a: WorldCompiledRoad['points'][number];
  readonly b: WorldCompiledRoad['points'][number];
  readonly margin: number;
}

const roadsBySource = new WeakMap<
  readonly WorldCompiledRoad[],
  WorldBoundsIndex<RoadClearanceSegment>
>();

/** Share the original endpoints across scatter and street crown checks, including repeated points. */
export const roadClearanceIndex = (roads: readonly WorldCompiledRoad[]) => {
  const cached = roadsBySource.get(roads);
  if (cached) return cached;
  const index = new WorldBoundsIndex<RoadClearanceSegment>();
  for (const road of roads) {
    const margin = road.width * 0.5 + 1.5;
    const reach = Math.max(margin, pathHalfClearance(road.width)) + 1e-9;
    for (let i = road.points.length === 1 ? 0 : 1; i < road.points.length; i++) {
      const a = road.points[Math.max(0, i - 1)]!;
      const b = road.points[i]!;
      index.add(
        {
          minX: Math.min(a[0], b[0]) - reach,
          maxX: Math.max(a[0], b[0]) + reach,
          minZ: Math.min(a[2], b[2]) - reach,
          maxZ: Math.max(a[2], b[2]) + reach,
        },
        { road, a, b, margin },
      );
    }
  }
  roadsBySource.set(roads, index);
  return index;
};

type Grid = NonNullable<WorldStructureRef['grid']>;
const HEADROOM = 3;

/** First grid layer standing on the ground; basements lie below it. */
export const groundLayer = (grid: Grid): number => -(grid.originY ?? 0);

export const isOpenVoxel = (grid: Grid, x: number, y: number, z: number): boolean =>
  voxelAt(grid, x, y, z) < 1;

/** True for a full opaque block that can carry a bracket, a rope or a leaning stack. */
export const isMasonry = (
  ref: WorldStructureRef,
  grid: Grid,
  x: number,
  y: number,
  z: number,
): boolean => {
  const state = voxelAt(grid, x, y, z);
  if (state < 1) return false;
  const block = ref.blockDescriptors?.[state] ?? describeBlockState(grid.states[state]!);
  return block.solidOpaque;
};

const voxelGridCell = (
  placement: WorldCompiledPlacement,
  grid: Grid,
  wx: number,
  wy: number,
  wz: number,
) => {
  const [ox, oy, oz] = structureFrameOffset(grid);
  const [lx, lz] = placementLocalOffset(placement, wx, wz);
  return [
    Math.floor(lx - ox),
    Math.floor(wy - placement.position[1] - oy),
    Math.floor(lz - oz),
  ] as const;
};

const isOpenColumn = (grid: Grid, x: number, y: number, z: number): boolean => {
  for (let h = 0; h < HEADROOM; h += 1) if (!isOpenVoxel(grid, x, y + h, z)) return false;
  return true;
};

export const isUnbuiltGround = (
  entry: { readonly placement: WorldCompiledPlacement; readonly structureRef?: WorldStructureRef },
  [wx, wz]: Xz,
): boolean => {
  if (!isPointInPlacement(entry.placement, wx, wz)) return true;
  const grid = entry.structureRef?.grid;
  if (!grid) return false;
  const { placement } = entry;
  return isOpenColumn(grid, ...voxelGridCell(placement, grid, wx, placement.padElevation, wz));
};

/** Looks up the block a building has at `(wx, wy, wz)`; ropes may only be tied to `solid` ones. */
export const buildingAt = (
  {
    placement,
    structureRef,
  }: { readonly placement: WorldCompiledPlacement; readonly structureRef?: WorldStructureRef },
  wx: number,
  wy: number,
  wz: number,
): 'open' | 'solid' | 'fragile' => {
  if (!isPointInPlacement(placement, wx, wz)) return 'open';
  const grid = structureRef?.grid;
  if (!grid) {
    const above = wy - placement.position[1];
    return above >= 0 && above < (structureRef?.size[1] ?? 0) * 0.5 ? 'solid' : 'open';
  }
  const [x, y, z] = voxelGridCell(placement, grid, wx, wy, wz);
  if (isOpenVoxel(grid, x, y, z)) return 'open';
  return isMasonry(structureRef, grid, x, y, z) ? 'solid' : 'fragile';
};

export type KitLookup = (alias: string) => WorldStructureRef;

export const kitLookup =
  (structures: WorldStructureCatalog, fail: (alias: string) => never): KitLookup =>
  (alias) => {
    const ref = structures.get(alias);
    return ref?.grid ? ref : fail(alias);
  };

export const kitStampAt = (
  grid: ColumnGrid,
  ref: WorldStructureRef,
  x: number,
  y: number,
  z: number,
  facingDeg: WorldKitStamp['facingDeg'],
): WorldKitStamp => {
  const [w, , d] = ref.grid!.size;
  const [cx, cz] = placementCenter(grid, [x, z], [w, d], facingDeg);
  return {
    structure: ref.id,
    position: [cx, y, cz],
    facingDeg,
    footprint: [w, d],
  };
};
