import { groundLine } from '../support';
/**
 * Integer grid helpers, rotation, width and shoulder alignment, cross sections, tick relaxation.
 * Even widths: lo = -floor((w - 1) / 2), hi = floor(w / 2); extra cell sits on the + axis.
 */
import { compareText } from '@ashfox/internal-contracts';
import type {
  Bounds2,
  Cardinal,
  Cell2,
  CoverCurve,
  FootprintEnvelope,
  FrontageError,
  FrontageErrorCode,
  PathRank,
  QuarterTurn,
  StreetClass,
  UsableGrid,
  WalkCell,
  Waterline,
} from './types';

export const RANK_ORDER: Record<PathRank, number> = { central: 0, local: 1, access: 2 };
const COORD_LIMIT = 33_554_432;
export const CARDINALS: readonly Cardinal[] = Object.freeze([
  Object.freeze({ dx: 1, dz: 0 }),
  Object.freeze({ dx: 0, dz: 1 }),
  Object.freeze({ dx: -1, dz: 0 }),
  Object.freeze({ dx: 0, dz: -1 }),
]);
export const fail = (
  code: FrontageErrorCode,
  constraint: string,
  meta?: Omit<FrontageError, 'code' | 'constraint'>,
): { ok: false; error: FrontageError } => ({ ok: false, error: { code, ...meta, constraint } });
export const isSafeCoord = (v: number): boolean =>
  Number.isInteger(v) && v >= -COORD_LIMIT && v <= COORD_LIMIT;
export const stableId = (kind: string, seed: number, src: string, cell: Cell2): string =>
  `${kind}:${seed}:${src}:${cell.x}:${cell.z}`;
export { compareText };
export const isCardinal = (c: Cardinal): boolean =>
  Number.isInteger(c.dx) && Number.isInteger(c.dz) && Math.abs(c.dx) + Math.abs(c.dz) === 1;
const turnOf = (c: Cardinal): number => (c.dx !== 0 ? 1 - c.dx : 2 - c.dz); // index in CARDINALS
/** Where `part` of a footprint, in cells before rotation, lies once the footprint fills `at`. */
export const turnedPart = (
  fp: FootprintEnvelope,
  { minX: x, minZ: z, sizeX: w, sizeZ: d }: Omit<Waterline, 'draftTicks'>,
  r: QuarterTurn,
  at: Bounds2,
): Bounds2 => {
  const [farX, farZ] = [fp.sizeX - x - w, fp.sizeZ - z - d]; // cells beyond the part
  const turns = [
    [x, z, w, d],
    [z, farX, d, w],
    [farX, farZ, w, d],
    [farZ, x, d, w],
  ] as const;
  const [dx, dz, sizeX, sizeZ] = turns[r];
  const [minX, minZ] = [at.minX + dx, at.minZ + dz];
  return { minX, minZ, maxX: minX + sizeX - 1, maxZ: minZ + sizeZ - 1 };
};
/** Right-handed quarter-turn rotation around +Y (+Z rotated 1 turn -> +X). */
export const rotateCardinal = (c: Cardinal, turns: QuarterTurn): Cardinal =>
  CARDINALS[(turnOf(c) - turns + 4) % 4]!;
export const rotationForTargetNormal = (local: Cardinal, target: Cardinal): QuarterTurn =>
  ((turnOf(local) - turnOf(target) + 4) % 4) as QuarterTurn;
/** Cells of the bands on one side of a travel way. */
export const sideOf = ({ curb, shoulder, sidewalk, verge }: StreetClass): number =>
  curb + shoulder + sidewalk + verge;
/** The share of frontage built on at `d` blocks along the streets. */
export const coverAt = ({ distance, cover, between }: CoverCurve, d: number): number => {
  const next = distance.findIndex((at) => at > d);
  if (next === 0) return cover[0]!;
  if (next < 0) return cover[cover.length - 1]!;
  const from = next - 1;
  if (between === 'step') return cover[from]!;
  const share = (d - distance[from]!) / (distance[next]! - distance[from]!);
  return cover[from]! + (cover[next]! - cover[from]!) * share;
};
export const crossOffsets = (width: number): { readonly lo: number; readonly hi: number } => ({
  lo: -Math.floor((width - 1) / 2),
  hi: Math.floor(width / 2),
});
export const plazaBoundsOf = (c: Cell2, sz: readonly [number, number]): Bounds2 => {
  const ox = crossOffsets(sz[0]);
  const oz = crossOffsets(sz[1]);
  return { minX: c.x + ox.lo, maxX: c.x + ox.hi, minZ: c.z + oz.lo, maxZ: c.z + oz.hi };
};
/** Visits every cell of a cross-section strip (axis 0=X run, 1=Z run) or square corner. */
export const forEachCrossCell = (
  cx: number,
  cz: number,
  axis: number,
  corner: boolean,
  lo: number,
  hi: number,
  visit: (x: number, z: number) => boolean | void,
): boolean => {
  const bEnd = corner ? hi : lo;
  for (let a = lo; a <= hi; a += 1) {
    for (let b = lo; b <= bEnd; b += 1) {
      const x = corner || axis !== 0 ? cx + a : cx;
      const z = corner ? cz + b : axis === 0 ? cz + a : cz;
      if (visit(x, z) === false) return false;
    }
  }
  return true;
};
export const axisOf = (a: Cell2, b: Cell2): 0 | 1 => (a.x !== b.x ? 0 : 1);

