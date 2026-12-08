import {
  gridCellIndex,
  isPointDryAndInBounds,
  type StreetEdge,
  type VillageTerrainEnv,
  type Xz,
} from './contract';

export interface StreetBasis {
  readonly forward: Xz;
  readonly right: Xz;
}

/** The one cardinal forward/right frame every plan lays its streets in. */
export const streetBasis = (axisRad: number): StreetBasis => ({
  forward: [Math.round(Math.sin(axisRad)), Math.round(Math.cos(axisRad))],
  right: [Math.round(Math.cos(axisRad)), Math.round(-Math.sin(axisRad))],
});

export const alongBasis = (origin: Xz, dir: Xz, side: Xz, u: number, v: number): Xz => [
  origin[0] + dir[0] * u + side[0] * v,
  origin[1] + dir[1] * u + side[1] * v,
];

/** Clear ground a street keeps beside its centre line, so no voxel under it dips into a stream. */
const BANK_CLEAR_M = 1.5;
const BANK_PROBES: readonly Xz[] = [-1, 0, 1].flatMap((x) =>
  [-1, 0, 1].map((z): Xz => [x * BANK_CLEAR_M, z * BANK_CLEAR_M]),
);

const isStreetGround = (env: VillageTerrainEnv, x: number, z: number): boolean =>
  BANK_PROBES.every(
    ([ox, oz]) =>
      isPointDryAndInBounds(env, x + ox, z + oz, 1.5) &&
      env.riverMask[gridCellIndex(env, x + ox, z + oz)]! < 0.15,
  );

export const isSegmentDry = (env: VillageTerrainEnv, a: Xz, b: Xz): boolean => {
  const steps = Math.max(2, Math.ceil(Math.hypot(b[0] - a[0], b[1] - a[1])));
  for (let i = 0; i <= steps; i += 1) {
    const t = i / steps;
    if (!isStreetGround(env, a[0] + (b[0] - a[0]) * t, a[1] + (b[1] - a[1]) * t)) return false;
  }
  return true;
};

const STATION_M = 4;
/** Lateral metres a street may move per station: a bend, never a corner. */
const MAX_SHIFT = 2;
/** Most a street may climb between stations; an open-ended one stops short of steeper ground. */
const MAX_STATION_RISE = 2;
const CLIMB_COST = 2.2;
const SHIFT_COST = 0.35;
const CURVE_COST = 0.12;

interface TraceInput {
  readonly env: VillageTerrainEnv;
  /** Level the settlement will grade a spot to. */
  readonly gradeAt: (at: Xz) => number;
  readonly from: Xz;
  /** Cardinal heading the street keeps while it bends. */
  readonly dir: Xz;
  readonly length: number;
  /** Signed lateral bow in metres; closes the sightline down the street. */
  readonly bow: number;
  /** Ground the street may not cross, such as building sites. */
  readonly isTaken: (p: Xz) => boolean;
  /** Returns to the heading line at the far end, for streets that must meet a gate. */
  readonly fixedEnd: boolean;
  /** Streets this one must keep clear of once it has left its junction. */
  readonly avoid?: readonly StreetEdge[];
  readonly avoidM?: number;
}

interface TraceCell {
  readonly cost: number;
  readonly prev: number;
}

const isBlocked = (t: TraceInput, p: Xz, along: number): boolean => {
  // A stream can be narrower than a station, so the ground since the last one counts too.
  const behind: Xz = [p[0] - t.dir[0] * STATION_M, p[1] - t.dir[1] * STATION_M];
  if (along > 0 && !isSegmentDry(t.env, behind, p)) return true;
  const atEnd = t.fixedEnd && t.length - along < STATION_M;
  if (along > 0 && !atEnd && t.isTaken(p)) return true;
  const gap = t.avoidM ?? 0;
  if (gap <= 0 || along < gap) return false;
  return (t.avoid ?? []).some((e) =>
    e.points.some((q) => Math.abs(q[0] - p[0]) < gap && Math.hypot(q[0] - p[0], q[1] - p[1]) < gap),
  );
};

const bestPrevious = (
  prev: readonly (TraceCell | null)[],
  heights: readonly number[],
  idx: number,
  h: number,
  maxRise: number,
): TraceCell | null => {
  let best: TraceCell | null = null;
  for (let d = -MAX_SHIFT; d <= MAX_SHIFT; d += 1) {
    const from = prev[idx + d];
    const rise = Math.abs(h - heights[idx + d]!);
    if (!from || rise > maxRise) continue;
    const cost = from.cost + rise * CLIMB_COST + d * d * SHIFT_COST;
    if (!best || cost < best.cost) best = { cost, prev: idx + d };
  }
  return best;
};

const pickTerminal = (row: readonly (TraceCell | null)[], forced: number | null): number => {
  if (forced !== null) return row[forced] ? forced : -1;
  let best = -1;
  row.forEach((c, i) => {
    if (c && (best < 0 || c.cost < row[best]!.cost)) best = i;
  });
  return best;
};

const walkBack = (
  rows: readonly (readonly (TraceCell | null)[])[],
  terminal: number,
  at: (s: number, i: number) => Xz,
): readonly Xz[] => {
  const out: Xz[] = [];
  let idx = terminal;
  for (let s = rows.length - 1; s >= 0; s -= 1) {
    out.push(at(s, idx));
    idx = rows[s]![idx]!.prev;
  }
  return out.reverse();
};

/**
 * Traces a gently bending street along the contour: a shortest path over lateral offsets that
 * trades climb against curvature. Returns `null` when the ground allows no street.
 */
export const traceStreet = (t: TraceInput): readonly Xz[] | null => {
  const side: Xz = [t.dir[1], -t.dir[0]];
  const stations = Math.max(2, Math.round(t.length / STATION_M));
  const step = t.length / stations;
  const reach = Math.max(MAX_SHIFT, Math.ceil(Math.abs(t.bow)) + 4);
  const at = (s: number, i: number): Xz => alongBasis(t.from, t.dir, side, s * step, i - reach);
  const width = reach * 2 + 1;
  const rows: (TraceCell | null)[][] = [
    Array.from({ length: width }, (_, i) => (i === reach ? { cost: 0, prev: -1 } : null)),
  ];
  const [maxRise, swing] = t.fixedEnd ? [Infinity, Math.PI] : [MAX_STATION_RISE, Math.PI * 0.6];
  let heights = Array.from({ length: width }, (_, i) => t.gradeAt(at(0, i)));
  for (let s = 1; s <= stations; s += 1) {
    const target = reach + t.bow * Math.sin((s / stations) * swing);
    const next = Array.from({ length: width }, (_, i) => t.gradeAt(at(s, i)));
    const row = next.map((h, i) => {
      const from = bestPrevious(rows[s - 1]!, heights, i, h, maxRise);
      const open = from && !isBlocked(t, at(s, i), s * step);
      return open ? { ...from, cost: from.cost + (i - target) ** 2 * CURVE_COST } : null;
    });
    if (row.every((c) => c === null)) break;
    rows.push(row);
    heights = next;
  }
  if (t.fixedEnd && rows.length <= stations) return null;
  const terminal = pickTerminal(rows[rows.length - 1]!, t.fixedEnd ? reach : null);
  return terminal < 0 || rows.length < 3 ? null : walkBack(rows, terminal, at);
};
