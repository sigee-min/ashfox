/**
 * Single post-producer border stage resolving roads, lanes, plazas, corner returns, and worn
 * turf boundaries into sparse world-coordinate 1/16m-lattice cell records (`streetSections`).
 *
 * Pipeline: window/halo setup -> corridors, caps, corner returns -> per-cell convex partition
 * and snap-rounded exact arrangement -> short curb pruning -> corner chamfers -> border sync
 * and post-prune riser assignment.
 */
import { compareText } from '@ashfox/internal-contracts';
import {
  ROAD_MARKINGS,
  STREET_SECTION_METRICS,
} from '../../../../../library/sdk/spec/roadSurfaces';
import { columnGridIndex, columnTopHeight } from '../columnTop';
import type {
  BorderEdgeClass,
  StreetSectionPiece,
  StreetSectionRecord,
  WorldCompiledRoad,
  WorldCompiledSettlement,
  WorldHeightfield,
} from '../contract';
import { effectiveRoadMask } from '../corridorClearance';
import type { RoadBindings } from '../biomeProfiles';
import { roadSurfaceAt, streetSection, surfaceIndexOf } from '../roadSurface';
import { WATER_FLUSH_OFFSET, waterSurface } from '../waterSurface';
import { blendCurveWeight } from '../civilGrade';

const STREET_SUB = 16;
const STREET_BORDER_MARGIN_M = 4;
const ROAD_MIN_MASK = 0.36;
const CURB_WIDTH_M = 0.35;
const CHAMFER_SUB = 6;
const ARC_SEGMENTS = 6;
const CELL_KEY_BIAS = 1 << 23;
const CELL_KEY_STRIDE = 1 << 24;
const CLIP_EPS = 1e-7;
const MIN_PARTITION_AREA2 = 1e-10;

export const CELL_SIDES: readonly (readonly [number, number])[] = [
  [-1, 0],
  [1, 0],
  [0, 1],
  [0, -1],
];

type EdgeKind = 'none' | 'shoulder' | 'curb' | 'gutter';
export type DrainDirection = -1 | 0 | 1;
type Point2d = readonly [number, number];
type Bounds2d = readonly [number, number, number, number];
type MutableBounds2d = [number, number, number, number];
type StreetSectionMap = Record<number, StreetSectionRecord>;
type StreetBorderSurface = Pick<
  WorldHeightfield,
  | 'size'
  | 'gridSize'
  | 'cellSize'
  | 'heights'
  | 'seaLevel'
  | 'roadMask'
  | 'roadSurface'
  | 'roadTiles'
  | 'waterLevel'
  | 'cavePortalMask'
>;
type Window2d = {
  readonly minX: number;
  readonly minZ: number;
  readonly maxX: number;
  readonly maxZ: number;
};
type StreetBorderOptions = {
  readonly window?: Window2d;
  readonly haloM?: number;
  readonly owners?: Record<number, readonly string[]>;
};
type EdgeSpec = { readonly kind: EdgeKind; readonly height: number; readonly surface?: string };
export interface StreetDrainOptions {
  readonly drainStations?: readonly number[];
  readonly drainageDirection?: DrainDirection;
}
type CellInfo = {
  readonly topY: number;
  readonly blocked: boolean;
  readonly paved: boolean;
  readonly tile: string;
};
type Band = {
  readonly lo: number;
  hi: number;
  readonly tile: string;
  readonly curbH: number;
  readonly edge: BorderEdgeClass;
  readonly outer: boolean;
};
type LaneInput = { readonly width: number; readonly offset: number; readonly surface: string };
type Chord = { readonly nx: number; readonly nz: number; readonly lim: number };
type Seg2 = {
  readonly ax: number;
  readonly az: number;
  readonly bx: number;
  readonly bz: number;
  readonly tx: number;
  readonly tz: number;
  readonly nx: number;
  readonly nz: number;
  readonly len: number;
  readonly along0: number;
  readonly miterStart: Point2d;
  readonly miterEnd: Point2d;
};
type Corridor = {
  readonly id: string;
  readonly priority: number;
  readonly halfWidth: number;
  readonly outerWidth: number;
  readonly returnRadius: number;
  readonly edgeTile: string;
  readonly outerBand: Band | null;
  readonly bands: Band[];
  readonly tiles: ReadonlySet<string>;
  readonly drainStations: readonly number[];
  readonly segments: Seg2[];
  readonly bounds: Bounds2d;
  endCaps: [Chord[][], Chord[][]];
};
type Fillet = {
  readonly id: string;
  readonly priority: number;
  readonly bounds: Bounds2d;
  readonly innerPolys: Point2d[][];
  readonly innerTile: string;
  readonly outerPolys: Point2d[][];
  readonly outerBand: Band | null;
};
type Plaza = {
  readonly x: number;
  readonly z: number;
  readonly r: number;
  readonly edge: BorderEdgeClass;
};
type Painted = {
  readonly poly: Point2d[];
  readonly tile: string;
  readonly curbH: number;
  readonly edge: BorderEdgeClass;
  readonly owner: string;
};
type Obstacle = {
  readonly cx: number;
  readonly cz: number;
  readonly fx: number;
  readonly fz: number;
  readonly hw: number;
  readonly hd: number;
  readonly rad: number;
};
type PendingCell = {
  readonly flatTile: string;
  readonly rawTile: string;
  readonly pieces: StreetSectionPiece[];
  readonly owners: string[];
};

// --- Shared coordinate & lattice helpers ---

export const worldToCell = (worldCoord: number): number => Math.floor(worldCoord + 1e-9);

export const cellKey = (cellX: number, cellZ: number): number =>
  (cellZ + CELL_KEY_BIAS) * CELL_KEY_STRIDE + (cellX + CELL_KEY_BIAS);

const decodeCellKey = (key: number): [number, number] => {
  const cellZ = Math.floor(key / CELL_KEY_STRIDE) - CELL_KEY_BIAS;
  return [key - (cellZ + CELL_KEY_BIAS) * CELL_KEY_STRIDE - CELL_KEY_BIAS, cellZ];
};

const clampCell = (w: number, lo: number, hi: number): number =>
  Math.max(lo, Math.min(hi, worldToCell(w)));

export const forEachPieceEdge = (
  piece: StreetSectionPiece,
  visit: (ax: number, az: number, bx: number, bz: number, edgeIndex: number) => void,
): void => {
  const pts = piece.pts;
  const count = pts.length / 2;
  for (let i = 0; i < count; i += 1) {
    const next = (i + 1) % count;
    visit(pts[i * 2]!, pts[i * 2 + 1]!, pts[next * 2]!, pts[next * 2 + 1]!, i);
  }
};

/** Returns `[-X, +X, +Z, -Z]` side index matching `WORLD_FACE_EDGE`, or `-1` for inner edges. */
export const sideOfCellEdge = (ax: number, az: number, bx: number, bz: number): number => {
  if (ax === 0 && bx === 0) return 0;
  if (ax === STREET_SUB && bx === STREET_SUB) return 1;
  if (az === STREET_SUB && bz === STREET_SUB) return 2;
  if (az === 0 && bz === 0) return 3;
  return -1;
};

const intKey = (x: number, z: number): number => x * 32 + z;
const fromIntKey = (k: number): Point2d => [k >> 5, k & 31];
const dirKey = (a: number, b: number): number => a * 1024 + b;
const edgeKey = (a: number, b: number): number => (a < b ? a * 1024 + b : b * 1024 + a);
const edgeA = (ek: number): number => ek >> 10;
const edgeB = (ek: number): number => ek & 1023;
const intCross = (ax: number, az: number, bx: number, bz: number, cx: number, cz: number): number =>
  (bx - ax) * (cz - az) - (bz - az) * (cx - ax);
const clampSub = (v: number): number => Math.max(0, Math.min(STREET_SUB, Math.round(v)));
const snapLocal = (wx: number, wz: number, cx: number, cz: number): number =>
  intKey(clampSub((wx - cx) * STREET_SUB), clampSub((wz - cz) * STREET_SUB));

/** Ear-clips an upward-wound lattice ring (`signedArea2 < 0`) into non-degenerate index triples. */
export const triangulateLatticePts = (pts: readonly number[]): number[] => {
  const count = pts.length / 2;
  if (count < 3) return [];
  const ring = Array.from({ length: count }, (_, i) => i);
  const cross = (a: number, b: number, c: number): number =>
    intCross(
      pts[a * 2]!,
      pts[a * 2 + 1]!,
      pts[b * 2]!,
      pts[b * 2 + 1]!,
      pts[c * 2]!,
      pts[c * 2 + 1]!,
    );
  const inside = (p: number, a: number, b: number, c: number): boolean =>
    cross(a, b, p) <= 0 && cross(b, c, p) <= 0 && cross(c, a, p) <= 0;
  for (let i = 0; i < ring.length && ring.length >= 3;) {
    const prev = ring[(i + ring.length - 1) % ring.length]!;
    const next = ring[(i + 1) % ring.length]!;
    if (cross(prev, ring[i]!, next) === 0) {
      ring.splice(i, 1);
      i = Math.max(0, i - 1);
    } else i += 1;
  }
  const tris: number[] = [];
  for (let guard = ring.length * ring.length + 4; ring.length > 3 && guard > 0; guard -= 1) {
    const ear = ring.findIndex((curr, i) => {
      const prev = ring[(i + ring.length - 1) % ring.length]!;
      const next = ring[(i + 1) % ring.length]!;
      return (
        cross(prev, curr, next) < 0 &&
        !ring.some((p) => p !== prev && p !== curr && p !== next && inside(p, prev, curr, next))
      );
    });
    if (ear < 0) break;
    tris.push(
      ring[(ear + ring.length - 1) % ring.length]!,
      ring[ear]!,
      ring[(ear + 1) % ring.length]!,
    );
    ring.splice(ear, 1);
  }
  if (ring.length === 3 && cross(ring[0]!, ring[1]!, ring[2]!) < 0)
    tris.push(ring[0]!, ring[1]!, ring[2]!);
  return tris;
};

/** Converts one lattice vertex inside `piece` into world `(x, z)` metres. */
export const pieceWorldPoint = (
  piece: StreetSectionPiece,
  vertexIndex: number,
  cellOriginX: number,
  cellOriginZ: number,
): Point2d => [
  cellOriginX + piece.pts[2 * vertexIndex]! / STREET_SUB,
  cellOriginZ + piece.pts[2 * vertexIndex + 1]! / STREET_SUB,
];

