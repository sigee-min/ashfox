export interface ChunkStreamEntry {
  readonly key: string;
  readonly name: string;
  readonly url: string;
  readonly cx: number;
  readonly cz: number;
  readonly minX: number;
  readonly maxX: number;
  readonly minZ: number;
  readonly maxZ: number;
  state: 'unloaded' | 'loading' | 'loaded';
}

export const chunkDistSqXZ = (c: ChunkStreamEntry, x: number, z: number): number => {
  const dx = Math.max(c.minX - x, 0, x - c.maxX);
  const dz = Math.max(c.minZ - z, 0, z - c.maxZ);
  return dx * dx + dz * dz;
};

interface GridCell<T> {
  readonly min: number;
  readonly max: number;
  readonly value: T;
}

// Bounds are inclusive, including a cell whose far edge just touches the query.
const firstOverlappingCell = <T>(
  cells: readonly GridCell<T>[],
  point: number,
  radiusSq: number,
): number => {
  let start = 0;
  let end = cells.length;
  while (start < end) {
    const middle = Math.floor((start + end) / 2);
    const gap = Math.max(0, point - cells[middle]!.max);
    if (gap * gap > radiusSq) start = middle + 1;
    else end = middle;
  }
  return start;
};

function* overlappingCells<T>(
  cells: readonly GridCell<T>[],
  point: number,
  radiusSq: number,
): Iterable<T> {
  for (let i = firstOverlappingCell(cells, point, radiusSq); i < cells.length; i += 1) {
    const cell = cells[i]!;
    const gap = Math.max(0, cell.min - point);
    if (gap * gap > radiusSq) break;
    yield cell.value;
  }
}

/** Index occupied rows and cells so sparse grids need no probes through empty coordinates. */
export const createChunkGrid = (entries: readonly ChunkStreamEntry[]) => {
  const rows = new Map<number, GridCell<GridCell<ChunkStreamEntry>[]>>();
  for (const entry of entries) {
    let row = rows.get(entry.cz);
    if (!row) {
      row = { min: entry.minZ, max: entry.maxZ, value: [] };
      rows.set(entry.cz, row);
    }
    row.value.push({ min: entry.minX, max: entry.maxX, value: entry });
  }
  const orderedRows = [...rows.values()].sort((a, b) => a.min - b.min);
  for (const row of orderedRows) row.value.sort((a, b) => a.min - b.min);

  return function* candidates(x: number, z: number, radiusSq: number): Iterable<ChunkStreamEntry> {
    for (const row of overlappingCells(orderedRows, z, radiusSq)) {
      for (const entry of overlappingCells(row, x, radiusSq)) {
        if (entry.state === 'unloaded' && chunkDistSqXZ(entry, x, z) <= radiusSq) yield entry;
      }
    }
  };
};
