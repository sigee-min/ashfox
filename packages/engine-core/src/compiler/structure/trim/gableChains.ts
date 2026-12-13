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

interface Suffix<T> {
  readonly row: T;
  readonly apex: T;
  readonly next: Suffix<T> | undefined;
}

const createExtender = <T extends GableRow>(
  rowsByY: ReadonlyMap<number, readonly T[]>,
  maxY: number,
  used: ReadonlySet<T>,
) => {
  const suffixes = new Map<T, Suffix<T>>();
  const extend = (row: T): Suffix<T> => {
    const cached = suffixes.get(row);
    // The first accepted chain touching a cached path follows it to its apex.
    // Once that apex is used, recompute to allow a different overlapping run.
    if (cached && !used.has(cached.apex)) return cached;
    const y = row.y + 1;
    const match = y < maxY - 1 ? nextRow(rowsByY.get(y) ?? [], row, used) : undefined;
    const next = match && extend(match);
    const suffix = { row, apex: next?.apex ?? row, next };
    suffixes.set(row, suffix);
    return suffix;
  };

  return extend;
};

const acceptChain = <T extends GableRow>(candidate: Suffix<T>, used: Set<T>): T[] | undefined => {
  const { row, apex } = candidate;
  if (!candidate.next || apex.u1 - apex.u0 > row.u1 - row.u0) return undefined;
  const chain: T[] = [];
  for (let part: Suffix<T> | undefined = candidate; part; part = part.next) {
    used.add(part.row);
    chain.push(part.row);
  }
  return chain;
};

export const collectGableChains = <T extends GableRow>(
  rowsByY: ReadonlyMap<number, readonly T[]>,
  maxY: number,
): T[][] => {
  const used = new Set<T>();
  const extend = createExtender(rowsByY, maxY, used);
  const chains: T[][] = [];
  for (const rows of rowsByY.values()) {
    for (const start of rows) {
      if (used.has(start) || start.u1 - start.u0 < 2) continue;
      const chain = acceptChain(extend(start), used);
      if (chain) chains.push(chain);
    }
  }
  return chains;
};
