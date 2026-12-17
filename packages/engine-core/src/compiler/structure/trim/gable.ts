import { isInteriorRoomAirCell } from '../spatial';
import { emitRuns } from '../mesh/batch';
import { gableCellKey, nativeVoxelAt, openingsAt, OPPOSITE } from '../spatial';
import { hasRoofSlopeFlank, type Span } from './context';
import type { CardinalFacing } from '../../../project/structure/contract';
import { OUTWARD } from '../spatial';
import { type TrimCtx, type V3 } from './context';
import { DIR_BIT, emitOutwardBox, trimSolid, trimVox } from './emit';
import type { TrimProfile } from './profile';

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

const collectGableChains = <T extends GableRow>(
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

export interface GableOpeningRect {
  readonly u0: number;
  readonly u1: number;
  readonly y0: number;
  readonly y1: number;
  readonly authored: boolean;
}

const rowSpanOpen = (
  isAuthored: (u: number, y: number) => boolean,
  u0: number,
  u1: number,
  y: number,
): boolean => {
  for (let u = u0; u <= u1; u += 1) if (!isAuthored(u, y)) return false;
  return true;
};

const scanAuthoredGableRect = (
  u0: number,
  uMax: number,
  y0: number,
  yApex: number,
  isAuthored: (u: number, y: number) => boolean,
): GableOpeningRect => {
  let u1 = u0;
  while (u1 + 1 <= uMax && isAuthored(u1 + 1, y0)) u1 += 1;
  let y1 = y0;
  while (y1 + 1 <= yApex && rowSpanOpen(isAuthored, u0, u1, y1 + 1)) y1 += 1;
  return { u0, u1, y0, y1, authored: true };
};

// Rasterize inclusive row intervals once. Only rows touched by panes need storage.
export class GableOpenings {
  readonly #rows = new Map<number, Uint8Array>();
  readonly #rects: GableOpeningRect[] = [];
  readonly #gable: GableTriangle;
  constructor(g: GableTriangle) {
    this.#gable = g;
  }
  get exclusions(): readonly GableOpeningRect[] {
    return this.#rects;
  }
  has(u: number, y: number): boolean {
    const mask = this.#rows.get(y);
    return mask !== undefined && mask[u - this.#gable.rows[y - this.#gable.yBase]!.u0] === 1;
  }
  add(rect: GableOpeningRect, pad = 0) {
    const g = this.#gable;
    let overlaps = false;
    for (let y = Math.max(g.yBase, rect.y0); y <= Math.min(g.yApex, rect.y1); y++) {
      const row = g.rows[y - g.yBase]!;
      if (rect.u1 < row.u0 || rect.u0 > row.u1) continue;
      const mask = this.#rows.get(y) ?? new Uint8Array(row.u1 - row.u0 + 1);
      mask.fill(1, Math.max(0, rect.u0 - row.u0), rect.u1 - row.u0 + 1);
      this.#rows.set(y, mask);
      overlaps = true;
    }
    if (overlaps) this.#rects.push(pad ? { ...rect, u0: rect.u0 - pad, u1: rect.u1 + pad } : rect);
  }
  addFeature(u: number, y: number, shutters: boolean) {
    this.add({ u0: u, u1: u, y0: y, y1: y, authored: false }, shutters ? 1 : 0);
  }
}

const gableSpan = (g: GableTriangle) => {
  let lo = Infinity,
    hi = -Infinity;
  for (const row of g.rows) {
    lo = Math.min(lo, row.u0);
    hi = Math.max(hi, row.u1);
  }
  return { lo, hi };
};

const declaredOpenings = (t: TrimCtx, g: GableTriangle, result: GableOpenings) => {
  if (!t.ctx.grid.openings.length) return;
  const { lo, hi } = gableSpan(g);
  const axis = g.ax ? 0 : 2;
  const fixed = g.ax ? 2 : 0;
  const hits = new Map<number, GableOpeningRect>();
  for (let u = lo; u <= hi; u++) {
    const column = openingsAt(
      t.ctx.grid.openings,
      g.ax ? u : g.v,
      g.ax ? g.v : u,
      g.yBase,
      g.yApex,
    );
    for (const { wall, from, to, order } of column) {
      if (wall !== g.dir || from[fixed] !== g.v || hits.has(order)) continue;
      hits.set(order, { u0: from[axis], u1: to[axis], y0: from[1], y1: to[1], authored: true });
    }
  }
  for (const [, rect] of [...hits].sort(([a], [b]) => a - b)) result.add(rect);
};

export function collectGableOpenings(
  t: TrimCtx,
  g: GableTriangle,
  isPane: (t: TrimCtx, x: number, y: number, z: number) => boolean,
) {
  const result = new GableOpenings(g);
  declaredOpenings(t, g, result);
  const available = (u: number, y: number) => {
    const row = g.rows[y - g.yBase]!;
    return (
      u >= row.u0 &&
      u <= row.u1 &&
      !result.has(u, y) &&
      isPane(t, g.ax ? u : g.v, y, g.ax ? g.v : u)
    );
  };
  for (const row of g.rows) {
    for (let u = row.u0; u <= row.u1; u++) {
      if (!available(u, row.y)) continue;
      const rect = scanAuthoredGableRect(u, row.u1, row.y, g.yApex, available);
      result.add(rect);
      u = rect.u1;
    }
  }
  return result;
}

interface RawGableRow extends GableRow {
  readonly hasOpening: boolean;
  readonly clearCount: number;
}

export const isTrimOpeningCell = (t: TrimCtx, x: number, y: number, z: number): boolean => {
  const st = nativeVoxelAt(t.ctx.grid, x, y, z);
  if (st <= 0) return false;
  const desc = t.ctx.descriptors[st];
  if (!desc) return false;
  return (
    desc.shape === 'pane' ||
    desc.shape === 'door' ||
    desc.shape === 'trapdoor' ||
    desc.shape === 'fence' ||
    desc.material === 'glass'
  );
};

const isWallTileMasonry = (t: TrimCtx, x: number, y: number, z: number): boolean => {
  const st = nativeVoxelAt(t.ctx.grid, x, y, z);
  if (st <= 0) return false;
  return !!t.ctx.descriptors[st]?.masonry;
};

const classifyGableRow = (
  t: TrimCtx,
  ax: boolean,
  v: number,
  ox: number,
  oz: number,
  y: number,
  u0: number,
  u1: number,
): RawGableRow | null => {
  let [clearCount, hasOpening] = [0, false];
  for (let u = u0; u <= u1; u += 1) {
    if (hasClearGableFace(t, ax ? u : v, y, ax ? v : u, ox, oz)) clearCount += 1;
    else hasOpening = true;
  }
  return clearCount > 0 ? { y, u0, u1, hasOpening, clearCount } : null;
};

const collectSliceGableRows = (
  t: TrimCtx,
  dir: CardinalFacing,
  ax: boolean,
  v: number,
  span: Span,
  y: number,
): RawGableRow[] => {
  const [ox, oz] = OUTWARD[dir];
  const ov = ax ? oz : ox;
  const rows: RawGableRow[] = [];
  const isRunCell = (u: number): boolean => {
    const [x, z] = [ax ? u : v, ax ? v : u];
    return (
      hasClearGableFace(t, x, y, z, ox, oz) ||
      (trimVox(t, x + ox, y, z + oz) <= 0 && isTrimOpeningCell(t, x, y, z))
    );
  };
  emitRuns(span.min, span.max + 1, isRunCell, (u0, u1) => {
    const flanked =
      hasRoofSlopeFlank(t, ax, v, ov, u0 - 1, y) && hasRoofSlopeFlank(t, ax, v, ov, u1 + 1, y);
    const row = flanked ? classifyGableRow(t, ax, v, ox, oz, y, u0, u1) : null;
    if (row) rows.push(row);
    return 0;
  });
  return rows;
};

const countRowMasonry = (t: TrimCtx, ax: boolean, v: number, r: RawGableRow) => {
  let [masonry, total] = [0, 0];
  for (let u = r.u0; u <= r.u1; u += 1) {
    const [x, z] = [ax ? u : v, ax ? v : u];
    if (!trimSolid(t, x, r.y, z)) continue;
    total += 1;
    if (isWallTileMasonry(t, x, r.y, z)) masonry += 1;
  }
  return { masonry, total };
};

const isMasonryTriangle = (
  t: TrimCtx,
  ax: boolean,
  v: number,
  rows: readonly RawGableRow[],
): boolean => {
  let [masonry, total] = [0, 0];
  for (const r of rows) {
    const c = countRowMasonry(t, ax, v, r);
    masonry += c.masonry;
    total += c.total;
  }
  return total > 0 && masonry * 2 >= total;
};

const buildTriangleFromRows = (
  t: TrimCtx,
  dir: CardinalFacing,
  ax: boolean,
  v: number,
  rows: readonly RawGableRow[],
): { readonly tri: GableTriangle; readonly hasOpening: boolean } => ({
  tri: {
    dir,
    v,
    ax,
    yBase: rows[0]!.y,
    yApex: rows[rows.length - 1]!.y,
    uBase0: rows[0]!.u0,
    uBase1: rows[0]!.u1,
    rows,
    masonryWall: isMasonryTriangle(t, ax, v, rows),
  },
  hasOpening: rows.some((r) => r.hasOpening),
});

export const scanSliceGables = (
  t: TrimCtx,
  dir: CardinalFacing,
  v: number,
  rows: readonly [number, Span][],
): readonly { readonly tri: GableTriangle; readonly hasOpening: boolean }[] => {
  const ax = dir === 'north' || dir === 'south';
  const rowsByY = new Map<number, RawGableRow[]>();
  for (const [y, span] of rows) {
    rowsByY.set(y, collectSliceGableRows(t, dir, ax, v, span, y));
  }
  return collectGableChains(rowsByY, t.ctx.maxY).map((chain) =>
    buildTriangleFromRows(t, dir, ax, v, chain),
  );
};

const emitGablePaneAndMullions = (
  t: TrimCtx,
  pos: V3,
  dir: CardinalFacing,
  prof: TrimProfile,
  smp: V3,
): number => {
  const o = prof.slots.opening;
  const backSkip = DIR_BIT[OPPOSITE[dir]];
  const mTile = o.mullionTile;
  return (
    emitOutwardBox(
      t,
      pos,
      dir,
      [0, 0.85, 2.8, 13.2, 2.5, 13.5, o.paneTile, backSkip, o.paneLayer],
      smp,
    ) +
    emitOutwardBox(t, pos, dir, [0.85, 1.65, 7.3, 8.7, 2.5, 13.5, mTile, backSkip], smp) +
    emitOutwardBox(t, pos, dir, [0.85, 1.65, 2.8, 13.2, 7.3, 8.7, mTile, backSkip], smp)
  );
};

const emitGableFrameAndSill = (
  t: TrimCtx,
  pos: V3,
  dir: CardinalFacing,
  prof: TrimProfile,
  smp: V3,
): number => {
  const o = prof.slots.opening;
  const backSkip = DIR_BIT[OPPOSITE[dir]];
  return (
    emitOutwardBox(t, pos, dir, [0, 2.2, 1.2, 3.0, 2.0, 14.2, o.jambTile, backSkip], smp) +
    emitOutwardBox(t, pos, dir, [0, 2.2, 13.0, 14.8, 2.0, 14.2, o.jambTile, backSkip], smp) +
    emitOutwardBox(t, pos, dir, [0, 2.6, 0.8, 15.2, 13.5, 15.8, o.headerTile, backSkip], smp) +
    emitOutwardBox(t, pos, dir, [0, 2.8, 0.8, 15.2, 0.5, 2.5, o.sillTile, backSkip], smp)
  );
};

const emitGableShutterWing = (
  t: TrimCtx,
  pos: V3,
  dir: CardinalFacing,
  u0: number,
  u1: number,
  prof: TrimProfile,
  smp: V3,
): number => {
  const eave = prof.slots.crown.eaveTile;
  const trim = prof.slots.opening.jambTile;
  const backSkip = DIR_BIT[OPPOSITE[dir]];
  return (
    emitOutwardBox(t, pos, dir, [0, 1.4, u0, u1, 2.2, 13.8, eave, backSkip], smp) +
    emitOutwardBox(t, pos, dir, [1.4, 2.0, u0 + 0.4, u1 - 0.4, 4.2, 5.4, trim, backSkip], smp) +
    emitOutwardBox(t, pos, dir, [1.4, 2.0, u0 + 0.4, u1 - 0.4, 10.6, 11.8, trim, backSkip], smp)
  );
};

export const emitGableWindowAssembly = (
  t: TrimCtx,
  ax: boolean,
  fixed: number,
  gy: number,
  uMid: number,
  dir: CardinalFacing,
  withShutters: boolean,
  prof: TrimProfile,
): number => {
  const [ox, oz] = OUTWARD[dir];
  const at = (u: number): V3 => [ax ? u : fixed, gy, ax ? fixed : u];
  const pos = at(uMid);
  const smp: V3 = [pos[0] + ox, gy, pos[2] + oz];
  let count =
    emitGablePaneAndMullions(t, pos, dir, prof, smp) +
    emitGableFrameAndSill(t, pos, dir, prof, smp);
  if (!withShutters || !prof.timberFrame) return count;
  const left = at(uMid - 1);
  const right = at(uMid + 1);
  if (hasClearGableFace(t, left[0], gy, left[2], ox, oz)) {
    count += emitGableShutterWing(t, left, dir, 9.5, 15.8, prof, [left[0] + ox, gy, left[2] + oz]);
  }
  if (hasClearGableFace(t, right[0], gy, right[2], ox, oz)) {
    count += emitGableShutterWing(t, right, dir, 0.2, 6.5, prof, [
      right[0] + ox,
      gy,
      right[2] + oz,
    ]);
  }
  return count;
};

export const emitGableLouverVent = (
  t: TrimCtx,
  ax: boolean,
  fixed: number,
  gy: number,
  uMid: number,
  dir: CardinalFacing,
  prof: TrimProfile,
): number => {
  const [ox, oz] = OUTWARD[dir];
  const pos: V3 = [ax ? uMid : fixed, gy, ax ? fixed : uMid];
  const smp: V3 = [pos[0] + ox, gy, pos[2] + oz];
  const backSkip = DIR_BIT[OPPOSITE[dir]];
  const slatTile = prof.slots.crown.eaveTile;
  let count =
    emitGableFrameAndSill(t, pos, dir, prof, smp) +
    emitOutwardBox(
      t,
      pos,
      dir,
      [0, 0.75, 2.8, 13.2, 2.4, 13.6, prof.slots.details.ventGrilleTile, backSkip],
      smp,
    );
  for (const sy of [3.4, 6.2, 9.0, 11.6]) {
    count += emitOutwardBox(
      t,
      pos,
      dir,
      [0.75, 1.8, 2.8, 13.2, sy, sy + 1.3, slatTile, backSkip],
      smp,
    );
  }
  return count;
};

export const pickGableFeatureCell = (
  t: TrimCtx,
  g: GableTriangle,
): {
  readonly row: GableRow;
  readonly uMid: number;
  readonly useWindow: boolean;
} | null => {
  const [ox, oz] = OUTWARD[g.dir];
  const targetIdx = Math.min(g.rows.length - 1, Math.max(0, Math.floor(g.rows.length * 0.35)));
  const candidates = [g.rows[targetIdx]!, ...g.rows];
  for (const row of candidates) {
    const span = row.u1 - row.u0 + 1;
    if (span < 3) continue;
    const uMid = Math.floor((row.u0 + row.u1) / 2);
    const cx = g.ax ? uMid : g.v;
    const cz = g.ax ? g.v : uMid;
    if (!hasClearGableFace(t, cx, row.y, cz, ox, oz)) continue;
    return { row, uMid, useWindow: span >= 5 && g.rows.length >= 3 };
  }
  return null;
};

export const recordCoverage = (g: GableTriangle, articulatedGables: Set<string>): void => {
  for (const row of g.rows) {
    for (let u = row.u0; u <= row.u1; u++) {
      articulatedGables.add(gableCellKey(g.dir, g.v, row.y, u));
    }
  }
};

export const hasClearGableFace = (
  t: TrimCtx,
  x: number,
  y: number,
  z: number,
  ox: number,
  oz: number,
): boolean =>
  trimSolid(t, x, y, z) &&
  trimVox(t, x + ox, y, z + oz) <= 0 &&
  !isInteriorRoomAirCell(t.ctx.grid, x + ox, y, z + oz);

export const isWallFramingCell = (t: TrimCtx, x: number, y: number, z: number): boolean => {
  const v = nativeVoxelAt(t.ctx.grid, x, y, z);
  return v > 0 && Boolean(t.ctx.descriptors[v]?.framing);
};