const createEmptyBounds2d = (): MutableBounds2d => [Infinity, -Infinity, Infinity, -Infinity];

const expandBounds2d = (bounds: MutableBounds2d, x: number, z: number): void => {
  if (x < bounds[0]) bounds[0] = x;
  if (x > bounds[1]) bounds[1] = x;
  if (z < bounds[2]) bounds[2] = z;
  if (z > bounds[3]) bounds[3] = z;
};

const overlapsBounds = (a: Bounds2d, b: Bounds2d, pad = 0): boolean =>
  a[1] + pad >= b[0] && a[0] - pad <= b[1] && a[3] + pad >= b[2] && a[2] - pad <= b[3];

const padBounds = (b: Bounds2d, pad: number, limit: Bounds2d): Bounds2d => [
  Math.max(limit[0], b[0] - pad),
  Math.min(limit[1], b[1] + pad),
  Math.max(limit[2], b[2] - pad),
  Math.min(limit[3], b[3] + pad),
];

const wrapAngle = (from: number, to: number): number => {
  let d = to - from;
  while (d > Math.PI) d -= Math.PI * 2;
  while (d < -Math.PI) d += Math.PI * 2;
  return d;
};

const forEachCellInBox = (
  x0: number,
  x1: number,
  z0: number,
  z1: number,
  clamp: Bounds2d,
  visit: (cx: number, cz: number) => void,
): void => {
  const czEnd = clampCell(z1, clamp[2], clamp[3]);
  const cxStart = clampCell(x0, clamp[0], clamp[1]);
  const cxEnd = clampCell(x1, clamp[0], clamp[1]);
  for (let cz = clampCell(z0, clamp[2], clamp[3]); cz <= czEnd; cz += 1) {
    for (let cx = cxStart; cx <= cxEnd; cx += 1) visit(cx, cz);
  }
};

const boundTile = (bindings: RoadBindings | undefined, role: string): string =>
  bindings && role in bindings ? bindings[role as keyof RoadBindings] : role;

// --- Stage: Hydraulic low-point drains & edge sampling ---

/** Finds hydraulic low-point drainage stations along a graded polyline. */
export const resolveDrainStationsFromPoints = (
  points: readonly (readonly [number, number, number])[],
  endMargin = STREET_SECTION_METRICS.drainEndMarginM,
): readonly number[] => {
  if (points.length < 3) return [];
  const arc = [0];
  for (let i = 1; i < points.length; i += 1) {
    const a = points[i - 1]!;
    const b = points[i]!;
    arc.push(arc[i - 1]! + Math.hypot(b[0] - a[0], b[2] - a[2]));
  }
  const total = arc.at(-1)!;
  if (total <= endMargin * 2) return [];
  const out: number[] = [];
  const eps = STREET_SECTION_METRICS.drainSlopeEps;
  for (let i = 1; i < points.length - 1; i += 1) {
    const s = arc[i]!;
    if (s < endMargin || s > total - endMargin) continue;
    const [pY, cY, nY] = [points[i - 1]![1], points[i]![1], points[i + 1]![1]];
    const isMin = (cY < pY - eps && cY <= nY) || (cY <= pY && cY < nY - eps);
    if (isMin && (!out.length || s - out.at(-1)! > STREET_SECTION_METRICS.drainInletHalfLenM * 2)) {
      out.push(s);
    }
  }
  return out;
};

/** Evaluates curb, storm-drain grate, or shoulder properties at a longitudinal station. */
export const sampleStreetEdge = (
  edge: EdgeSpec | undefined,
  station: number,
  totalLength: number,
  options?: StreetDrainOptions,
) => {
  const kind = edge?.kind ?? 'curb';
  if (kind === 'none') return null;
  const drainageDirection: DrainDirection = options?.drainageDirection ?? 0;
  if (kind === 'shoulder') {
    return {
      code: ROAD_MARKINGS.sidewalkPaver.id,
      verge: 'none' as const,
      tile: edge?.surface ?? ROAD_MARKINGS.sidewalkPaver.coreTile,
      curbRevealM: 0,
      drainageDirection,
    };
  }
  let drainWeight = kind === 'gutter' ? 1 : 0;
  const endMargin = STREET_SECTION_METRICS.drainEndMarginM;
  const inMargins =
    totalLength <= endMargin * 2 || (station >= endMargin && station <= totalLength - endMargin);
  if (kind === 'curb' && inMargins && options?.drainStations?.length) {
    const half = STREET_SECTION_METRICS.drainInletHalfLenM;
    for (const d of options.drainStations) {
      const dist = Math.abs(station - d);
      if (dist <= half)
        drainWeight = Math.max(drainWeight, blendCurveWeight(dist / half, 'quintic'));
    }
  }
  const isDrain = kind === 'gutter' || drainWeight >= 0.5;
  const core = isDrain ? ROAD_MARKINGS.stormDrainGrate.coreTile : ROAD_MARKINGS.curbStone.coreTile;
  return {
    code: isDrain ? ROAD_MARKINGS.stormDrainGrate.id : ROAD_MARKINGS.curbStone.id,
    verge: isDrain ? ('drain' as const) : ('curb' as const),
    tile: isDrain && kind === 'curb' ? core : (edge?.surface ?? core),
    curbRevealM: isDrain
      ? 0
      : Math.max(0, edge?.height ?? STREET_SECTION_METRICS.defaultCurbHeightM),
    drainageDirection,
  };
};

// --- Stage: 2D convex half-plane partition (preserves exact cell cut topology) ---

const signedArea2 = (poly: readonly Point2d[]): number => {
  let area = 0;
  for (let i = 0; i < poly.length; i += 1) {
    const a = poly[i]!;
    const b = poly[(i + 1) % poly.length]!;
    area += a[0] * b[1] - b[0] * a[1];
  }
  return area;
};

const orientUp = (poly: readonly Point2d[]): Point2d[] =>
  signedArea2(poly) > 0 ? [...poly].reverse() : [...poly];

const validPoly = (ring: Point2d[]): Point2d[] =>
  ring.length >= 3 && Math.abs(signedArea2(ring)) > MIN_PARTITION_AREA2 ? ring : [];

const pushPt = (ring: Point2d[], pt: Point2d): void => {
  const prev = ring.at(-1);
  if (!prev || Math.abs(prev[0] - pt[0]) > 1e-10 || Math.abs(prev[1] - pt[1]) > 1e-10)
    ring.push(pt);
};

const finishRing = (ring: Point2d[]): Point2d[] => {
  const last = ring.at(-1);
  if (
    ring.length > 1 &&
    last &&
    Math.abs(ring[0]![0] - last[0]) <= 1e-10 &&
    Math.abs(ring[0]![1] - last[1]) <= 1e-10
  ) {
    ring.pop();
  }
  return validPoly(ring);
};

const splitByDists = (
  poly: readonly Point2d[],
  dists: readonly number[],
  eps: number,
): [Point2d[], Point2d[]] => {
  if (poly.length < 3) return [[], []];
  const [inside, outside]: [Point2d[], Point2d[]] = [[], []];
  const add = eps > 0 ? pushPt : (r: Point2d[], p: Point2d) => r.push(p);
  for (let i = 0; i < poly.length; i += 1) {
    const next = (i + 1) % poly.length;
    const [a, b, dA, dB] = [poly[i]!, poly[next]!, dists[i]!, dists[next]!];
    if (dA <= eps) add(inside, a);
    if (dA >= -eps && (eps > 0 || dA > 0)) add(outside, a);
    const crosses =
      eps > 0 ? (dA < -eps && dB > eps) || (dA > eps && dB < -eps) : dA <= 0 !== dB <= 0;
    if (crosses) {
      const t = dA / (dA - dB);
      const cut: Point2d = [a[0] + (b[0] - a[0]) * t, a[1] + (b[1] - a[1]) * t];
      add(inside, cut);
      add(outside, cut);
    }
  }
  return eps > 0
    ? [finishRing(inside), finishRing(outside)]
    : [validPoly(inside), validPoly(outside)];
};

const splitHalfPlane = (
  poly: readonly Point2d[],
  nx: number,
  nz: number,
  lim: number,
): [Point2d[], Point2d[]] =>
  splitByDists(
    poly,
    poly.map((p) => p[0] * nx + p[1] * nz - lim),
    CLIP_EPS,
  );

const clipHalfPlane = (poly: readonly Point2d[], nx: number, nz: number, lim: number): Point2d[] =>
  splitHalfPlane(poly, nx, nz, lim)[0];

const subtractConvex = (subject: readonly Point2d[], cutter: readonly Point2d[]) => {
  let current = [...subject];
  const remainder: Point2d[][] = [];
  const ring = orientUp(cutter);
  for (let i = 0; i < ring.length; i += 1) {
    const a = ring[i]!;
    const b = ring[(i + 1) % ring.length]!;
    const len = Math.hypot(b[0] - a[0], b[1] - a[1]);
    if (len < 1e-6) continue;
    const [nx, nz] = [-(b[1] - a[1]) / len, (b[0] - a[0]) / len];
    const [inPart, outPart] = splitHalfPlane(current, nx, nz, a[0] * nx + a[1] * nz);
    if (outPart.length) remainder.push(outPart);
    if (!inPart.length) return { inside: [] as Point2d[], remainder: [[...subject]] };
    current = inPart;
  }
  return { inside: current, remainder };
};

// --- Stage: Exact snap-rounded planar arrangement ---

const segmentCrossLocal = (a: Point2d, b: Point2d, c: Point2d, d: Point2d): Point2d | null => {
  const [dx1, dz1, dx2, dz2] = [b[0] - a[0], b[1] - a[1], d[0] - c[0], d[1] - c[1]];
  const denom = dx1 * dz2 - dz1 * dx2;
  if (Math.abs(denom) < 1e-10) return null;
  const [rx, rz] = [c[0] - a[0], c[1] - a[1]];
  const t = (rx * dz2 - rz * dx2) / denom;
  const u = (rx * dz1 - rz * dx1) / denom;
  return t > 1e-9 && t < 1 - 1e-9 && u > 1e-9 && u < 1 - 1e-9
    ? [a[0] + dx1 * t, a[1] + dz1 * t]
    : null;
};

