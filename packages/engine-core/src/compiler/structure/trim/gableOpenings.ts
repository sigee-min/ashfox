import { openingsAt } from '../openingIndex';
import type { TrimCtx } from './context';
import type { GableTriangle } from './gableChains';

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