/** The eight ways a street runs, turning from +x towards +z; the even ones are CARDINALS. */
export const HEADINGS: readonly Cardinal[] = Object.freeze(
  (
    [
      [1, 0],
      [1, 1],
      [0, 1],
      [-1, 1],
      [-1, 0],
      [-1, -1],
      [0, -1],
      [1, -1],
    ] as const
  ).map(([dx, dz]) => Object.freeze({ dx, dz })),
);
/** The heading of each step by its signs, row by row; none for no step. */
const HEADING_AT = [5, 6, 7, 4, -1, 0, 3, 2, 1];
export const headingOf = (a: Cell2, b: Cell2): number =>
  HEADING_AT[3 * Math.sign(b.z - a.z) + Math.sign(b.x - a.x) + 4]!;
/**
 * How a run lies, whichever way it is walked: 0 along x, 1 along x = z, 2 along z, 3 along
 * x = -z. `across` steps one cell to the side of a run, towards the side that takes the extra
 * cell of an even width.
 */
export const lieOf = (heading: number): number => heading % 4;
const ACROSS: readonly Cardinal[] = [HEADINGS[2]!, HEADINGS[3]!, HEADINGS[0]!, HEADINGS[1]!];

/**
 * The cells of a straight run of `steps` steps that lie within half the width `lo..hi` of its
 * line, each with the step of the run abreast of it.
 */
const forEachRunCell = (
  from: Cell2,
  heading: number,
  steps: number,
  lo: number,
  hi: number,
  visit: (x: number, z: number, step: number) => void,
): void => {
  const { dx, dz } = HEADINGS[heading]!;
  const side = ACROSS[lieOf(heading)]!;
  const lengthSquared = dx * dx + dz * dz;
  const unit = Math.sqrt(lengthSquared);
  // At a diagonal midpoint use the same cross section as the router, in either direction.
  const stepOf = heading < 4 ? Math.floor : Math.ceil;
  const half = (hi - lo + 1) / 2;
  const shift = (lo + hi) / 2;
  const end = { x: from.x + dx * steps, z: from.z + dz * steps };
  const reach = Math.ceil(half) + 1;
  for (let z = Math.min(from.z, end.z) - reach; z <= Math.max(from.z, end.z) + reach; z += 1) {
    for (let x = Math.min(from.x, end.x) - reach; x <= Math.max(from.x, end.x) + reach; x += 1) {
      const along = ((x - from.x) * dx + (z - from.z) * dz) / lengthSquared;
      const out = ((x - from.x) * side.dx + (z - from.z) * side.dz) / unit;
      if (along < 0 || along > steps || Math.abs(out - shift) >= half) continue;
      visit(x, z, stepOf(along));
    }
  }
};

const crossCache = new Map<number, readonly Cell2[]>();
/** The offsets from a centerline cell to the cells of its cross section, for a run lying `lie`. */
export const crossCells = (width: number, lie: number): readonly Cell2[] => {
  const key = width * 4 + lie;
  let cells = crossCache.get(key);
  if (!cells) {
    const { lo, hi } = crossOffsets(width);
    const found: Cell2[] = [];
    forEachRunCell({ x: 0, z: 0 }, lie, 1, lo, hi, (x, z, step) => {
      if (step === 0) found.push({ x, z });
    });
    crossCache.set(key, (cells = found));
  }
  return cells;
};

/** The pieces of a centerline that keep one heading, as indices of their first and last cell. */
const runsOf = (line: readonly Cell2[]): { first: number; last: number; heading: number }[] => {
  const out: { first: number; last: number; heading: number }[] = [];
  let first = 0;
  for (let i = 1; i < line.length; i += 1) {
    const heading = headingOf(line[i - 1]!, line[i]!);
    if (i + 1 < line.length && headingOf(line[i]!, line[i + 1]!) === heading) continue;
    out.push({ first, last: i, heading });
    first = i;
  }
  return out;
};

/**
 * Visits the cells of a street once each, in the order of its line, each with the line cell
 * nearest it: every run as wide as `lo..hi` says on its heading, and a round corner where the
 * line turns.
 */