const hitHotPixelT = (
  ax: number,
  az: number,
  dx: number,
  dz: number,
  hx: number,
  hz: number,
): number | null => {
  let [t0, t1] = [0, 1];
  const clip = (p: number, q: number): boolean => {
    if (Math.abs(p) < 1e-12) return q >= -1e-9;
    const r = q / p;
    if (p < 0) {
      if (r > t1 + 1e-9) return false;
      t0 = Math.max(t0, r);
    } else {
      if (r < t0 - 1e-9) return false;
      t1 = Math.min(t1, r);
    }
    return true;
  };
  return clip(-dx, ax - hx + 0.5) &&
    clip(dx, hx + 0.5 - ax) &&
    clip(-dz, az - hz + 0.5) &&
    clip(dz, hz + 0.5 - az)
    ? ((hx - ax) * dx + (hz - az) * dz) / (dx * dx + dz * dz)
    : null;
};

const splitLatticeEdge = (a: number, b: number, verts: ReadonlySet<number>): number[] => {
  const [[ax, az], [bx, bz]] = [fromIntKey(a), fromIntKey(b)];
  const [dx, dz] = [bx - ax, bz - az];
  const len2 = dx * dx + dz * dz;
  const mids: { k: number; t: number }[] = [];
  for (const v of verts) {
    if (v === a || v === b) continue;
    const [vx, vz] = fromIntKey(v);
    if (intCross(ax, az, bx, bz, vx, vz) !== 0) continue;
    const dot = (vx - ax) * dx + (vz - az) * dz;
    if (dot > 0 && dot < len2) mids.push({ k: v, t: dot });
  }
  return [a, ...mids.sort((m0, m1) => m0.t - m1.t).map((m) => m.k), b];
};

const properIntCross = (a: number, b: number, c: number, d: number): number | null => {
  if (a === c || a === d || b === c || b === d) return null;
  const [[ax, az], [bx, bz], [cx, cz], [dx, dz]] = [a, b, c, d].map(fromIntKey);
  const [o1, o2] = [intCross(ax, az, bx, bz, cx, cz), intCross(ax, az, bx, bz, dx, dz)];
  const [o3, o4] = [intCross(cx, cz, dx, dz, ax, az), intCross(cx, cz, dx, dz, bx, bz)];
  if (!(((o1 > 0 && o2 < 0) || (o1 < 0 && o2 > 0)) && ((o3 > 0 && o4 < 0) || (o3 < 0 && o4 > 0)))) {
    return null;
  }
  const t =
    ((cx - ax) * (dz - cz) - (cz - az) * (dx - cx)) /
    ((bx - ax) * (dz - cz) - (bz - az) * (dx - cx));
  return intKey(clampSub(ax + (bx - ax) * t), clampSub(az + (bz - az) * t));
};

const splitCrossedEdges = (verts: Set<number>, edges: Set<number>): boolean => {
  const list = [...edges].sort((a, b) => a - b);
  for (let i = 0; i < list.length; i += 1) {
    const [a, b] = [edgeA(list[i]!), edgeB(list[i]!)];
    for (let j = i + 1; j < list.length; j += 1) {
      const [c, d] = [edgeA(list[j]!), edgeB(list[j]!)];
      const hit = properIntCross(a, b, c, d);
      if (hit === null) continue;
      verts.add(hit);
      edges.delete(list[i]!);
      edges.delete(list[j]!);
      for (const [u, v] of [
        [a, hit],
        [hit, b],
        [c, hit],
        [hit, d],
      ] as const) {
        if (u !== v) edges.add(edgeKey(u, v));
      }
      return true;
    }
  }
  return false;
};

const normalizePlanarEdges = (verts: Set<number>, rawEdges: Set<number>): Set<number> => {
  let edges = rawEdges;
  for (let pass = 0; pass < 16; pass += 1) {
    const split = new Set<number>();
    for (const ek of edges) {
      const chain = splitLatticeEdge(edgeA(ek), edgeB(ek), verts);
      for (let i = 0; i < chain.length - 1; i += 1) split.add(edgeKey(chain[i]!, chain[i + 1]!));
    }
    edges = split;
    if (!splitCrossedEdges(verts, edges)) break;
  }
  for (let pruned = true; pruned;) {
    pruned = false;
    const deg = new Map<number, number>();
    for (const ek of edges) {
      deg.set(edgeA(ek), (deg.get(edgeA(ek)) ?? 0) + 1);
      deg.set(edgeB(ek), (deg.get(edgeB(ek)) ?? 0) + 1);
    }
    for (const ek of [...edges]) {
      if ((deg.get(edgeA(ek)) ?? 0) <= 1 || (deg.get(edgeB(ek)) ?? 0) <= 1) {
        edges.delete(ek);
        pruned = true;
      }
    }
  }
  return edges;
};

const splitPinchedCycle = (loop: readonly number[]): number[][] => {
  const out: number[][] = [];
  const stack: number[] = [];
  const pos = new Map<number, number>();
  for (const v of loop) {
    const prev = pos.get(v);
    if (prev !== undefined) {
      const sub = stack.splice(prev + 1);
      for (const s of sub) pos.delete(s);
      out.push([v, ...sub]);
    } else {
      pos.set(v, stack.length);
      stack.push(v);
    }
  }
  if (stack.length >= 3) out.push(stack);
  return out;
};

const rotateToMinKey = (cycle: readonly number[]): number[] => {
  let minIdx = 0;
  for (let i = 1; i < cycle.length; i += 1) {
    if (cycle[i]! < cycle[minIdx]!) minIdx = i;
  }
  return minIdx === 0 ? [...cycle] : [...cycle.slice(minIdx), ...cycle.slice(0, minIdx)];
};

const extractArrangementFaces = (edges: ReadonlySet<number>): number[][] => {
  const adj = new Map<number, number[]>();
  const addAdj = (u: number, v: number) => adj.get(u)?.push(v) ?? adj.set(u, [v]);
  const halfEdges: number[] = [];
  for (const ek of edges) {
    const [a, b] = [edgeA(ek), edgeB(ek)];
    addAdj(a, b);
    addAdj(b, a);
    halfEdges.push(dirKey(a, b), dirKey(b, a));
  }
  for (const [v, list] of adj) {
    const [vx, vz] = fromIntKey(v);
    list.sort((a, b) => {
      const [[ax, az], [bx, bz]] = [fromIntKey(a), fromIntKey(b)];
      return Math.atan2(az - vz, ax - vx) - Math.atan2(bz - vz, bx - vx);
    });
  }
  const visited = new Set<number>();
  const faces: number[][] = [];
  for (const start of halfEdges.sort((a, b) => a - b)) {
    if (visited.has(start)) continue;
    const loop: number[] = [];
    let [curr, next] = [edgeA(start), edgeB(start)];
    for (let steps = 0; steps < 512 && !visited.has(dirKey(curr, next)); steps += 1) {
      visited.add(dirKey(curr, next));
      loop.push(curr);
      const list = adj.get(next);
      const back = list ? list.indexOf(curr) : -1;
      if (!list || back < 0) break;
      [curr, next] = [next, list[(back + 1) % list.length]!];
    }
    for (const sub of splitPinchedCycle(loop)) {
      const pts = sub.map(fromIntKey);
      if (sub.length >= 3 && signedArea2(pts) < 0) faces.push(rotateToMinKey(sub));
    }
  }
  return faces.sort((a, b) => a[0]! - b[0]! || a[1]! - b[1]! || a.length - b.length);
};

const pointInRingMargin = (px: number, pz: number, ring: readonly Point2d[]): number => {
  let inside = false;
  let minD2 = Infinity;
  for (let i = 0, j = ring.length - 1; i < ring.length; j = i, i += 1) {
    const [a, b] = [ring[i]!, ring[j]!];
    const [dx, dz] = [b[0] - a[0], b[1] - a[1]];
    const len2 = dx * dx + dz * dz;
    const t =
      len2 > 1e-12 ? Math.max(0, Math.min(1, ((px - a[0]) * dx + (pz - a[1]) * dz) / len2)) : 0;
    const d2 = (px - a[0] - dx * t) ** 2 + (pz - a[1] - dz * t) ** 2;
    if (d2 < minD2) minD2 = d2;
    if (a[1] > pz !== b[1] > pz && px < ((b[0] - a[0]) * (pz - a[1])) / (b[1] - a[1]) + a[0]) {
      inside = !inside;
    }
  }
  return inside ? Math.sqrt(minD2) : -Math.sqrt(minD2);
};

const faceInteriorPoint = (pts: readonly number[]): Point2d => {
  const tris = triangulateLatticePts(pts);
  let bestArea = -1;
  let best: Point2d = [pts[0]!, pts[1]!];
  for (let i = 0; i < tris.length; i += 3) {
    const [ia, ib, ic] = [tris[i]! * 2, tris[i + 1]! * 2, tris[i + 2]! * 2];
    const area = -intCross(pts[ia]!, pts[ia + 1]!, pts[ib]!, pts[ib + 1]!, pts[ic]!, pts[ic + 1]!);
    if (area > bestArea) {
      bestArea = area;
      best = [
        (pts[ia]! + pts[ib]! + pts[ic]!) / 3,
        (pts[ia + 1]! + pts[ib + 1]! + pts[ic + 1]!) / 3,
      ];
    }
  }
  return best;
};

const routeHotEdges = (segs: readonly { a: Point2d; b: Point2d }[], verts: ReadonlySet<number>) => {
  const S = STREET_SUB;
  const hotList = [...verts].map((k) => ({ key: k, pt: fromIntKey(k) }));
  const rawEdges = new Set<number>([
    edgeKey(intKey(0, 0), intKey(S, 0)),
    edgeKey(intKey(S, 0), intKey(S, S)),
    edgeKey(intKey(S, S), intKey(0, S)),
    edgeKey(intKey(0, S), intKey(0, 0)),
  ]);
  for (const seg of segs) {
    const [dx, dz] = [seg.b[0] - seg.a[0], seg.b[1] - seg.a[1]];
    if (dx * dx + dz * dz < 1e-12) continue;
    const hits: { key: number; t: number }[] = [];
    for (const hot of hotList) {
      const t = hitHotPixelT(seg.a[0], seg.a[1], dx, dz, hot.pt[0], hot.pt[1]);
      if (t !== null) hits.push({ key: hot.key, t });
    }
    hits.sort((a, b) => a.t - b.t || a.key - b.key);
    for (let i = 0; i < hits.length - 1; i += 1) {
      if (hits[i]!.key !== hits[i + 1]!.key) rawEdges.add(edgeKey(hits[i]!.key, hits[i + 1]!.key));
    }
  }
  return rawEdges;
};

