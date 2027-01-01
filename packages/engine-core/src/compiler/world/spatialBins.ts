import type { Vec3 } from '../../model/identity';

/** Sparse XZ bins with inclusive borders; each bin lists its values in insertion order. */
export class WorldSpatialBins<T> {
  private readonly rows = new Map<number, Map<number, T[]>>();

  constructor(private readonly span: number) {}

  add(from: Vec3, to: Vec3, value: T): void {
    const x0 = Math.floor(from[0] / this.span);
    const z0 = Math.floor(from[2] / this.span);
    const width = Math.floor(to[0] / this.span) - x0 + 1;
    const depth = Math.floor(to[2] / this.span) - z0 + 1;
    // Count offsets so even a single point beyond the safe integer range advances.
    for (let dz = 0; dz < depth; dz += 1) {
      let row = this.rows.get(z0 + dz);
      if (!row) this.rows.set(z0 + dz, (row = new Map()));
      for (let dx = 0; dx < width; dx += 1) {
        const bin = row.get(x0 + dx);
        if (bin) bin.push(value);
        else row.set(x0 + dx, [value]);
      }
    }
  }

  at(x: number, z: number): readonly T[] | undefined {
    return this.rows.get(Math.floor(z / this.span))?.get(Math.floor(x / this.span));
  }
}
