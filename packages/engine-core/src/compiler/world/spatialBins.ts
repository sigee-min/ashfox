import { MinHeap } from '../../math/minHeap';

interface WorldXzBounds {
  readonly minX: number;
  readonly maxX: number;
  readonly minZ: number;
  readonly maxZ: number;
}

interface BinEntry<T> {
  readonly order: number;
  readonly value: T;
}

const radiusBounds = (x: number, z: number, rx: number, rz = rx): WorldXzBounds => ({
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
    if (maxBins === 'occupied' && area > Math.max(64, this.count)) {
      for (const [z, row] of this.rows) {
        if (z < z0 || z > z1) continue;
        for (const x of row.keys()) if (x >= x0 && x <= x1 && visitBin(x, z)) return true;
      }
      return false;
    }
    if (typeof maxBins === 'number' && area > maxBins) return undefined;
    // Count offsets so even a single point beyond the safe integer range advances.
    for (let dz = 0; dz < depth; dz += 1) {
      for (let dx = 0; dx < width; dx += 1) if (visitBin(x0 + dx, z0 + dz)) return true;
    }
    return false;
  }

  add(bounds: WorldXzBounds, value: T): void {
    const entry = { order: this.count++, value };
    this.visit(bounds, (x, z) => {
      let row = this.rows.get(z);
      if (!row) this.rows.set(z, (row = new Map()));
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
    this.visit(
      bounds,
      (x, z) => {
        const bin = this.rows.get(z)?.get(x);
        if (bin) bins.push(bin);
      },
      'occupied',
    );
    if (bins.length <= 1) return bins[0]?.some((entry) => accept(entry.value)) ?? false;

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
    this.visit(
      bounds,
      (x, z) => {
        for (const entry of this.rows.get(z)?.get(x) ?? []) {
          if (best && entry.order >= best.order) return;
          if (accept(entry.value)) {
            best = entry;
            return;
          }
        }
      },
      'occupied',
    );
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
    this.visit(
      bounds,
      (x, z) => {
        this.rows.get(z)?.get(x)?.forEach(visit);
      },
      'occupied',
    );
  }

  query(bounds: WorldXzBounds): readonly T[] {
    const entries = new Set<BinEntry<T>>();
    this.visitCandidates(bounds, (entry) => entries.add(entry));
    return [...entries].sort((a, b) => a.order - b.order).map((entry) => entry.value);
  }
}