const snapRoundCell = (painted: readonly Painted[], cellX: number, cellZ: number) => {
  const local = painted.map((entry) => {
    const oriented = orientUp(entry.poly);
    return {
      entry,
      ring: oriented.map(([wx, wz]): Point2d => [
        (wx - cellX) * STREET_SUB,
        (wz - cellZ) * STREET_SUB,
      ]),
      snapped: oriented.map(([wx, wz]) => snapLocal(wx, wz, cellX, cellZ)),
    };
  });
  const S = STREET_SUB;
  const verts = new Set<number>([intKey(0, 0), intKey(S, 0), intKey(S, S), intKey(0, S)]);
  const segs: { a: Point2d; b: Point2d }[] = [];
  for (const item of local) {
    for (const sk of item.snapped) verts.add(sk);
    for (let i = 0; i < item.ring.length; i += 1) {
      segs.push({ a: item.ring[i]!, b: item.ring[(i + 1) % item.ring.length]! });
    }
  }
  for (let i = 0; i < segs.length; i += 1) {
    for (let j = i + 1; j < segs.length; j += 1) {
      const hit = segmentCrossLocal(segs[i]!.a, segs[i]!.b, segs[j]!.a, segs[j]!.b);
      if (hit) verts.add(intKey(clampSub(hit[0]), clampSub(hit[1])));
    }
  }
  const pieces: StreetSectionPiece[] = [];
  const owners: string[] = [];
  for (const face of extractArrangementFaces(
    normalizePlanarEdges(verts, routeHotEdges(segs, verts)),
  )) {
    const pts = face.flatMap(fromIntKey);
    const [ix, iz] = faceInteriorPoint(pts);
    let bestMargin = -Infinity;
    let best = local[0]!.entry;
    for (const item of local) {
      const margin = pointInRingMargin(ix, iz, item.ring);
      if (margin > bestMargin) [bestMargin, best] = [margin, item.entry];
    }
    pieces.push({ pts, tile: best.tile, curbH: best.curbH, edge: best.edge });
    owners.push(best.owner);
  }
  return { pieces, owners };
};

// --- Stage: Obstacles, cell info, corridors & lane bands ---

const collectObstacles = (
  settlements: readonly WorldCompiledSettlement[],
  halo: Bounds2d,
): Obstacle[] => {
  const out: Obstacle[] = [];
  for (const s of settlements) {
    for (const p of s.placements) {
      const [hw, hd] = [p.footprint[0] * 0.5, p.footprint[1] * 0.5];
      const rad = Math.hypot(hw, hd) + 0.5;
      const [cx, cz] = [p.position[0], p.position[2]];
      if (!overlapsBounds([cx - rad, cx + rad, cz - rad, cz + rad], halo)) continue;
      const a = (p.facingDeg * Math.PI) / 180;
      out.push({ cx, cz, fx: Math.sin(a), fz: Math.cos(a), hw, hd, rad });
    }
  }
  return out;
};

const minObstacleClearance = (obstacles: readonly Obstacle[], wx: number, wz: number): number => {
  let best = Infinity;
  for (const o of obstacles) {
    const [dx, dz] = [wx - o.cx, wz - o.cz];
    const lx = Math.abs(dx * o.fz - dz * o.fx) - o.hw;
    const lz = Math.abs(dx * o.fx + dz * o.fz) - o.hd;
    best = Math.min(best, lx <= 0 && lz <= 0 ? 0 : Math.hypot(Math.max(0, lx), Math.max(0, lz)));
  }
  return best;
};

const buildBlockedCells = (obstacles: readonly Obstacle[], haloB: Bounds2d): Set<number> => {
  const blocked = new Set<number>();
  for (const o of obstacles) {
    forEachCellInBox(o.cx - o.rad, o.cx + o.rad, o.cz - o.rad, o.cz + o.rad, haloB, (cx, cz) => {
      const [dx, dz] = [cx + 0.5 - o.cx, cz + 0.5 - o.cz];
      if (
        Math.abs(dx * o.fx + dz * o.fz) <= o.hd + 0.05 &&
        Math.abs(dx * o.fz - dz * o.fx) <= o.hw + 0.05
      ) {
        blocked.add(cellKey(cx, cz));
      }
    });
  }
  return blocked;
};

const readCellInfo = (
  surface: StreetBorderSurface,
  bindings: RoadBindings | undefined,
  blockedCells: ReadonlySet<number>,
  cellX: number,
  cellZ: number,
): CellInfo => {
  const [wx, wz] = [cellX + 0.5, cellZ + 0.5];
  const idx = columnGridIndex(surface, wx, wz);
  const topY = columnTopHeight(surface, idx, wx, wz);
  const wet =
    waterSurface(surface.waterLevel[idx]!, topY, null) >= topY + WATER_FLUSH_OFFSET - 1e-4;
  const blocked =
    wet || blockedCells.has(cellKey(cellX, cellZ)) || (surface.cavePortalMask[idx]! & 3) !== 0;
  const mask = effectiveRoadMask(surface.roadMask, idx, ROAD_MIN_MASK);
  if (mask < ROAD_MIN_MASK) return { topY, blocked, paved: false, tile: '' };
  const code = surface.roadSurface[idx]!;
  const ov = surface.roadTiles?.[idx];
  if (ov?.code === code) return { topY, blocked, paved: true, tile: ov.tile };
  const sec = roadSurfaceAt(code).section;
  const role = mask >= sec.coreMin ? sec.coreTile : sec.edgeTile;
  return { topY, blocked, paved: true, tile: 'base' in sec ? role : boundTile(bindings, role) };
};

const buildCorridorSegments = (points: readonly (readonly [number, number, number])[]): Seg2[] => {
  const segs: {
    ax: number;
    az: number;
    bx: number;
    bz: number;
    tx: number;
    tz: number;
    len: number;
    along0: number;
  }[] = [];
  let along = 0;
  for (let i = 1; i < points.length; i += 1) {
    const [a, b] = [points[i - 1]!, points[i]!];
    const len = Math.hypot(b[0] - a[0], b[2] - a[2]);
    if (len < 1e-4) continue;
    segs.push({
      ax: a[0],
      az: a[2],
      bx: b[0],
      bz: b[2],
      tx: (b[0] - a[0]) / len,
      tz: (b[2] - a[2]) / len,
      len,
      along0: along,
    });
    along += len;
  }
  const miter = (
    a: { tx: number; tz: number },
    b: { tx: number; tz: number },
    sign: number,
  ): Point2d => {
    const len = Math.hypot(a.tx + b.tx, a.tz + b.tz);
    return len > 1e-4
      ? [((a.tx + b.tx) / len) * sign, ((a.tz + b.tz) / len) * sign]
      : [b.tx * sign, b.tz * sign];
  };
  return segs.map((s, i) => ({
    ...s,
    nx: -s.tz,
    nz: s.tx,
    miterStart: segs[i - 1] ? miter(segs[i - 1]!, s, 1) : [s.tx, s.tz],
    miterEnd: segs[i + 1] ? miter(s, segs[i + 1]!, -1) : [-s.tx, -s.tz],
  }));
};

const buildLaneBands = (
  hw: number,
  width: number,
  lanes: readonly LaneInput[],
  fallbackTile: string,
): Band[] => {
  if (!lanes.length) {
    return [{ lo: -hw, hi: hw, tile: fallbackTile, curbH: 0, edge: 'none', outer: false }];
  }
  let [minE, maxE] = [Infinity, -Infinity];
  for (const l of lanes) {
    minE = Math.min(minE, l.offset - l.width * 0.5);
    maxE = Math.max(maxE, l.offset + l.width * 0.5);
  }
  const mid = (minE + maxE) * 0.5;
  const scale = maxE - minE > 1e-6 && width > 0 ? width / (maxE - minE) : 1;
  const bands: Band[] = [];
  for (const l of lanes) {
    const [lo, hi] = [
      (l.offset - mid - l.width * 0.5) * scale,
      (l.offset - mid + l.width * 0.5) * scale,
    ];
    const tile = l.surface || fallbackTile;
    const prev = bands.at(-1);
    if (prev && prev.tile === tile && Math.abs(prev.hi - lo) < 1e-4) prev.hi = hi;
    else bands.push({ lo, hi, tile, curbH: 0, edge: 'none', outer: false });
  }
  return bands;
};

const buildCorridorBands = (
  hw: number,
  width: number,
  lanes: readonly LaneInput[],
  edge: EdgeSpec,
  fallbackTile: string,
): { bands: Band[]; outerBand: Band | null; edgeTile: string } => {
  const bands = buildLaneBands(hw, width, lanes, fallbackTile);
  const edgeTile = bands.at(-1)?.tile ?? fallbackTile;
  let outerBand: Band | null = null;
  if (edge.kind === 'shoulder') {
    outerBand = {
      lo: hw,
      hi: hw + STREET_SECTION_METRICS.shoulderDefaultM,
      tile: edge.surface ?? ROAD_MARKINGS.sidewalkPaver.coreTile,
      curbH: 0,
      edge: 'worn',
      outer: true,
    };
  } else if (edge.kind === 'curb' || edge.kind === 'gutter') {
    const gutter = edge.kind === 'gutter';
    outerBand = {
      lo: hw,
      hi: hw + CURB_WIDTH_M,
      tile: gutter
        ? ROAD_MARKINGS.stormDrainGrate.coreTile
        : (edge.surface ?? ROAD_MARKINGS.curbStone.coreTile),
      curbH: gutter ? 0 : Math.max(0, edge.height || STREET_SECTION_METRICS.defaultCurbHeightM),
      edge: gutter ? 'none' : 'curb',
      outer: true,
    };
  }
  if (outerBand) {
    bands.unshift({ ...outerBand, lo: -outerBand.hi, hi: -hw });
    bands.push(outerBand);
  }
  return { bands, outerBand, edgeTile };
};