export const forEachStreetCell = (
  line: readonly WalkCell[],
  lo: number,
  hi: number,
  visit: (x: number, z: number, at: WalkCell, lie: number) => void,
): void => {
  if (line.length === 1) {
    forEachCrossCell(line[0]!.x, line[0]!.z, 0, true, lo, hi, (x, z) => visit(x, z, line[0]!, 0));
    return;
  }
  const half = (hi - lo + 1) / 2;
  const shift = (lo + hi) / 2;
  const cells = new Map<string, { x: number; z: number; at: number; lie: number; off: number }>();
  runsOf(line).forEach(({ first, last, heading }, run) => {
    const lie = lieOf(heading);
    const add = (x: number, z: number, at: number) => {
      const off = (x - line[at]!.x) ** 2 + (z - line[at]!.z) ** 2;
      const key = `${x},${z}`;
      if (off < (cells.get(key)?.off ?? Infinity)) cells.set(key, { x, z, at, lie, off });
    };
    forEachRunCell(line[first]!, heading, last - first, lo, hi, (x, z, step) =>
      add(x, z, first + step),
    );
    if (run === 0) return;
    const { x, z } = line[first]!;
    forEachCrossCell(x, z, 0, true, lo, hi, (cx, cz) => {
      if (Math.hypot(cx - x - shift, cz - z - shift) < half) add(cx, cz, first);
    });
  });
  for (const { x, z, at, lie } of [...cells.values()].sort((a, b) => a.at - b.at))
    visit(x, z, line[at]!, lie);
};

/** A straight stretch of a centerline: `lat` says which parallel it is on, `from..to` how far. */
interface Run {
  readonly lie: number;
  readonly lat: number;
  readonly from: number;
  readonly to: number;
  readonly first: number;
  readonly last: number;
}
/** Straight stretches longer than `width` cells; anything shorter is a bend, not a run. */
export const straightRuns = (line: readonly Cell2[], width: number): Run[] =>
  runsOf(line).flatMap(({ first, last, heading }) => {
    if (last - first + 1 <= width) return [];
    const lie = lieOf(heading);
    const lat = ({ x, z }: Cell2) => [z, z - x, x, z + x][lie]!;
    const along = ({ x, z }: Cell2) => [x, x + z, z, x - z][lie]!;
    const [a, b] = [along(line[first]!), along(line[last]!)];
    const span = { from: Math.min(a, b), to: Math.max(a, b) };
    return [{ lie, lat: lat(line[first]!), ...span, first, last }];
  });
export const inGrid = (g: UsableGrid, x: number, z: number): boolean =>
  x >= g.minX && x < g.minX + g.sizeX && z >= g.minZ && z < g.minZ + g.sizeZ;
export const boundsInGrid = (g: UsableGrid, b: Bounds2): boolean =>
  inGrid(g, b.minX, b.minZ) && inGrid(g, b.maxX, b.maxZ);
export const gridIndex = (g: UsableGrid, x: number, z: number): number =>
  (z - g.minZ) * g.sizeX + (x - g.minX);
export const cellAt = (g: UsableGrid, idx: number): Cell2 => ({
  x: g.minX + (idx % g.sizeX),
  z: g.minZ + Math.floor(idx / g.sizeX),
});
export const manhattan = (a: Cell2, b: Cell2): number => Math.abs(a.x - b.x) + Math.abs(a.z - b.z);
export const overlaps = (a: Bounds2, b: Bounds2, gap = 0): boolean =>
  a.minX <= b.maxX + gap &&
  a.maxX >= b.minX - gap &&
  a.minZ <= b.maxZ + gap &&
  a.maxZ >= b.minZ - gap;
export const inBounds = (b: Bounds2, x: number, z: number, margin = 0): boolean =>
  x >= b.minX - margin && x <= b.maxX + margin && z >= b.minZ - margin && z <= b.maxZ + margin;
export const expandBounds = (b: Bounds2, margin: number): Bounds2 => ({
  minX: b.minX - margin,
  minZ: b.minZ - margin,
  maxX: b.maxX + margin,
  maxZ: b.maxZ + margin,
});
export const boundsOf = (cells: readonly Cell2[], margin = 0, initial?: Bounds2): Bounds2 => {
  const bounds = initial
    ? { ...initial }
    : { minX: Infinity, maxX: -Infinity, minZ: Infinity, maxZ: -Infinity };
  for (const { x, z } of cells) {
    bounds.minX = Math.min(bounds.minX, x);
    bounds.maxX = Math.max(bounds.maxX, x);
    bounds.minZ = Math.min(bounds.minZ, z);
    bounds.maxZ = Math.max(bounds.maxZ, z);
  }
  return margin === 0 ? bounds : expandBounds(bounds, margin);
};

