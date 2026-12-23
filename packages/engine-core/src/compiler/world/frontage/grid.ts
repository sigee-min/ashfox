/**
 * Integer grid helpers, rotation, width and shoulder alignment, cross sections, tick relaxation.
 * Even widths: lo = -floor((w - 1) / 2), hi = floor(w / 2); extra cell sits on the + axis.
 */
import type {
  Bounds2,
  Cardinal,
  Cell2,
  FootprintEnvelope,
  FrontageError,
  FrontageErrorCode,
  PathRank,
  QuarterTurn,
  RegionTile,
  UsableGrid,
  WalkCell,
  Waterline,
  ZoneScale,
} from './types';

export const DEFAULT_MAX_CUT_FILL = 2; // half-block ticks (1 block)
export const APPROACH_CLIMB_SLACK = 1; // street -> D approach cells -> pad = D + 1 steps
export const BRIDGE_DETOUR_FACTOR = 2; // bridge only when no land route or land > 2 * bridge
export const STREET_GAP = 6; // clear cells between two street runs, shoulders not counted
export const BRANCH_TAIL = 3; // cells a branch continues behind its last house
export const BRANCH_STUB = 8; // cells a branch without houses keeps beyond its junction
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
export const regionTileOf = (x: number, z: number, tileBlocks: number): RegionTile => ({
  tx: Math.floor(x / tileBlocks),
  tz: Math.floor(z / tileBlocks),
});
export const stableId = (kind: string, seed: number, src: string, cell: Cell2): string =>
  `${kind}:${seed}:${src}:${cell.x}:${cell.z}`;
export const compareText = (a: string, b: string): number => (a < b ? -1 : a > b ? 1 : 0);
export const isCardinal = (c: Cardinal): boolean =>
  Number.isInteger(c.dx) && Number.isInteger(c.dz) && Math.abs(c.dx) + Math.abs(c.dz) === 1;
const turnOf = (c: Cardinal): number => (c.dx !== 0 ? 1 - c.dx : 2 - c.dz); // index in CARDINALS
/** Where `part` of a footprint, in cells before rotation, lies once the footprint fills `at`. */
export const turnedPart = (
  fp: FootprintEnvelope,
  { minX: x, minZ: z, sizeX: w, sizeZ: d }: Waterline,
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
/** Fixed traversable width by zone scale and path rank; null when forbidden. */
const WIDTHS: Record<ZoneScale, Record<PathRank, number | null>> = {
  small: { access: 2, local: 3, central: null },
  medium: { access: 2, local: 3, central: 4 },
  large: { access: 2, local: 3, central: 5 },
};
export const resolveStreetWidth = (scale: ZoneScale, rank: PathRank): number | null =>
  WIDTHS[scale][rank];
/** Shoulders: none for access, 1 cell on each side for local and central. */
export const shoulderForRank = (rank: PathRank): number => (rank === 'access' ? 0 : 1);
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
/** Visits the cells of a street: every cross section, then the square at each bend. */
export const forEachStreetCell = (
  line: readonly WalkCell[],
  lo: number,
  hi: number,
  visit: (x: number, z: number, at: WalkCell) => void,
): void => {
  const bends: WalkCell[] = [];
  line.forEach((c, i) => {
    const into = i > 0 ? axisOf(line[i - 1]!, c) : -1;
    const out = i + 1 < line.length ? axisOf(c, line[i + 1]!) : -1;
    const across = (axis: number) =>
      forEachCrossCell(c.x, c.z, axis, false, lo, hi, (x, z) => visit(x, z, c));
    across(into >= 0 ? into : Math.max(0, out));
    if (into >= 0 && out >= 0 && into !== out) {
      across(out);
      bends.push(c);
    }
  });
  for (const c of bends) forEachCrossCell(c.x, c.z, 0, true, lo, hi, (x, z) => visit(x, z, c));
};
/** A straight stretch of a centerline: `lat` is the fixed coordinate, `from..to` the other. */
interface Run {
  readonly axis: 0 | 1;
  readonly lat: number;
  readonly from: number;
  readonly to: number;
  readonly first: number;
  readonly last: number;
}
/** Straight stretches longer than `width` cells; anything shorter is a bend, not a run. */
export const straightRuns = (line: readonly Cell2[], width: number): Run[] => {
  const out: Run[] = [];
  let first = 0;
  for (let i = 1; i < line.length; i += 1) {
    const axis = axisOf(line[i - 1]!, line[i]!);
    if (i + 1 < line.length && axisOf(line[i]!, line[i + 1]!) === axis) continue;
    if (i - first + 1 > width) {
      const a = axis === 0 ? line[first]!.x : line[first]!.z;
      const b = axis === 0 ? line[i]!.x : line[i]!.z;
      const lat = axis === 0 ? line[i]!.z : line[i]!.x;
      out.push({ axis, lat, from: Math.min(a, b), to: Math.max(a, b), first, last: i });
    }
    first = i;
  }
  return out;
};
export const inGrid = (g: UsableGrid, x: number, z: number): boolean =>
  x >= g.minX && x < g.minX + g.sizeX && z >= g.minZ && z < g.minZ + g.sizeZ;
export const gridIndex = (g: UsableGrid, x: number, z: number): number =>
  (z - g.minZ) * g.sizeX + (x - g.minX);
export const isLandCell = (g: UsableGrid, idx: number): boolean =>
  g.usable[idx] === 1 && g.water[idx] === 0;
/** The highest water surface beside (x, z), below which nothing public lies. */
export const waterBeside = (g: UsableGrid, x: number, z: number): number =>
  CARDINALS.reduce((top, { dx, dz }) => {
    const i = gridIndex(g, x + dx, z + dz);
    const wet = inGrid(g, x + dx, z + dz) && g.water[i] !== 0;
    return wet ? Math.max(top, g.waterLevelTicks[i]!) : top;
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
/** Solves ticks[i] in [lo[i], hi[i]] with |dy| <= 1, staying closest to target[i]. */
export const relaxBoundedTicks = (
  loIn: readonly number[],
  hiIn: readonly number[],
  target: readonly number[],
): number[] | null => {
  const n = loIn.length;
  if (n === 0) return [];
  const lo = loIn.slice();
  const hi = hiIn.slice();
  if (lo[0]! > hi[0]!) return null;
  for (let i = 1; i < n; i += 1) {
    lo[i] = Math.max(lo[i]!, lo[i - 1]! - 1);
    hi[i] = Math.min(hi[i]!, hi[i - 1]! + 1);
    if (lo[i]! > hi[i]!) return null;
  }
  for (let i = n - 2; i >= 0; i -= 1) {
    lo[i] = Math.max(lo[i]!, lo[i + 1]! - 1);
    hi[i] = Math.min(hi[i]!, hi[i + 1]! + 1);
    if (lo[i]! > hi[i]!) return null;
  }
  const out = new Array<number>(n);
  out[0] = Math.min(hi[0]!, Math.max(lo[0]!, target[0]!));
  for (let i = 1; i < n; i += 1) {
    out[i] = Math.min(hi[i]!, out[i - 1]! + 1, Math.max(lo[i]!, out[i - 1]! - 1, target[i]!));
  }
  return out;
};