const pushCorridor = (
  out: Corridor[],
  bindings: RoadBindings | undefined,
  halo: Bounds2d,
  id: string,
  priority: number,
  returnRadius: number,
  points: readonly (readonly [number, number, number])[],
  width: number,
  lanes: readonly LaneInput[],
  edge: EdgeSpec,
  code: number,
): void => {
  const segments = buildCorridorSegments(points);
  if (!segments.length) return;
  const hw = Math.max(0, width * 0.5);
  const fallback = boundTile(bindings, roadSurfaceAt(code).slope.coreTile);
  const { bands, outerBand, edgeTile } = buildCorridorBands(hw, width, lanes, edge, fallback);
  const outerWidth = outerBand ? outerBand.hi : hw;
  const bounds = createEmptyBounds2d();
  for (const s of segments) {
    expandBounds2d(bounds, s.ax, s.az);
    expandBounds2d(bounds, s.bx, s.bz);
  }
  if (!overlapsBounds(bounds, halo, outerWidth + 1.5)) return;
  const drainStations =
    edge.kind === 'curb' || edge.kind === 'gutter' ? resolveDrainStationsFromPoints(points) : [];
  out.push({
    id,
    priority,
    halfWidth: hw,
    outerWidth,
    returnRadius,
    edgeTile,
    outerBand,
    bands,
    tiles: new Set(bands.map((b) => b.tile)),
    drainStations,
    segments,
    bounds,
    endCaps: [[], []],
  });
};

const addLaneCorridors = (
  s: WorldCompiledSettlement,
  bindings: RoadBindings | undefined,
  halo: Bounds2d,
  out: Corridor[],
): void => {
  const v = s.village;
  if (!v?.theme) return;
  const M = STREET_SECTION_METRICS;
  for (const l of v.lanes) {
    if (l.points.length < 2 || l.isStepped) continue;
    const sec = streetSection(v.theme, l);
    const edge: EdgeSpec = l.targetAlias
      ? { kind: v.theme.features.sidewalks ? 'shoulder' : 'none', height: 0 }
      : sec.edge;
    const prio = l.targetAlias ? 120 : l.rank === 'avenue' ? 200 : 150;
    const rad = l.targetAlias
      ? M.cornerReturnAlleyM
      : l.rank === 'avenue'
        ? M.cornerReturnAvenueM
        : M.cornerReturnLaneM;
    pushCorridor(
      out,
      bindings,
      halo,
      `lane:${s.name}:${l.id}`,
      prio,
      rad,
      l.points,
      l.width,
      sec.lanes,
      edge,
      sec.code,
    );
  }
};

const collectCorridors = (
  roads: readonly WorldCompiledRoad[],
  settlements: readonly WorldCompiledSettlement[],
  bindings: RoadBindings | undefined,
  halo: Bounds2d,
): Corridor[] => {
  const out: Corridor[] = [];
  for (const r of roads) {
    if (r.routeKind === 'ferry' || r.points.length < 2) continue;
    const pe = r.profile?.edge;
    const edge: EdgeSpec = pe
      ? { kind: pe.kind, height: pe.height, ...(pe.surface ? { surface: pe.surface } : {}) }
      : { kind: 'none', height: 0 };
    pushCorridor(
      out,
      bindings,
      halo,
      `road:${r.name}`,
      300,
      STREET_SECTION_METRICS.cornerReturnRoadM,
      r.points,
      r.width,
      r.profile?.lanes ?? [],
      edge,
      r.profile ? r.profile.code : surfaceIndexOf(r.surface),
    );
  }
  for (const s of settlements) addLaneCorridors(s, bindings, halo, out);
  return out.sort((a, b) => b.priority - a.priority || compareText(a.id, b.id));
};

// --- Stage: Metric corner returns & rounded dead-end caps ---

const straightRunLen = (segs: readonly Seg2[], start: number, dir: 1 | -1): number => {
  const base = segs[start]!;
  let total = 0;
  for (let i = start; i >= 0 && i < segs.length; i += dir) {
    if (i !== start && segs[i]!.tx * base.tx + segs[i]!.tz * base.tz < 0.96) break;
    total += segs[i]!.len;
  }
  return total;
};

const distToCorridor = (c: Corridor, wx: number, wz: number): number => {
  let best = Infinity;
  for (const s of c.segments) {
    const t = Math.max(0, Math.min(1, ((wx - s.ax) * s.tx + (wz - s.az) * s.tz) / s.len));
    best = Math.min(
      best,
      Math.hypot(wx - s.ax - s.tx * t * s.len, wz - s.az - s.tz * t * s.len) - c.halfWidth,
    );
  }
  return best;
};

const buildArcChords = (
  cx: number,
  cz: number,
  r: number,
  aStart: number,
  sweep: number,
): Chord[] => {
  const chords: Chord[] = [];
  for (let i = 0; i < ARC_SEGMENTS; i += 1) {
    const [a0, a1] = [
      aStart + (sweep * i) / ARC_SEGMENTS,
      aStart + (sweep * (i + 1)) / ARC_SEGMENTS,
    ];
    const [x0, z0, x1, z1] = [
      cx + Math.cos(a0) * r,
      cz + Math.sin(a0) * r,
      cx + Math.cos(a1) * r,
      cz + Math.sin(a1) * r,
    ];
    const len = Math.hypot(x1 - x0, z1 - z0);
    if (len < 1e-6) continue;
    let [nx, nz] = [-(z1 - z0) / len, (x1 - x0) / len];
    if (nx * (x0 - cx) + nz * (z0 - cz) < 0) [nx, nz] = [-nx, -nz];
    chords.push({ nx, nz, lim: x0 * nx + z0 * nz });
  }
  return chords;
};

const buildDeadEndCap = (
  c: Corridor,
  atStart: boolean,
  others: readonly Corridor[],
  obs: readonly Obstacle[],
): Chord[][] => {
  const seg = atStart ? c.segments[0]! : c.segments.at(-1)!;
  const [ex, ez] = atStart ? [seg.ax, seg.az] : [seg.bx, seg.bz];
  if (others.some((o) => distToCorridor(o, ex, ez) <= 0.15)) return [];
  const [fx, fz] = atStart ? [-seg.tx, -seg.tz] : [seg.tx, seg.tz];
  const run = straightRunLen(c.segments, atStart ? 0 : c.segments.length - 1, atStart ? 1 : -1);
  const r = Math.min(
    c.returnRadius,
    c.halfWidth,
    run,
    Math.max(0, minObstacleClearance(obs, ex, ez) - 0.1),
  );
  if (r < STREET_SECTION_METRICS.cornerReturnMinM) return [];
  const a0 = Math.atan2(fz, fx);
  return ([-1, 1] as const).map((side) =>
    buildArcChords(
      ex - fx * r + seg.nx * side * (c.halfWidth - r),
      ez - fz * r + seg.nz * side * (c.halfWidth - r),
      r,
      a0,
      wrapAngle(a0, Math.atan2(seg.nz * side, seg.nx * side)),
    ),
  );
};

const buildCornerFillet = (
  id: string,
  cA: Corridor,
  cB: Corridor,
  iA: number,
  iB: number,
  mask: number,
  obs: readonly Obstacle[],
): Fillet | null => {
  const [sA, sB] = [cA.segments[iA]!, cB.segments[iB]!];
  const [dA, dB] = [mask & 4 ? 1 : -1, mask & 8 ? 1 : -1] as const;
  const [uAx, uAz, uBx, uBz] = [sA.tx * dA, sA.tz * dA, sB.tx * dB, sB.tz * dB];
  const [nAx, nAz] = [sA.nx * (mask & 1 ? 1 : -1), sA.nz * (mask & 1 ? 1 : -1)];
  const [nBx, nBz] = [sB.nx * (mask & 2 ? 1 : -1), sB.nz * (mask & 2 ? 1 : -1)];
  const det = uAx * uBz - uAz * uBx;
  if (uAx * nBx + uAz * nBz <= 0.1 || uBx * nAx + uBz * nAz <= 0.1 || Math.abs(det) < 0.15)
    return null;
  const [pAx, pAz] = [sA.ax + nAx * cA.halfWidth, sA.az + nAz * cA.halfWidth];
  const [pBx, pBz] = [sB.ax + nBx * cB.halfWidth, sB.az + nBz * cB.halfWidth];
  const t = ((pBx - pAx) * uBz - (pBz - pAz) * uBx) / det;
  const [kx, kz] = [pAx + t * uAx, pAz + t * uAz];
  const avail = (s: Seg2, i: number, ux: number, uz: number, d: 1 | -1) =>
    Math.max(0, ((d === 1 ? s.bx : s.ax) - kx) * ux + ((d === 1 ? s.bz : s.az) - kz) * uz) +
    Math.max(0, straightRunLen(i === iA ? cA.segments : cB.segments, i, d) - s.len);
  const halfA = Math.acos(Math.max(-0.99, Math.min(0.99, uAx * uBx + uAz * uBz))) * 0.5;
  const tanH = Math.tan(halfA);
  const maxRun =
    Math.min(
      Math.min(cA.returnRadius, cB.returnRadius) / tanH,
      avail(sA, iA, uAx, uAz, dA),
      avail(sB, iB, uBx, uBz, dB),
    ) * tanH;
  const r = Math.min(maxRun, Math.max(0, minObstacleClearance(obs, kx, kz) - 0.1));
  const bLen = Math.hypot(uAx + uBx, uAz + uBz);
  if (r < STREET_SECTION_METRICS.cornerReturnMinM || bLen < 1e-4) return null;
  const [tLen, cDist] = [r / tanH, r / Math.sin(halfA)];
  const [cx, cz] = [kx + ((uAx + uBx) / bLen) * cDist, kz + ((uAz + uBz) / bLen) * cDist];
  const a0 = Math.atan2(kz + uAz * tLen - cz, kx + uAx * tLen - cx);
  const sweep = wrapAngle(a0, Math.atan2(kz + uBz * tLen - cz, kx + uBx * tLen - cx));
  const outerBand = cA.outerBand ?? cB.outerBand;
  const outerR = outerBand
    ? Math.max(0.05, r - (outerBand.hi - Math.max(cA.halfWidth, cB.halfWidth)))
    : 0;
  const bounds = createEmptyBounds2d();
  const arcPt = (a: number, rad: number): Point2d => {
    const pt: Point2d = [cx + Math.cos(a) * rad, cz + Math.sin(a) * rad];
    expandBounds2d(bounds, pt[0], pt[1]);
    return pt;
  };
  expandBounds2d(bounds, kx, kz);
  const innerPolys: Point2d[][] = [];
  const outerPolys: Point2d[][] = [];
  for (let i = 0; i < ARC_SEGMENTS; i += 1) {
    const [ang0, ang1] = [a0 + (sweep * i) / ARC_SEGMENTS, a0 + (sweep * (i + 1)) / ARC_SEGMENTS];
    const [in0, in1] = [arcPt(ang0, r), arcPt(ang1, r)];
    innerPolys.push([[kx, kz], in0, in1]);
    if (outerR > 0 && outerBand)
      outerPolys.push([in0, arcPt(ang0, outerR), arcPt(ang1, outerR), in1]);
  }
  return {
    id,
    priority: Math.max(cA.priority, cB.priority),
    bounds,
    innerPolys,
    innerTile: cA.priority >= cB.priority ? cA.edgeTile : cB.edgeTile,
    outerPolys,
    outerBand,
  };
};

