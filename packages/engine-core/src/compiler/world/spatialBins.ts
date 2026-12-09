export interface WorldXzBounds {
  readonly minX: number;
  readonly maxX: number;
  readonly minZ: number;
  readonly maxZ: number;
}

interface BinEntry<T> {
  readonly order: number;
  readonly value: T;
}

/** XZ bins with inclusive boundaries and stable insertion order across regional queries. */
export class WorldSpatialBins<T> {
  private readonly rows = new Map<number, Map<number, BinEntry<T>[]>>();
  private count = 0;

  constructor(private readonly span: number) {}

  private visit(bounds: WorldXzBounds, visitBin: (x: number, z: number) => void): void {
    const x0 = Math.floor(bounds.minX / this.span);
    const x1 = Math.floor(bounds.maxX / this.span);
    const z0 = Math.floor(bounds.minZ / this.span);
    const z1 = Math.floor(bounds.maxZ / this.span);
    for (let z = z0; z <= z1; z += 1) {
      for (let x = x0; x <= x1; x += 1) visitBin(x, z);
    }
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