export const clipped = (g: UsableGrid, b: Bounds2, margin: number): Bounds2 => ({
  minX: Math.max(b.minX - margin, g.minX),
  maxX: Math.min(b.maxX + margin, g.minX + g.sizeX - 1),
  minZ: Math.max(b.minZ - margin, g.minZ),
  maxZ: Math.min(b.maxZ + margin, g.minZ + g.sizeZ - 1),
});

export const someInBounds = (
  g: UsableGrid,
  b: Bounds2,
  matches: (i: number) => boolean,
  margin = 0,
): boolean => {
  const { minX, maxX, minZ, maxZ } = clipped(g, b, margin);
  for (let z = minZ; z <= maxZ; z += 1) {
    for (let i = gridIndex(g, minX, z), x = minX; x <= maxX; x += 1, i += 1)
      if (matches(i)) return true;
  }
  return false;
};

/** Writes `value` to every cell of `b` (expanded by `margin`) inside `g`. */
export const fillBounds = (
  g: UsableGrid,
  mask: Uint8Array,
  b: Bounds2,
  value: number,
  margin = 0,
): void => {
  const { minX, maxX, minZ, maxZ } = clipped(g, b, margin);
  for (let z = minZ; z <= maxZ && minX <= maxX; z += 1)
    mask.fill(value, gridIndex(g, minX, z), gridIndex(g, maxX, z) + 1);
};
/** Cardinal steps from every cell to the nearest marked one; far beyond the grid without any. */
export const distanceFrom = (g: UsableGrid, marked: Uint8Array, limit = 1_000_000): Int32Array => {
  const out = new Int32Array(g.sizeX * g.sizeZ).fill(limit);
  const { sizeX } = g;
  for (let i = 0; i < out.length; i += 1) {
    if (marked[i]) out[i] = 0;
    else {
      if (i >= sizeX) out[i] = Math.min(out[i]!, out[i - sizeX]! + 1);
      if (i % sizeX) out[i] = Math.min(out[i]!, out[i - 1]! + 1);
    }
  }
  for (let i = out.length - 1; i >= 0; i -= 1) {
    if (i + sizeX < out.length) out[i] = Math.min(out[i]!, out[i + sizeX]! + 1);
    if ((i + 1) % sizeX) out[i] = Math.min(out[i]!, out[i + 1]! + 1);
  }
  return out;
};
export const isLandCell = (g: UsableGrid, idx: number): boolean =>
  g.usable[idx] === 1 && g.water[idx] === 0;
/** The highest water surface beside (x, z), below which nothing public lies. */
export const waterBeside = (g: UsableGrid, x: number, z: number): number =>
  CARDINALS.reduce((top, { dx, dz }) => {
    const i = gridIndex(g, x + dx, z + dz);
    const wet = inGrid(g, x + dx, z + dz) && g.water[i] !== 0;
    return wet ? Math.max(top, groundLine(g, i)) : top;
  }, -Infinity);
/** In-place insertion sort on buf[0..len-1], returning lower median (ties go lower). */
export const lowerMedianBuf = (buf: Int32Array | number[], len: number): number => {
  for (let i = 1; i < len; i += 1) {
    const v = buf[i]!;
    let j = i - 1;
    while (j >= 0 && buf[j]! > v) {
      buf[j + 1] = buf[j]!;
      j -= 1;
    }
    buf[j + 1] = v;
  }
  return len > 0 ? buf[(len - 1) >> 1]! : 0;
};
/**
 * Solves ticks[i] in [lo[i], hi[i]] with |dy| <= rise[i] from the cell before, one tick where
 * unstated, staying closest to target[i].
 */
export const relaxBoundedTicks = (
  loIn: readonly number[],
  hiIn: readonly number[],
  target: readonly number[],
  rise: readonly number[] = [],
): number[] | null => {
  const most = (i: number) => rise[i] ?? 1;
  const n = loIn.length;
  if (n === 0) return [];
  const lo = loIn.slice();
  const hi = hiIn.slice();
  if (lo[0]! > hi[0]!) return null;
  for (let i = 1; i < n; i += 1) {
    lo[i] = Math.max(lo[i]!, lo[i - 1]! - most(i));
    hi[i] = Math.min(hi[i]!, hi[i - 1]! + most(i));
    if (lo[i]! > hi[i]!) return null;
  }
  for (let i = n - 2; i >= 0; i -= 1) {
    lo[i] = Math.max(lo[i]!, lo[i + 1]! - most(i + 1));
    hi[i] = Math.min(hi[i]!, hi[i + 1]! + most(i + 1));
    if (lo[i]! > hi[i]!) return null;
  }
  const out = new Array<number>(n);
  out[0] = Math.min(hi[0]!, Math.max(lo[0]!, target[0]!));
  for (let i = 1; i < n; i += 1) {
    const step = most(i);
    out[i] = Math.min(hi[i]!, out[i - 1]! + step, Math.max(lo[i]!, out[i - 1]! - step, target[i]!));
  }
  return out;
};