const addPairFillets = (
  cA: Corridor,
  cB: Corridor,
  obs: readonly Obstacle[],
  halo: Bounds2d,
  out: Fillet[],
): void => {
  if (!overlapsBounds(cA.bounds, cB.bounds, Math.max(cA.outerWidth, cB.outerWidth) + 0.5)) return;
  for (let iA = 0; iA < cA.segments.length; iA += 1) {
    const sA = cA.segments[iA]!;
    for (let iB = 0; iB < cB.segments.length; iB += 1) {
      const sB = cB.segments[iB]!;
      const det = sA.tx * sB.tz - sA.tz * sB.tx;
      if (Math.abs(det) < 0.15) continue;
      const [dx, dz] = [sB.ax - sA.ax, sB.az - sA.az];
      const [pA, pB] = [(dx * sB.tz - dz * sB.tx) / det, (dx * sA.tz - dz * sA.tx) / det];
      if (pA < -0.15 || pA > sA.len + 0.15 || pB < -0.15 || pB > sB.len + 0.15) continue;
      for (let mask = 0; mask < 16; mask += 1) {
        const f = buildCornerFillet(
          `ret:${cA.id}+${cB.id}:${iA}:${iB}:${mask}`,
          cA,
          cB,
          iA,
          iB,
          mask,
          obs,
        );
        if (f && overlapsBounds(f.bounds, halo, 0.5)) out.push(f);
      }
    }
  }
};

const collectCornerFillets = (
  corridors: readonly Corridor[],
  obs: readonly Obstacle[],
  halo: Bounds2d,
): Fillet[] => {
  const fillets: Fillet[] = [];
  for (let i = 0; i < corridors.length; i += 1) {
    for (let j = i + 1; j < corridors.length; j += 1) {
      addPairFillets(corridors[i]!, corridors[j]!, obs, halo, fillets);
    }
  }
  return fillets.sort((a, b) => b.priority - a.priority || compareText(a.id, b.id));
};

// --- Stage: Multi-corridor non-overlapping cell partitioning & plaza clipping ---

const paintPoly = (
  remaining: Point2d[][],
  painted: Painted[],
  poly: readonly Point2d[],
  tile: string,
  curbH: number,
  edge: BorderEdgeClass,
  owner: string,
): Point2d[][] => {
  const next: Point2d[][] = [];
  for (const subject of remaining) {
    const res = subtractConvex(subject, poly);
    if (res.inside.length) painted.push({ poly: res.inside, tile, curbH, edge, owner });
    next.push(...res.remainder);
  }
  return next;
};

const splitBandByDrains = (c: Corridor, seg: Seg2, bandPoly: readonly Point2d[]) => {
  if (!c.drainStations.length) return [{ poly: [...bandPoly], isDrain: false }];
  let [minS, maxS] = [Infinity, -Infinity];
  for (const [x, z] of bandPoly) {
    const st = seg.along0 + (x - seg.ax) * seg.tx + (z - seg.az) * seg.tz;
    if (st < minS) minS = st;
    if (st > maxS) maxS = st;
  }
  const half = STREET_SECTION_METRICS.drainInletHalfLenM;
  const active = c.drainStations.filter((d) => d + half > minS + 1e-4 && d - half < maxS - 1e-4);
  if (!active.length) return [{ poly: [...bandPoly], isDrain: false }];
  const origin = seg.ax * seg.tx + seg.az * seg.tz - seg.along0;
  const parts: { poly: Point2d[]; isDrain: boolean }[] = [];
  let rest: Point2d[][] = [[...bandPoly]];
  for (const d of active) {
    const nextRest: Point2d[][] = [];
    for (const poly of rest) {
      const [afterLow, beforeLow] = splitHalfPlane(poly, -seg.tx, -seg.tz, -(origin + d - half));
      if (beforeLow.length) parts.push({ poly: beforeLow, isDrain: false });
      const [mid, afterHigh] = afterLow.length
        ? splitHalfPlane(afterLow, seg.tx, seg.tz, origin + d + half)
        : [[], []];
      if (mid.length) parts.push({ poly: mid, isDrain: true });
      if (afterHigh.length) nextRest.push(afterHigh);
    }
    rest = nextRest;
  }
  for (const poly of rest) parts.push({ poly, isDrain: false });
  return parts;
};

const paintBand = (
  c: Corridor,
  seg: Seg2,
  clipped: readonly Point2d[],
  b: Band,
  rem: Point2d[][],
  painted: Painted[],
) => {
  const offset = seg.ax * seg.nx + seg.az * seg.nz;
  const bp = clipHalfPlane(
    clipHalfPlane(clipped, -seg.nx, -seg.nz, -(offset + b.lo)),
    seg.nx,
    seg.nz,
    offset + b.hi,
  );
  if (!bp.length) return rem;
  if (b.curbH <= 0) return paintPoly(rem, painted, bp, b.tile, 0, b.edge, c.id);
  let cur = rem;
  for (const part of splitBandByDrains(c, seg, bp)) {
    cur = paintPoly(
      cur,
      painted,
      part.poly,
      part.isDrain ? ROAD_MARKINGS.stormDrainGrate.coreTile : b.tile,
      part.isDrain ? 0 : b.curbH,
      part.isDrain ? 'none' : b.edge,
      c.id,
    );
  }
  return cur;
};

const paintCorridorSegment = (
  cellBox: readonly Point2d[],
  c: Corridor,
  si: number,
  outerPass: boolean,
  remaining: Point2d[][],
  painted: Painted[],
): Point2d[][] => {
  const seg = c.segments[si]!;
  const pad = c.outerWidth + 1.5;
  const [ox, oz] = cellBox[0]!;
  if (ox + 1 < Math.min(seg.ax, seg.bx) - pad || ox > Math.max(seg.ax, seg.bx) + pad)
    return remaining;
  if (oz + 1 < Math.min(seg.az, seg.bz) - pad || oz > Math.max(seg.az, seg.bz) + pad)
    return remaining;
  const [ms, me] = [seg.miterStart, seg.miterEnd];
  const chords: Chord[] = [
    { nx: -ms[0], nz: -ms[1], lim: -(seg.ax * ms[0] + seg.az * ms[1]) },
    { nx: -me[0], nz: -me[1], lim: -(seg.bx * me[0] + seg.bz * me[1]) },
    ...(si === 0 ? c.endCaps[0].flat() : []),
    ...(si === c.segments.length - 1 ? c.endCaps[1].flat() : []),
  ];
  let clipped: Point2d[] = [...cellBox];
  for (const ch of chords) clipped = clipHalfPlane(clipped, ch.nx, ch.nz, ch.lim);
  if (!clipped.length) return remaining;
  let cur = remaining;
  for (const b of c.bands) {
    if (b.outer === outerPass && cur.length) cur = paintBand(c, seg, clipped, b, cur, painted);
  }
  return cur;
};

const paintLayerPass = (
  cellBox: readonly Point2d[],
  corridors: readonly Corridor[],
  fillets: readonly Fillet[],
  outerPass: boolean,
  remaining: Point2d[][],
  painted: Painted[],
): Point2d[][] => {
  let cur = remaining;
  for (const c of corridors) {
    for (let si = 0; si < c.segments.length && cur.length; si += 1) {
      cur = paintCorridorSegment(cellBox, c, si, outerPass, cur, painted);
    }
  }
  for (const f of fillets) {
    const isOuter = outerPass && f.outerBand !== null;
    const polys = isOuter ? f.outerPolys : !outerPass ? f.innerPolys : [];
    const tile = isOuter ? f.outerBand!.tile : f.innerTile;
    const curbH = isOuter ? f.outerBand!.curbH : 0;
    const edge: BorderEdgeClass = isOuter ? f.outerBand!.edge : 'none';
    for (const poly of polys)
      if (cur.length) cur = paintPoly(cur, painted, poly, tile, curbH, edge, f.id);
  }
  return cur;
};

const clipAgainstPlaza = (polys: readonly Point2d[][], plaza: Plaza, tile: string) => {
  const inside: Painted[] = [];
  const outside: Point2d[][] = [];
  const owner = `plaza:${plaza.x},${plaza.z}`;
  for (const poly of polys) {
    const dists = poly.map(([x, z]) => Math.hypot(x - plaza.x, z - plaza.z) - plaza.r);
    const inCnt = dists.filter((d) => d <= 0).length;
    if (inCnt === poly.length) {
      inside.push({ poly, tile, curbH: 0, edge: plaza.edge, owner });
    } else if (inCnt === 0) {
      outside.push(poly);
    } else {
      const [inPart, outPart] = splitByDists(poly, dists, 0);
      if (inPart.length) inside.push({ poly: inPart, tile, curbH: 0, edge: plaza.edge, owner });
      if (outPart.length) outside.push(outPart);
    }
  }
  return { inside, outside };
};

const cutPlazas = (
  remaining: Point2d[][],
  plazas: readonly Plaza[],
  centerX: number,
  centerZ: number,
  tile: string,
  painted: Painted[],
) => {
  let cur = remaining;
  let changed = false;
  for (const p of plazas) {
    if (Math.abs(Math.hypot(centerX - p.x, centerZ - p.z) - p.r) > 1.5) continue;
    const cut = clipAgainstPlaza(cur, p, tile);
    if (cut.inside.length && cut.outside.length) {
      changed = true;
      painted.push(...cut.inside);
      cur = cut.outside;
    }
  }
  return { remaining: cur, changed };
};

