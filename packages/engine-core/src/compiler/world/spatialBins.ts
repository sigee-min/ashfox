export interface WorldXzBounds {
  readonly minX: number;
  readonly maxX: number;
  readonly minZ: number;
  readonly maxZ: number;
}

export interface BinEntry<T> {
  readonly order: number;
  readonly value: T;
}

/** XZ bins with inclusive boundaries and stable insertion order across regional queries. */
export class WorldSpatialBins<T> {
  private readonly rows = new Map<number, Map<number, BinEntry<T>[]>>();
  private count = 0;

  constructor(private readonly span: number) {}

  private visit(
    bounds: WorldXzBounds,
    visitBin: (x: number, z: number) => boolean | void,
    maxBins = Infinity,
  ): boolean | undefined {
    const x0 = Math.floor(bounds.minX / this.span);
    const x1 = Math.floor(bounds.maxX / this.span);
    const z0 = Math.floor(bounds.minZ / this.span);
    const z1 = Math.floor(bounds.maxZ / this.span);
    if (!(x0 <= x1 && z0 <= z1)) return false;
    if ((x1 - x0 + 1) * (z1 - z0 + 1) > maxBins) return undefined;
    for (let z = z0; z <= z1; z += 1) {
      for (let x = x0; x <= x1; x += 1) {
        if (visitBin(x, z)) return true;
      }
    }
    return false;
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
    return this.query({
      minX: x - radius,
      maxX: x + radius,
      minZ: z - radius,
      maxZ: z + radius,
    });
  }

  /** Earliest-inserted entry inside `bounds` that `accept` admits; scans bins without sorting. */
  findFirst(bounds: WorldXzBounds, accept: (value: T) => boolean): T | undefined {
    let best: BinEntry<T> | undefined;
    this.visit(bounds, (x, z) => {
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
    const matchesInBins = this.visit(
      bounds,
      (x, z) =>
        this.rows
          .get(z)
          ?.get(x)
          ?.some((entry) => accept(entry.value)),
      allValues.length,
    );
    return matchesInBins ?? allValues.some(accept);
  }

  query(bounds: WorldXzBounds): readonly T[] {
    const entries = new Set<BinEntry<T>>();
    this.visit(bounds, (x, z) => {
      this.rows
        .get(z)
        ?.get(x)
        ?.forEach((entry) => entries.add(entry));
    });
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
      const candidates =
        span === WORLD_REACH_OVERFLOW_SPAN
          ? this.overflow
          : this.tiers.get(span)!.queryRadius(x, z, span + pad);
      for (const value of candidates) {
        if (accept(value)) return true;
      }
    }
    return false;
  }
}
