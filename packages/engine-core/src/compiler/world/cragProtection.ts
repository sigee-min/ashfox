interface CellGrid {
  readonly size: number;
  readonly end: number;
  readonly worldAt: (cell: number) => number;
}

export interface SettlementProtection {
  readonly at: readonly [number, number];
  readonly radius: number;
  readonly safeZone: number;
}

export interface ZoneProtection {
  readonly bounds: {
    readonly minX: number;
    readonly minZ: number;
    readonly maxX: number;
    readonly maxZ: number;
  };
}

const firstMatching = (start: number, end: number, matches: (cell: number) => boolean): number => {
  while (start < end) {
    const mid = (start + end) >>> 1;
    if (matches(mid)) end = mid;
    else start = mid + 1;
  }
  return start;
};

const nearestCell = ({ end, worldAt }: CellGrid, center: number): number => {
  const right = firstMatching(1, end, (cell) => worldAt(cell) >= center);
  if (right === 1 || right === end) return Math.min(right, end - 1);
  return center - worldAt(right - 1) <= worldAt(right) - center ? right - 1 : right;
};

// The original squared-distance test is monotone on either side of the nearest sample.
// Searching on the discrete axis keeps equality and floating-point rounding at the boundary.
const discSpan = (
  nearest: number,
  end: number,
  contains: (cell: number) => boolean,
): readonly [number, number] | undefined => {
  if (!contains(nearest)) return undefined;
  return [
    firstMatching(1, nearest, contains),
    firstMatching(nearest + 1, end, (cell) => !contains(cell)),
  ];
};

const addSpan = (
  rows: (Int32Array | undefined)[],
  row: number,
  size: number,
  left: number,
  right: number,
): void => {
  let events = rows[row];
  if (!events) {
    events = new Int32Array(size);
    rows[row] = events;
  }
  events[left]! += 1;
  events[right]! -= 1;
};

const addDisc = (
  rows: (Int32Array | undefined)[],
  grid: CellGrid,
  settlement: SettlementProtection,
): void => {
  const { end, size, worldAt } = grid;
  const [cx, cz] = settlement.at;
  const radius = Math.max(settlement.radius, settlement.safeZone) + 4;
  const rSq = radius * radius;
  const nearestX = nearestCell(grid, cx);
  const nearestZ = nearestCell(grid, cz);
  const dxAtCenter = worldAt(nearestX) - cx;
  const zSpan = discSpan(nearestZ, end, (z) => {
    const dz = worldAt(z) - cz;
    return dxAtCenter * dxAtCenter + dz * dz <= rSq;
  });
  if (!zSpan) return;
  for (let z = zSpan[0]; z < zSpan[1]; z += 1) {
    const dz = worldAt(z) - cz;
    const xSpan = discSpan(nearestX, end, (x) => {
      const dx = worldAt(x) - cx;
      return dx * dx + dz * dz <= rSq;
    });
    if (xSpan) addSpan(rows, z, size, xSpan[0], xSpan[1]);
  }
};

const addBox = (
  rows: (Int32Array | undefined)[],
  { end, size, worldAt }: CellGrid,
  zone: ZoneProtection,
): void => {
  const { minX, minZ, maxX, maxZ } = zone.bounds;
  const left = firstMatching(1, end, (x) => worldAt(x) >= minX - 2);
  const right = firstMatching(left, end, (x) => worldAt(x) > maxX + 2);
  if (left === right) return;
  const top = firstMatching(1, end, (z) => worldAt(z) >= minZ - 2);
  const bottom = firstMatching(top, end, (z) => worldAt(z) > maxZ + 2);
  for (let z = top; z < bottom; z += 1) addSpan(rows, z, size, left, right);
};

export const buildCragProtection = (
  size: number,
  cellSize: number,
  settlements: readonly SettlementProtection[],
  zones: readonly ZoneProtection[],
): ((x: number, z: number) => boolean) => {
  if (settlements.length === 0 && zones.length === 0) return () => false;

  const end = size - 1;
  const halfWorld = end * cellSize * 0.5;
  const grid: CellGrid = { size, end, worldAt: (cell) => cell * cellSize - halfWorld };
  // Record two events per covered row span on only the rows touched by settlements or zones.
  const rows = new Array<Int32Array | undefined>(size);
  for (const settlement of settlements) addDisc(rows, grid, settlement);
  for (const zone of zones) addBox(rows, grid, zone);
  const masks = new Array<Uint8Array | undefined>(size);
  for (let z = 1; z < end; z += 1) {
    const events = rows[z];
    if (!events) continue;
    rows[z] = undefined;
    const rowMask = new Uint8Array(size);
    let coverage = 0;
    for (let x = 1; x < end; x += 1) {
      coverage += events[x]!;
      rowMask[x] = coverage > 0 ? 1 : 0;
    }
    masks[z] = rowMask;
  }
  return (x, z) => masks[z]?.[x] === 1;
};