const resolveCell = (
  cx: number,
  cz: number,
  info: CellInfo,
  corridors: Corridor[],
  fillets: readonly Fillet[],
  plazas: readonly Plaza[],
): PendingCell | null => {
  const [centerX, centerZ] = [cx + 0.5, cz + 0.5];
  const rawTile = info.paved ? info.tile : '';
  const cellBox: Point2d[] = [
    [cx, cz],
    [cx + 1, cz],
    [cx + 1, cz + 1],
    [cx, cz + 1],
  ];
  const painted: Painted[] = [];
  const afterInner = paintLayerPass(cellBox, corridors, fillets, false, [cellBox], painted);
  const afterCorridors = paintLayerPass(cellBox, corridors, fillets, true, afterInner, painted);
  const hasPaint = painted.length > 0;
  const nearPlaza = plazas.some((p) => Math.hypot(centerX - p.x, centerZ - p.z) <= p.r + 1.5);
  const bgTile =
    info.paved && !nearPlaza && corridors.some((c) => c.tiles.has(info.tile)) ? '' : rawTile;
  const plaza =
    afterCorridors.length && info.paved
      ? cutPlazas(afterCorridors, plazas, centerX, centerZ, info.tile, painted)
      : { remaining: afterCorridors, changed: false };
  for (const poly of plaza.remaining) {
    painted.push({
      poly,
      tile: bgTile,
      curbH: 0,
      edge: 'none',
      owner: bgTile ? `raw:${bgTile}` : 'turf',
    });
  }
  if (
    (!hasPaint && !plaza.changed && bgTile === rawTile) ||
    painted.every((p) => p.curbH === 0 && p.tile === rawTile)
  ) {
    return null;
  }
  const { pieces, owners } = snapRoundCell(painted, cx, cz);
  if (!pieces.length || pieces.every((p) => p.curbH === 0 && p.tile === rawTile)) return null;
  const flatTile =
    painted.find((p) => p.curbH === 0 && p.tile)?.tile ?? ROAD_MARKINGS.sidewalkPaver.coreTile;
  return { flatTile, rawTile, pieces, owners };
};

// --- Stage: Connected short & isolated curb sliver pruning ---

const pruneShortCurbs = (pending: Map<number, PendingCell>): void => {
  const nodes: { key: number; pi: number; verts: Point2d[]; flat: string }[] = [];
  for (const [key, entry] of pending) {
    const [cx, cz] = decodeCellKey(key);
    entry.pieces.forEach((p, pi) => {
      if (p.curbH <= 0) return;
      const verts = Array.from({ length: p.pts.length / 2 }, (_, v): Point2d => [
        cx * STREET_SUB + p.pts[2 * v]!,
        cz * STREET_SUB + p.pts[2 * v + 1]!,
      ]);
      nodes.push({ key, pi, verts, flat: entry.flatTile });
    });
  }
  const parents = nodes.map((_, i) => i);
  const find = (i: number): number => (parents[i] === i ? i : (parents[i] = find(parents[i]!)));
  const owner = new Map<string, number>();
  nodes.forEach((n, i) => {
    for (const [vx, vz] of n.verts) {
      const prev = owner.get(`${vx},${vz}`);
      if (prev !== undefined) parents[find(i)] = find(prev);
      else owner.set(`${vx},${vz}`, i);
    }
  });
  const groups = new Map<number, typeof nodes>();
  nodes.forEach((n, i) => groups.get(find(i))?.push(n) ?? groups.set(find(i), [n]));
  for (const comp of groups.values()) {
    const b = createEmptyBounds2d();
    let verge = false;
    for (const n of comp) {
      for (const [vx, vz] of n.verts) expandBounds2d(b, vx, vz);
      verge ||= pending.get(n.key)!.pieces.some((p) => p.tile === '');
    }
    const span = Math.hypot(b[1] - b[0], b[3] - b[2]) / STREET_SUB;
    if (span >= CURB_WIDTH_M && (verge || span >= STREET_SECTION_METRICS.curbMinIsolatedSpanM))
      continue;
    for (const n of comp) {
      const { pieces } = pending.get(n.key)!;
      pieces[n.pi] = { pts: pieces[n.pi]!.pts, tile: n.flat, curbH: 0, edge: 'none' };
    }
  }
};

// --- Stage: Corner chamfering for unowned 1- or 3-paved voxel corners ---

const buildChamferPieces = (
  tile: string,
  corners: readonly [number, string][],
): StreetSectionPiece[] | null => {
  const byCorner = new Map(corners);
  const [S, C] = [STREET_SUB, CHAMFER_SUB];
  const defs = [
    [0, 0, 0, C, 0, 0, C, [0, 0, 0, C, C, 0]],
    [3, 0, S, 0, S - C, C, S, [0, S - C, 0, S, C, S]],
    [2, S, S, S - C, S, S, S - C, [S - C, S, S, S, S, S - C]],
    [1, S, 0, S, C, S - C, 0, [S - C, 0, S, C, S, 0]],
  ] as const;
  const bodyKeys: number[] = [];
  const pieces: StreetSectionPiece[] = [];
  for (const [id, cx, cz, px, pz, qx, qz, tri] of defs) {
    const fill = byCorner.get(id);
    if (fill === undefined) bodyKeys.push(intKey(cx, cz));
    else {
      bodyKeys.push(intKey(px, pz), intKey(qx, qz));
      pieces.push({ pts: [...tri], tile: fill, curbH: 0, edge: 'worn' });
    }
  }
  if (bodyKeys.length >= 3) {
    pieces.push({
      pts: rotateToMinKey(bodyKeys).flatMap(fromIntKey),
      tile,
      curbH: 0,
      edge: 'worn',
    });
  }
  pieces.sort(
    (a, b) =>
      intKey(a.pts[0]!, a.pts[1]!) - intKey(b.pts[0]!, b.pts[1]!) ||
      intKey(a.pts[2]!, a.pts[3]!) - intKey(b.pts[2]!, b.pts[3]!) ||
      a.pts.length - b.pts.length,
  );
  return pieces.length >= 2 ? pieces : null;
};

const evalChamferVertex = (
  vx: number,
  vz: number,
  infoOf: (cx: number, cz: number) => CellInfo,
  owned: ReadonlySet<number>,
  byCell: Map<number, [number, string][]>,
): void => {
  const quad = [
    [vx - 1, vz - 1, 2],
    [vx, vz - 1, 3],
    [vx, vz, 0],
    [vx - 1, vz, 1],
  ] as const;
  if (quad.some(([x, z]) => owned.has(cellKey(x, z)))) return;
  const infos = quad.map(([x, z]) => infoOf(x, z));
  const paved = infos.filter((i) => i.paved).length;
  if ((paved !== 1 && paved !== 3) || infos.some((i) => i.blocked || i.topY !== infos[0]!.topY))
    return;
  const mi = infos.findIndex((i) => (paved === 1 ? i.paved : !i.paved));
  const tk = cellKey(quad[mi]![0], quad[mi]![1]);
  const entry: [number, string] = [quad[mi]![2], paved === 1 ? '' : infos[(mi + 1) % 4]!.tile];
  byCell.get(tk)?.push(entry) ?? byCell.set(tk, [entry]);
};

const resolveChamfers = (
  syncB: Bounds2d,
  worldB: Bounds2d,
  infoOf: (cx: number, cz: number) => CellInfo,
  owned: ReadonlySet<number>,
  pending: Map<number, PendingCell>,
): void => {
  const byCell = new Map<number, [number, string][]>();
  const seen = new Set<number>();
  const scanB = padBounds(syncB, 1, [worldB[0] + 1, worldB[1] - 1, worldB[2] + 1, worldB[3] - 1]);
  forEachCellInBox(scanB[0], scanB[1], scanB[2], scanB[3], worldB, (cx, cz) => {
    if (!infoOf(cx, cz).paved) return;
    for (const [dx, dz] of [
      [0, 0],
      [1, 0],
      [0, 1],
      [1, 1],
    ] as const) {
      const [vx, vz] = [cx + dx, cz + dz];
      const vk = cellKey(vx, vz);
      if (vx > worldB[0] && vz > worldB[2] && vx <= worldB[1] && vz <= worldB[3] && !seen.has(vk)) {
        seen.add(vk);
        evalChamferVertex(vx, vz, infoOf, owned, byCell);
      }
    }
  });
  for (const [key, corners] of byCell) {
    const [cx, cz] = decodeCellKey(key);
    const inside = cx >= syncB[0] && cx <= syncB[1] && cz >= syncB[2] && cz <= syncB[3];
    if (!inside || owned.has(key) || pending.has(key)) continue;
    const rawTile = infoOf(cx, cz).tile;
    const pieces = buildChamferPieces(rawTile, corners);
    if (pieces)
      pending.set(key, { flatTile: rawTile, rawTile, pieces, owners: pieces.map(() => 'chamfer') });
  }
};

// --- Stage: Border sync, riser assignment & solver entrypoint ---

const collectSideCoords = (
  pieces: readonly StreetSectionPiece[],
  side: number,
  out: Set<number>,
) => {
  for (const p of pieces) {
    forEachPieceEdge(p, (ax, az, bx, bz) => {
      if (sideOfCellEdge(ax, az, bx, bz) !== side) return;
      out.add(side <= 1 ? az : ax);
      out.add(side <= 1 ? bz : bx);
    });
  }
};

const splitPieceBySides = (
  p: StreetSectionPiece,
  cellSplits: readonly (readonly number[])[],
): StreetSectionPiece => {
  const nextPts: number[] = [];
  let changed = false;
  forEachPieceEdge(p, (ax, az, bx, bz) => {
    nextPts.push(ax, az);
    const side = sideOfCellEdge(ax, az, bx, bz);
    if (side < 0 || !cellSplits[side]!.length) return;
    const isVert = side <= 1;
    const [t0, t1] = isVert ? [az, bz] : [ax, bx];
    const [lo, hi] = t0 < t1 ? [t0, t1] : [t1, t0];
    const mids = cellSplits[side]!.filter((t) => t > lo && t < hi);
    if (!mids.length) return;
    if (t1 < t0) mids.reverse();
    for (const t of mids) nextPts.push(isVert ? ax : t, isVert ? t : az);
    changed = true;
  });
  return changed ? { ...p, pts: nextPts } : p;
};

