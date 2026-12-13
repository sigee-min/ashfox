import type { CardinalFacing } from '../../../project/structure/contract';

export interface GableRow {
  readonly y: number;
  readonly u0: number;
  readonly u1: number;
}

export interface GableTriangle {
  readonly dir: CardinalFacing;
  readonly v: number;
  readonly ax: boolean;
  readonly yBase: number;
  readonly yApex: number;
  readonly uBase0: number;
  readonly uBase1: number;
  readonly rows: readonly GableRow[];
  readonly masonryWall: boolean;
}

// Runs are disjoint and ordered by u, so both endpoints increase strictly.
const firstOverlap = (rows: readonly GableRow[], u: number): number => {
  let lo = 0;
  let hi = rows.length;
  while (lo < hi) {
    const mid = (lo + hi) >>> 1;
    if (rows[mid]!.u1 < u) lo = mid + 1;
    else hi = mid;
  }
  return lo;
};

const nextRow = <T extends GableRow>(
  rows: readonly T[],
  prev: T,
  used: ReadonlySet<T>,
): T | undefined => {
  for (let i = firstOverlap(rows, prev.u0); i < rows.length; i++) {
    const row = rows[i]!;
    if (row.u0 > prev.u1) break;
    if (!used.has(row) && row.u1 - row.u0 <= prev.u1 - prev.u0 + 1) return row;
  }
  return undefined;
};

const extendChain = <T extends GableRow>(
  rowsByY: ReadonlyMap<number, readonly T[]>,
  maxY: number,
  start: T,
  used: Set<T>,
): T[] | undefined => {
  const chain = [start];
  let prev = start;
  for (let y = start.y + 1; y < maxY - 1; y++) {
    const match = nextRow(rowsByY.get(y) ?? [], prev, used);
    if (!match) break;
    used.add(match);
    chain.push(match);
    prev = match;
  }
  if (chain.length >= 2 && prev.u1 - prev.u0 <= start.u1 - start.u0) return chain;
  return undefined;
};

export const collectGableChains = <T extends GableRow>(
  rowsByY: ReadonlyMap<number, readonly T[]>,
  maxY: number,
): T[][] => {
  const used = new Set<T>();
  const chains: T[][] = [];
  for (const rows of rowsByY.values()) {
    for (const start of rows) {
      if (used.has(start) || start.u1 - start.u0 < 2) continue;
      const chain = extendChain(rowsByY, maxY, start, used);
      if (chain) chains.push(chain);
    }
  }
  return chains;
};