const syncCellBorders = (pending: ReadonlyMap<number, PendingCell>): void => {
  const splits = new Map<number, number[][]>();
  for (const [key, entry] of pending) {
    const [cx, cz] = decodeCellKey(key);
    const cellSplits = CELL_SIDES.map(([dx, dz], side) => {
      const nb = pending.get(cellKey(cx + dx, cz + dz));
      if (!nb) return [];
      const coords = new Set<number>();
      collectSideCoords(entry.pieces, side, coords);
      collectSideCoords(nb.pieces, side ^ 1, coords);
      return [...coords].sort((a, b) => a - b);
    });
    if (cellSplits.some((s) => s.length > 2)) splits.set(key, cellSplits);
  }
  for (const [key, cellSplits] of splits) {
    const { pieces } = pending.get(key)!;
    for (let i = 0; i < pieces.length; i += 1)
      pieces[i] = splitPieceBySides(pieces[i]!, cellSplits);
  }
};

const spanKey = (side: number, t0: number, t1: number): number =>
  side * 1024 + (t0 < t1 ? t0 * 32 + t1 : t1 * 32 + t0);

const edgeSpanKey = (side: number, ax: number, az: number, bx: number, bz: number): number =>
  spanKey(side, side <= 1 ? az : ax, side <= 1 ? bz : bx);

const forEachCurbEdge = (
  pieces: readonly StreetSectionPiece[],
  visit: (curbH: number, ax: number, az: number, bx: number, bz: number, edgeIndex: number) => void,
): void => {
  for (const p of pieces) {
    if (p.curbH <= 0) continue;
    forEachPieceEdge(p, (ax, az, bx, bz, i) => visit(p.curbH, ax, az, bx, bz, i));
  }
};

const buildBorderCurbMap = (pending: ReadonlyMap<number, PendingCell>) => {
  const borderCurbH = new Map<number, Map<number, number>>();
  for (const [key, entry] of pending) {
    const map = new Map<number, number>();
    forEachCurbEdge(entry.pieces, (curbH, ax, az, bx, bz) => {
      const side = sideOfCellEdge(ax, az, bx, bz);
      if (side >= 0) map.set(edgeSpanKey(side, ax, az, bx, bz), curbH);
    });
    if (map.size) borderCurbH.set(key, map);
  }
  return borderCurbH;
};

const computeCellRisers = (
  cx: number,
  cz: number,
  pieces: StreetSectionPiece[],
  borderCurbH: ReadonlyMap<number, ReadonlyMap<number, number>>,
): void => {
  const inner = new Map<number, number>();
  forEachCurbEdge(pieces, (curbH, ax, az, bx, bz) => {
    if (sideOfCellEdge(ax, az, bx, bz) < 0)
      inner.set(dirKey(intKey(ax, az), intKey(bx, bz)), curbH);
  });
  pieces.forEach((p, pi) => {
    if (p.curbH <= 0) return;
    let riserMask = 0;
    forEachPieceEdge(p, (ax, az, bx, bz, i) => {
      const side = sideOfCellEdge(ax, az, bx, bz);
      const nbH =
        side < 0
          ? (inner.get(dirKey(intKey(bx, bz), intKey(ax, az))) ?? 0)
          : (borderCurbH
              .get(cellKey(cx + CELL_SIDES[side]![0], cz + CELL_SIDES[side]![1]))
              ?.get(edgeSpanKey(side ^ 1, ax, az, bx, bz)) ?? 0);
      if (p.curbH > nbH + 1e-4) riserMask |= 1 << i;
    });
    pieces[pi] =
      riserMask > 0
        ? { ...p, riserMask }
        : { pts: p.pts, tile: p.tile, curbH: p.curbH, edge: p.edge };
  });
};

const assignCellRisers = (pending: ReadonlyMap<number, PendingCell>): void => {
  const borderCurbH = buildBorderCurbMap(pending);
  for (const [key, entry] of pending) {
    if (!entry.pieces.some((p) => p.curbH > 0)) continue;
    const [cx, cz] = decodeCellKey(key);
    computeCellRisers(cx, cz, entry.pieces, borderCurbH);
  }
};

const gatherCandidates = (
  corridors: readonly Corridor[],
  fillets: readonly Fillet[],
  plazas: readonly Plaza[],
  haloB: Bounds2d,
) => {
  const map = new Map<number, { corridors: Corridor[]; fillets: Fillet[] }>();
  const ensure = (cx: number, cz: number) => {
    const k = cellKey(cx, cz);
    const cur = map.get(k);
    if (cur) return cur;
    const created = { corridors: [] as Corridor[], fillets: [] as Fillet[] };
    map.set(k, created);
    return created;
  };
  for (const c of corridors) {
    const pad = c.outerWidth + 1.5;
    for (const s of c.segments) {
      forEachCellInBox(
        Math.min(s.ax, s.bx) - pad,
        Math.max(s.ax, s.bx) + pad,
        Math.min(s.az, s.bz) - pad,
        Math.max(s.az, s.bz) + pad,
        haloB,
        (cx, cz) => {
          const e = ensure(cx, cz);
          if (e.corridors.at(-1) !== c) e.corridors.push(c);
        },
      );
    }
  }
  for (const f of fillets) {
    forEachCellInBox(
      f.bounds[0] - 0.5,
      f.bounds[1] + 0.5,
      f.bounds[2] - 0.5,
      f.bounds[3] + 0.5,
      haloB,
      (cx, cz) => ensure(cx, cz).fillets.push(f),
    );
  }
  for (const p of plazas) {
    const reach = p.r + 2;
    forEachCellInBox(p.x - reach, p.x + reach, p.z - reach, p.z + reach, haloB, (cx, cz) => {
      if (Math.abs(Math.hypot(cx + 0.5 - p.x, cz + 0.5 - p.z) - p.r) <= 1.5) ensure(cx, cz);
    });
  }
  return map;
};

const flushSections = (
  pending: ReadonlyMap<number, PendingCell>,
  winB: Bounds2d,
  sections: StreetSectionMap,
  owners?: Record<number, readonly string[]>,
): void => {
  for (const [key, entry] of pending) {
    const [cx, cz] = decodeCellKey(key);
    if (cx < winB[0] || cx > winB[1] || cz < winB[2] || cz > winB[3]) continue;
    if (entry.pieces.every((p) => p.curbH === 0 && p.tile === entry.rawTile)) continue;
    sections[key] = { pieces: entry.pieces };
    if (owners) owners[key] = entry.owners;
  }
};

const collectPlazas = (
  settlements: readonly WorldCompiledSettlement[],
  halo: Bounds2d,
): Plaza[] => {
  const plazas: Plaza[] = [];
  for (const s of settlements) {
    const v = s.village;
    if (!v || v.center === 'none') continue;
    const [x, z, r] = [v.plazaCenter[0], v.plazaCenter[1], v.plazaRadius];
    if (overlapsBounds([x - r, x + r, z - r, z + r], halo, 2)) {
      plazas.push({ x, z, r, edge: v.theme?.features.sidewalks ? 'none' : 'worn' });
    }
  }
  return plazas;
};

/**
 * Resolves street, plaza, corner-return, and worn turf borders inside `opts.window` using a
 * bounded halo (`opts.haloM ?? STREET_BORDER_MARGIN_M`). Reusable across full worlds and tiles.
 */
export const resolveWorldStreetBorders = (
  surface: StreetBorderSurface,
  roads: readonly WorldCompiledRoad[],
  settlements: readonly WorldCompiledSettlement[],
  bindings: RoadBindings | undefined,
  sections: StreetSectionMap,
  options?: StreetBorderOptions,
): void => {
  const window = options?.window;
  const half = surface.size * 0.5;
  const worldB: Bounds2d = [
    worldToCell(-half),
    worldToCell(half) - 1,
    worldToCell(-half),
    worldToCell(half) - 1,
  ];
  const winB: Bounds2d = window
    ? [
        clampCell(window.minX, worldB[0], worldB[1]),
        clampCell(window.maxX - 1e-9, worldB[0], worldB[1]),
        clampCell(window.minZ, worldB[2], worldB[3]),
        clampCell(window.maxZ - 1e-9, worldB[2], worldB[3]),
      ]
    : worldB;
  if (!window) for (const k of Object.keys(sections)) delete sections[Number(k)];
  if (winB[0] > winB[1] || winB[2] > winB[3]) return;
  const haloB = padBounds(winB, options?.haloM ?? STREET_BORDER_MARGIN_M, worldB);
  const halo: Bounds2d = [haloB[0], haloB[1] + 1, haloB[2], haloB[3] + 1];
  const obstacles = collectObstacles(settlements, halo);
  const blocked = buildBlockedCells(obstacles, haloB);
  const infoCache = new Map<number, CellInfo>();
  const infoOf = (cx: number, cz: number): CellInfo => {
    const k = cellKey(cx, cz);
    const cached = infoCache.get(k);
    if (cached) return cached;
    const computed = readCellInfo(surface, bindings, blocked, cx, cz);
    infoCache.set(k, computed);
    return computed;
  };
  const corridors = collectCorridors(roads, settlements, bindings, halo);
  for (const c of corridors) {
    const others = corridors.filter((o) => o !== c);
    c.endCaps = [
      buildDeadEndCap(c, true, others, obstacles),
      buildDeadEndCap(c, false, others, obstacles),
    ];
  }
  const fillets = collectCornerFillets(corridors, obstacles, halo);
  const plazas = collectPlazas(settlements, halo);
  const owned = new Set<number>();
  const pending = new Map<number, PendingCell>();
  for (const [key, cand] of gatherCandidates(corridors, fillets, plazas, haloB)) {
    const [cx, cz] = decodeCellKey(key);
    const info = infoOf(cx, cz);
    if (info.blocked) continue;
    const resolved = resolveCell(cx, cz, info, cand.corridors, cand.fillets, plazas);
    if (resolved) pending.set(key, resolved);
    if (cand.corridors.length || cand.fillets.length || resolved) owned.add(key);
  }
  pruneShortCurbs(pending);
  resolveChamfers(padBounds(winB, 1, worldB), worldB, infoOf, owned, pending);
  syncCellBorders(pending);
  assignCellRisers(pending);
  flushSections(pending, winB, sections, options?.owners);
};
