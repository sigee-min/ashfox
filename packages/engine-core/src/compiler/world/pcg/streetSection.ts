/**
 * Single post-producer border stage resolving roads, lanes, plazas, corner returns, and worn
 * turf boundaries into sparse world-coordinate 1/16m-lattice cell records (`streetSections`).
 *
 * Pipeline stages:
 *   1. Window, halo, and obstacle/cell-info setup (reusable per world or regional tile).
 *   2. Corridor, lane-band, dead-end cap, and metric corner-return construction.
 *   3. Multi-corridor convex subtraction and plaza clipping per candidate cell.
 *   4. Connected short/isolated curb sliver pruning.
 *   5. Corner chamfering for remaining unowned 1- or 3-paved voxel corners.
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
import { quinticTaper } from './routes';

const STREET_SUB = 16;
/** Default halo margin in metres covering corner returns and short curb-run pruning. */
const STREET_BORDER_MARGIN_M = 4;

type StreetEdgeKind = 'none' | 'shoulder' | 'curb' | 'gutter';
export type DrainDirection = -1 | 0 | 1;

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

interface StreetBorderWindow {
  readonly minX: number;
  readonly minZ: number;
  readonly maxX: number;
  readonly maxZ: number;
}

interface StreetBorderOptions {
  readonly window?: StreetBorderWindow;
  /** Override the halo margin (metres) used for corner returns and sliver pruning. */
  readonly haloM?: number;
  readonly owners?: Record<number, readonly string[]>;
}

interface StreetSectionEdge {
  readonly kind: StreetEdgeKind;
  readonly height: number;
  readonly surface?: string;
}

export interface StreetDrainOptions {
  readonly drainStations?: readonly number[];
  readonly drainageDirection?: DrainDirection;
}

type StreetSectionMap = Record<number, StreetSectionRecord>;

/** Shared 2D point and axis-aligned bounds helpers (reused by `worldStreetEdge.ts`). */
type Point2d = readonly [number, number];
type Bounds2d = readonly [minX: number, maxX: number, minZ: number, maxZ: number];
type MutableBounds2d = [minX: number, maxX: number, minZ: number, maxZ: number];

interface CellInfo {
  readonly topY: number;
  readonly blocked: boolean;
  readonly paved: boolean;
  readonly tile: string;
}

interface CrossSectionBand {
  readonly lo: number;
  hi: number;
  readonly tile: string;
  readonly curbH: number;
  readonly edge: BorderEdgeClass;
  readonly outer: boolean;
}

interface CorridorSegment {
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
}

interface HalfPlaneChord {
  readonly nx: number;
  readonly nz: number;
  readonly lim: number;
}

interface Corridor {
  readonly id: string;
  readonly priority: number;
  readonly halfWidth: number;
  readonly outerWidth: number;
  readonly hasCurb: boolean;
  readonly returnRadius: number;
  readonly edgeTile: string;
  readonly outerBand: CrossSectionBand | null;
  readonly bands: CrossSectionBand[];
  readonly tiles: ReadonlySet<string>;
  readonly drainStations: readonly number[];
  readonly segments: CorridorSegment[];
  readonly bounds: Bounds2d;
  endCaps: [HalfPlaneChord[][], HalfPlaneChord[][]];
}

interface CornerFillet {
  readonly id: string;
  readonly priority: number;
  readonly bounds: Bounds2d;
  readonly innerPolys: Point2d[][];
  readonly innerTile: string;
  readonly outerPolys: Point2d[][];
  readonly outerBand: CrossSectionBand | null;
}

interface PlazaCircle {
  readonly centerX: number;
  readonly centerZ: number;
  readonly radius: number;
  readonly edge: BorderEdgeClass;
}

interface PaintedPolygon {
  readonly poly: Point2d[];
  readonly tile: string;
  readonly curbH: number;
  readonly edge: BorderEdgeClass;
  readonly owner: string;
}

interface BuildingObstacle {
  readonly centerX: number;
  readonly centerZ: number;
  readonly forwardX: number;
  readonly forwardZ: number;
  readonly rightX: number;
  readonly rightZ: number;
  readonly halfWidth: number;
  readonly halfDepth: number;
  readonly boundRadius: number;
}

interface PendingCell {
  readonly flatTile: string;
  readonly rawTile: string;
  readonly pieces: StreetSectionPiece[];
  readonly owners: string[];
}

interface CurbComponentNode {
  readonly key: number;
  readonly pieceIndex: number;
  readonly latticeVerts: Point2d[];
  readonly flatTile: string;
}

interface CellCandidates {
  readonly corridors: Corridor[];
  readonly fillets: CornerFillet[];
}

const ROAD_MIN_MASK = 0.36;
const CURB_WIDTH_M = 0.35;
const CHAMFER_SIZE_M = 6 / STREET_SUB;
const ARC_SEGMENTS = 6;
const CELL_KEY_BIAS = 1 << 23;
const CELL_KEY_STRIDE = 1 << 24;
const CLIP_EPS = 1e-7;
const MIN_PARTITION_AREA2 = 1e-10;
const CELL_SIDES: readonly (readonly [number, number])[] = [
  [-1, 0],
  [1, 0],
  [0, 1],
  [0, -1],
];

// --- Shared coordinate & lattice helpers ---

export const worldToCell = (worldCoord: number): number => Math.floor(worldCoord + 1e-9);

export const cellKey = (cellX: number, cellZ: number): number =>
  (cellZ + CELL_KEY_BIAS) * CELL_KEY_STRIDE + (cellX + CELL_KEY_BIAS);

const decodeCellKey = (key: number): [number, number] => {
  const cellZ = Math.floor(key / CELL_KEY_STRIDE) - CELL_KEY_BIAS;
  const cellX = key - (cellZ + CELL_KEY_BIAS) * CELL_KEY_STRIDE - CELL_KEY_BIAS;
  return [cellX, cellZ];
};

const clampWorldToCell = (worldCoord: number, minCell: number, maxCell: number): number =>
  Math.max(minCell, Math.min(maxCell, worldToCell(worldCoord)));

/** Iterates every directed lattice edge `(a -> b, index)` around `piece`. */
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
const fromIntKey = (key: number): Point2d => [key >> 5, key & 31];
const dirKey = (fromKey: number, toKey: number): number => fromKey * 1024 + toKey;
const edgeKey = (aKey: number, bKey: number): number =>
  aKey < bKey ? aKey * 1024 + bKey : bKey * 1024 + aKey;
const intCross = (ax: number, az: number, bx: number, bz: number, cx: number, cz: number): number =>
  (bx - ax) * (cz - az) - (bz - az) * (cx - ax);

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
  let stripped = true;
  while (stripped && ring.length >= 3) {
    stripped = false;
    for (let i = 0; i < ring.length; i += 1) {
      const prev = ring[(i + ring.length - 1) % ring.length]!;
      const curr = ring[i]!;
      const next = ring[(i + 1) % ring.length]!;
      if (cross(prev, curr, next) === 0) {
        ring.splice(i, 1);
        stripped = true;
        break;
      }
    }
  }
  const tris: number[] = [];
  let guard = ring.length * ring.length + 4;
  while (ring.length > 3 && guard-- > 0) {
    let clipped = false;
    for (let i = 0; i < ring.length; i += 1) {
      const prev = ring[(i + ring.length - 1) % ring.length]!;
      const curr = ring[i]!;
      const next = ring[(i + 1) % ring.length]!;
      if (cross(prev, curr, next) >= 0) continue;
      if (ring.some((p) => p !== prev && p !== curr && p !== next && inside(p, prev, curr, next))) {
        continue;
      }
      tris.push(prev, curr, next);
      ring.splice(i, 1);
      clipped = true;
      break;
    }
    if (!clipped) break;
  }
  if (ring.length === 3 && cross(ring[0]!, ring[1]!, ring[2]!) < 0) {
    tris.push(ring[0]!, ring[1]!, ring[2]!);
  }
  return tris;
};

/** Converts one lattice vertex inside `piece` into world `(x, z)` metres. */
export const pieceWorldPoint = (
  piece: StreetSectionPiece,
  vertexIndex: number,
  cellOriginX: number,
  cellOriginZ: number,
): Point2d => {
  const step = 1 / STREET_SUB;
  return [
    cellOriginX + piece.pts[2 * vertexIndex]! * step,
    cellOriginZ + piece.pts[2 * vertexIndex + 1]! * step,
  ];
};

export const createEmptyBounds2d = (): MutableBounds2d => [
  Infinity,
  -Infinity,
  Infinity,
  -Infinity,
];

export const expandBounds2d = (bounds: MutableBounds2d, x: number, z: number): void => {
  if (x < bounds[0]) bounds[0] = x;
  if (x > bounds[1]) bounds[1] = x;
  if (z < bounds[2]) bounds[2] = z;
  if (z > bounds[3]) bounds[3] = z;
};

const bounds2dFromPoints = (points: readonly Point2d[]): Bounds2d => {
  const bounds = createEmptyBounds2d();
  for (const point of points) expandBounds2d(bounds, point[0], point[1]);
  return bounds;
};

const boundsOverlapWindow = (bounds: Bounds2d, window: StreetBorderWindow, pad = 0): boolean =>
  bounds[1] + pad >= window.minX &&
  bounds[0] - pad <= window.maxX &&
  bounds[3] + pad >= window.minZ &&
  bounds[2] - pad <= window.maxZ;

const wrapSignedAngle = (fromAngle: number, toAngle: number): number => {
  let delta = toAngle - fromAngle;
  while (delta > Math.PI) delta -= Math.PI * 2;
  while (delta < -Math.PI) delta += Math.PI * 2;
  return delta;
};

const forEachCellInBox = (
  minWorldX: number,
  maxWorldX: number,
  minWorldZ: number,
  maxWorldZ: number,
  clampBox: Bounds2d,
  visit: (cellX: number, cellZ: number) => void,
): void => {
  const startZ = clampWorldToCell(minWorldZ, clampBox[2], clampBox[3]);
  const endZ = clampWorldToCell(maxWorldZ, clampBox[2], clampBox[3]);
  const startX = clampWorldToCell(minWorldX, clampBox[0], clampBox[1]);
  const endX = clampWorldToCell(maxWorldX, clampBox[0], clampBox[1]);
  for (let cellZ = startZ; cellZ <= endZ; cellZ += 1) {
    for (let cellX = startX; cellX <= endX; cellX += 1) {
      visit(cellX, cellZ);
    }
  }
};

const resolveBoundTile = (bindings: RoadBindings | undefined, role: string): string =>
  bindings && role in bindings ? bindings[role as keyof RoadBindings] : role;

// --- Stage: Hydraulic low-point drains & edge sampling ---

/** Finds hydraulic low-point drainage stations along a graded polyline. */
export const resolveDrainStationsFromPoints = (
  points: readonly (readonly [number, number, number])[],
  endMargin = STREET_SECTION_METRICS.drainEndMarginM,
): readonly number[] => {
  if (points.length < 3) return [];
  const arcLengths = [0];
  for (let i = 1; i < points.length; i += 1) {
    const prev = points[i - 1]!;
    const curr = points[i]!;
    arcLengths.push(arcLengths[i - 1]! + Math.hypot(curr[0] - prev[0], curr[2] - prev[2]));
  }
  const totalLength = arcLengths.at(-1)!;
  if (totalLength <= endMargin * 2) return [];
  const stations: number[] = [];
  for (let i = 1; i < points.length - 1; i += 1) {
    const station = arcLengths[i]!;
    if (station < endMargin || station > totalLength - endMargin) continue;
    const prevY = points[i - 1]![1];
    const currY = points[i]![1];
    const nextY = points[i + 1]![1];
    const isLocalMin =
      (currY < prevY - STREET_SECTION_METRICS.drainSlopeEps && currY <= nextY) ||
      (currY <= prevY && currY < nextY - STREET_SECTION_METRICS.drainSlopeEps);
    const farFromLast =
      stations.length === 0 ||
      station - stations.at(-1)! > STREET_SECTION_METRICS.drainInletHalfLenM * 2;
    if (isLocalMin && farFromLast) stations.push(station);
  }
  return stations;
};

/** Evaluates curb, storm-drain grate, or shoulder properties at a longitudinal station. */
export const sampleStreetEdge = (
  edge: StreetSectionEdge | undefined,
  station: number,
  totalLength: number,
  options?: StreetDrainOptions,
) => {
  const kind = edge?.kind ?? 'curb';
  if (kind === 'none') return null;
  const drainageDirection: DrainDirection = options?.drainageDirection ?? 0;
  if (kind === 'shoulder') {
    const tile = edge?.surface ?? ROAD_MARKINGS.sidewalkPaver.coreTile;
    return {
      code: ROAD_MARKINGS.sidewalkPaver.id,
      verge: 'none' as const,
      tile,
      curbRevealM: 0,
      drainageDirection,
    };
  }
  let drainWeight = kind === 'gutter' ? 1 : 0;
  const endMargin = STREET_SECTION_METRICS.drainEndMarginM;
  const insideMargins =
    !(totalLength > endMargin * 2) || (station >= endMargin && station <= totalLength - endMargin);
  if (kind === 'curb' && insideMargins && options?.drainStations?.length) {
    const halfInlet = STREET_SECTION_METRICS.drainInletHalfLenM;
    for (const drainStation of options.drainStations) {
      const dist = Math.abs(station - drainStation);
      if (dist <= halfInlet) {
        drainWeight = Math.max(drainWeight, quinticTaper(dist / halfInlet));
      }
    }
  }
  const isDrain = kind === 'gutter' || drainWeight >= 0.5;
  const coreTile = isDrain
    ? ROAD_MARKINGS.stormDrainGrate.coreTile
    : ROAD_MARKINGS.curbStone.coreTile;
  return {
    code: isDrain ? ROAD_MARKINGS.stormDrainGrate.id : ROAD_MARKINGS.curbStone.id,
    verge: isDrain ? ('drain' as const) : ('curb' as const),
    tile: isDrain && kind === 'curb' ? coreTile : (edge?.surface ?? coreTile),
    curbRevealM: isDrain
      ? 0
      : Math.max(0, edge?.height ?? STREET_SECTION_METRICS.defaultCurbHeightM),
    drainageDirection,
  };
};

// --- Stage: 2D convex clipping & 1/16m lattice encoding ---

const signedArea2 = (poly: readonly Point2d[]): number => {
  let area = 0;
  for (let i = 0; i < poly.length; i += 1) {
    const a = poly[i]!;
    const b = poly[(i + 1) % poly.length]!;
    area += a[0] * b[1] - b[0] * a[1];
  }
  return area;
};

const orientUpwardRing = (poly: readonly Point2d[]): Point2d[] =>
  signedArea2(poly) > 0 ? [...poly].reverse() : [...poly];

const keepValidPolygon = (poly: Point2d[]): Point2d[] =>
  poly.length >= 3 && Math.abs(signedArea2(poly)) > MIN_PARTITION_AREA2 ? poly : [];

const pushUniquePoint = (ring: Point2d[], pt: Point2d): void => {
  const prev = ring.at(-1);
  if (!prev || Math.abs(prev[0] - pt[0]) > 1e-10 || Math.abs(prev[1] - pt[1]) > 1e-10) {
    ring.push(pt);
  }
};

const closeUniqueRing = (ring: Point2d[]): Point2d[] => {
  if (
    ring.length > 1 &&
    Math.abs(ring[0]![0] - ring.at(-1)![0]) <= 1e-10 &&
    Math.abs(ring[0]![1] - ring.at(-1)![1]) <= 1e-10
  ) {
    ring.pop();
  }
  return keepValidPolygon(ring);
};

const splitPolygonByHalfPlane = (
  poly: readonly Point2d[],
  nx: number,
  nz: number,
  limit: number,
): [Point2d[], Point2d[]] => {
  if (poly.length < 3) return [[], []];
  const inside: Point2d[] = [];
  const outside: Point2d[] = [];
  for (let i = 0; i < poly.length; i += 1) {
    const a = poly[i]!;
    const b = poly[(i + 1) % poly.length]!;
    const distA = a[0] * nx + a[1] * nz - limit;
    const distB = b[0] * nx + b[1] * nz - limit;
    if (distA <= CLIP_EPS) pushUniquePoint(inside, a);
    if (distA >= -CLIP_EPS) pushUniquePoint(outside, a);
    if ((distA < -CLIP_EPS && distB > CLIP_EPS) || (distA > CLIP_EPS && distB < -CLIP_EPS)) {
      const t = distA / (distA - distB);
      const cut: Point2d = [a[0] + (b[0] - a[0]) * t, a[1] + (b[1] - a[1]) * t];
      pushUniquePoint(inside, cut);
      pushUniquePoint(outside, cut);
    }
  }
  return [closeUniqueRing(inside), closeUniqueRing(outside)];
};

const clipPolygonByHalfPlane = (
  poly: readonly Point2d[],
  nx: number,
  nz: number,
  limit: number,
): Point2d[] => splitPolygonByHalfPlane(poly, nx, nz, limit)[0];

const subtractConvexPolygon = (
  subject: readonly Point2d[],
  cutter: readonly Point2d[],
): { inside: Point2d[]; remainder: Point2d[][] } => {
  let current: Point2d[] = [...subject];
  const remainder: Point2d[][] = [];
  const ring = orientUpwardRing(cutter);
  for (let i = 0; i < ring.length; i += 1) {
    const a = ring[i]!;
    const b = ring[(i + 1) % ring.length]!;
    const edgeLen = Math.hypot(b[0] - a[0], b[1] - a[1]);
    if (edgeLen < 1e-6) continue;
    const nx = -(b[1] - a[1]) / edgeLen;
    const nz = (b[0] - a[0]) / edgeLen;
    const [insidePart, outsidePart] = splitPolygonByHalfPlane(
      current,
      nx,
      nz,
      a[0] * nx + a[1] * nz,
    );
    if (outsidePart.length > 0) remainder.push(outsidePart);
    if (insidePart.length === 0) return { inside: [], remainder: [[...subject]] };
    current = insidePart;
  }
  return { inside: current, remainder };
};

const snapWorldToLattice = (wx: number, wz: number, cellX: number, cellZ: number): number => {
  const lx = Math.max(0, Math.min(STREET_SUB, Math.round(wx * STREET_SUB) - cellX * STREET_SUB));
  const lz = Math.max(0, Math.min(STREET_SUB, Math.round(wz * STREET_SUB) - cellZ * STREET_SUB));
  return intKey(lx, lz);
};

const segmentCrossLocal = (a: Point2d, b: Point2d, c: Point2d, d: Point2d): Point2d | null => {
  const dx1 = b[0] - a[0];
  const dz1 = b[1] - a[1];
  const dx2 = d[0] - c[0];
  const dz2 = d[1] - c[1];
  const denom = dx1 * dz2 - dz1 * dx2;
  if (Math.abs(denom) < 1e-10) return null;
  const rx = c[0] - a[0];
  const rz = c[1] - a[1];
  const t = (rx * dz2 - rz * dx2) / denom;
  const u = (rx * dz1 - rz * dx1) / denom;
  if (t <= 1e-9 || t >= 1 - 1e-9 || u <= 1e-9 || u >= 1 - 1e-9) return null;
  return [a[0] + dx1 * t, a[1] + dz1 * t];
};

const segmentHitHotPixelT = (
  ax: number,
  az: number,
  dx: number,
  dz: number,
  hx: number,
  hz: number,
): number | null => {
  let t0 = 0;
  let t1 = 1;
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
  const ok =
    clip(-dx, ax - hx + 0.5) &&
    clip(dx, hx + 0.5 - ax) &&
    clip(-dz, az - hz + 0.5) &&
    clip(dz, hz + 0.5 - az);
  return ok ? ((hx - ax) * dx + (hz - az) * dz) / (dx * dx + dz * dz) : null;
};

const splitLatticeEdge = (aKey: number, bKey: number, verts: ReadonlySet<number>): number[] => {
  const [ax, az] = fromIntKey(aKey);
  const [bx, bz] = fromIntKey(bKey);
  const dx = bx - ax;
  const dz = bz - az;
  const len2 = dx * dx + dz * dz;
  const mids: { key: number; t: number }[] = [];
  for (const vKey of verts) {
    if (vKey === aKey || vKey === bKey) continue;
    const [vx, vz] = fromIntKey(vKey);
    if (intCross(ax, az, bx, bz, vx, vz) !== 0) continue;
    const dot = (vx - ax) * dx + (vz - az) * dz;
    if (dot > 0 && dot < len2) mids.push({ key: vKey, t: dot });
  }
  mids.sort((m0, m1) => m0.t - m1.t);
  return [aKey, ...mids.map((m) => m.key), bKey];
};

const properIntCross = (aKey: number, bKey: number, cKey: number, dKey: number): number | null => {
  if (aKey === cKey || aKey === dKey || bKey === cKey || bKey === dKey) return null;
  const [ax, az] = fromIntKey(aKey);
  const [bx, bz] = fromIntKey(bKey);
  const [cx, cz] = fromIntKey(cKey);
  const [dx, dz] = fromIntKey(dKey);
  const o1 = intCross(ax, az, bx, bz, cx, cz);
  const o2 = intCross(ax, az, bx, bz, dx, dz);
  const o3 = intCross(cx, cz, dx, dz, ax, az);
  const o4 = intCross(cx, cz, dx, dz, bx, bz);
  if ((o1 > 0 && o2 < 0) || (o1 < 0 && o2 > 0)) {
    if ((o3 > 0 && o4 < 0) || (o3 < 0 && o4 > 0)) {
      const denom = (bx - ax) * (dz - cz) - (bz - az) * (dx - cx);
      const t = ((cx - ax) * (dz - cz) - (cz - az) * (dx - cx)) / denom;
      const ix = Math.max(0, Math.min(STREET_SUB, Math.round(ax + (bx - ax) * t)));
      const iz = Math.max(0, Math.min(STREET_SUB, Math.round(az + (bz - az) * t)));
      return intKey(ix, iz);
    }
  }
  return null;
};

const splitCrossedEdges = (verts: Set<number>, edges: Set<number>): boolean => {
  const list = [...edges].sort((a, b) => a - b);
  for (let i = 0; i < list.length; i += 1) {
    const a = Math.floor(list[i]! / 1024);
    const b = list[i]! % 1024;
    for (let j = i + 1; j < list.length; j += 1) {
      const c = Math.floor(list[j]! / 1024);
      const d = list[j]! % 1024;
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

const pruneDegreeOne = (edges: Set<number>): void => {
  let pruned = true;
  while (pruned) {
    pruned = false;
    const deg = new Map<number, number>();
    for (const ek of edges) {
      const a = Math.floor(ek / 1024);
      const b = ek % 1024;
      deg.set(a, (deg.get(a) ?? 0) + 1);
      deg.set(b, (deg.get(b) ?? 0) + 1);
    }
    for (const ek of [...edges]) {
      if ((deg.get(Math.floor(ek / 1024)) ?? 0) <= 1 || (deg.get(ek % 1024) ?? 0) <= 1) {
        edges.delete(ek);
        pruned = true;
      }
    }
  }
};

const normalizePlanarEdges = (verts: Set<number>, rawEdges: Set<number>): Set<number> => {
  let edges = rawEdges;
  for (let pass = 0; pass < 16; pass += 1) {
    const split = new Set<number>();
    for (const ek of edges) {
      const chain = splitLatticeEdge(Math.floor(ek / 1024), ek % 1024, verts);
      for (let i = 0; i < chain.length - 1; i += 1) split.add(edgeKey(chain[i]!, chain[i + 1]!));
    }
    edges = split;
    if (!splitCrossedEdges(verts, edges)) break;
  }
  pruneDegreeOne(edges);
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

const cycleSignedArea2 = (cycle: readonly number[]): number => {
  let area = 0;
  for (let i = 0; i < cycle.length; i += 1) {
    const [ax, az] = fromIntKey(cycle[i]!);
    const [bx, bz] = fromIntKey(cycle[(i + 1) % cycle.length]!);
    area += ax * bz - bx * az;
  }
  return area;
};

const traceFaceLoop = (
  start: number,
  adj: ReadonlyMap<number, number[]>,
  visited: Set<number>,
): number[] => {
  const loop: number[] = [];
  let curr = Math.floor(start / 1024);
  let next = start % 1024;
  for (let steps = 0; steps < 512 && !visited.has(dirKey(curr, next)); steps += 1) {
    visited.add(dirKey(curr, next));
    loop.push(curr);
    const list = adj.get(next);
    const backIdx = list ? list.indexOf(curr) : -1;
    if (!list || backIdx < 0) break;
    curr = next;
    next = list[(backIdx + 1) % list.length]!;
  }
  return loop;
};

const extractArrangementFaces = (edges: ReadonlySet<number>): number[][] => {
  const adj = new Map<number, number[]>();
  const addAdj = (u: number, v: number): void => {
    const list = adj.get(u);
    if (list) list.push(v);
    else adj.set(u, [v]);
  };
  const halfEdges: number[] = [];
  for (const ek of edges) {
    const a = Math.floor(ek / 1024);
    const b = ek % 1024;
    addAdj(a, b);
    addAdj(b, a);
    halfEdges.push(dirKey(a, b), dirKey(b, a));
  }
  for (const [v, list] of adj) {
    const [vx, vz] = fromIntKey(v);
    list.sort((a, b) => {
      const [ax, az] = fromIntKey(a);
      const [bx, bz] = fromIntKey(b);
      return Math.atan2(az - vz, ax - vx) - Math.atan2(bz - vz, bx - vx);
    });
  }
  const visited = new Set<number>();
  const faces: number[][] = [];
  halfEdges.sort((a, b) => a - b);
  for (const start of halfEdges) {
    if (visited.has(start)) continue;
    for (const sub of splitPinchedCycle(traceFaceLoop(start, adj, visited))) {
      if (sub.length < 3 || cycleSignedArea2(sub) >= 0) continue;
      let minIdx = 0;
      for (let i = 1; i < sub.length; i += 1) {
        if (sub[i]! < sub[minIdx]!) minIdx = i;
      }
      faces.push(minIdx === 0 ? sub : [...sub.slice(minIdx), ...sub.slice(0, minIdx)]);
    }
  }
  faces.sort((a, b) => a[0]! - b[0]! || a[1]! - b[1]! || a.length - b.length);
  return faces;
};

const pointEdgeDistSq = (px: number, pz: number, a: Point2d, b: Point2d): number => {
  const dx = b[0] - a[0];
  const dz = b[1] - a[1];
  const len2 = dx * dx + dz * dz;
  const t =
    len2 > 1e-12 ? Math.max(0, Math.min(1, ((px - a[0]) * dx + (pz - a[1]) * dz) / len2)) : 0;
  return (px - a[0] - dx * t) ** 2 + (pz - a[1] - dz * t) ** 2;
};

const pointInRingWithMargin = (px: number, pz: number, ring: readonly Point2d[]): number => {
  let inside = false;
  let minD2 = Infinity;
  for (let i = 0, j = ring.length - 1; i < ring.length; j = i, i += 1) {
    const a = ring[i]!;
    const b = ring[j]!;
    const d2 = pointEdgeDistSq(px, pz, a, b);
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
    const ia = tris[i]!;
    const ib = tris[i + 1]!;
    const ic = tris[i + 2]!;
    const ax = pts[ia * 2]!;
    const az = pts[ia * 2 + 1]!;
    const bx = pts[ib * 2]!;
    const bz = pts[ib * 2 + 1]!;
    const cx = pts[ic * 2]!;
    const cz = pts[ic * 2 + 1]!;
    const area = -intCross(ax, az, bx, bz, cx, cz);
    if (area > bestArea) {
      bestArea = area;
      best = [(ax + bx + cx) / 3, (az + bz + cz) / 3];
    }
  }
  return best;
};

const routeSegmentsToEdges = (
  segs: readonly { a: Point2d; b: Point2d }[],
  verts: ReadonlySet<number>,
): Set<number> => {
  const hotList = [...verts].map((k) => ({ key: k, pt: fromIntKey(k) }));
  const rawEdges = new Set<number>([
    edgeKey(intKey(0, 0), intKey(STREET_SUB, 0)),
    edgeKey(intKey(STREET_SUB, 0), intKey(STREET_SUB, STREET_SUB)),
    edgeKey(intKey(STREET_SUB, STREET_SUB), intKey(0, STREET_SUB)),
    edgeKey(intKey(0, STREET_SUB), intKey(0, 0)),
  ]);
  for (const seg of segs) {
    const dx = seg.b[0] - seg.a[0];
    const dz = seg.b[1] - seg.a[1];
    if (dx * dx + dz * dz < 1e-12) continue;
    const hits: { key: number; t: number }[] = [];
    for (const hot of hotList) {
      const t = segmentHitHotPixelT(seg.a[0], seg.a[1], dx, dz, hot.pt[0], hot.pt[1]);
      if (t !== null) hits.push({ key: hot.key, t });
    }
    hits.sort((a, b) => a.t - b.t || a.key - b.key);
    for (let i = 0; i < hits.length - 1; i += 1) {
      if (hits[i]!.key !== hits[i + 1]!.key) rawEdges.add(edgeKey(hits[i]!.key, hits[i + 1]!.key));
    }
  }
  return rawEdges;
};

const pickFaceOwner = (
  pts: readonly number[],
  localPolys: readonly { entry: PaintedPolygon; ring: Point2d[] }[],
): PaintedPolygon => {
  const [ix, iz] = faceInteriorPoint(pts);
  let bestMargin = -Infinity;
  let bestEntry = localPolys[0]!.entry;
  for (const item of localPolys) {
    const margin = pointInRingWithMargin(ix, iz, item.ring);
    if (margin > bestMargin) {
      bestMargin = margin;
      bestEntry = item.entry;
    }
  }
  return bestEntry;
};

const snapRoundCell = (
  painted: readonly PaintedPolygon[],
  cellX: number,
  cellZ: number,
): { pieces: StreetSectionPiece[]; owners: string[] } => {
  const localPolys = painted.map((entry) => {
    const oriented = orientUpwardRing(entry.poly);
    return {
      entry,
      ring: oriented.map(([wx, wz]): Point2d => [
        (wx - cellX) * STREET_SUB,
        (wz - cellZ) * STREET_SUB,
      ]),
      snapped: oriented.map(([wx, wz]) => snapWorldToLattice(wx, wz, cellX, cellZ)),
    };
  });
  const verts = new Set<number>([
    intKey(0, 0),
    intKey(STREET_SUB, 0),
    intKey(STREET_SUB, STREET_SUB),
    intKey(0, STREET_SUB),
  ]);
  const segs: { a: Point2d; b: Point2d }[] = [];
  for (const item of localPolys) {
    for (const sk of item.snapped) verts.add(sk);
    for (let i = 0; i < item.ring.length; i += 1) {
      segs.push({ a: item.ring[i]!, b: item.ring[(i + 1) % item.ring.length]! });
    }
  }
  for (let i = 0; i < segs.length; i += 1) {
    for (let j = i + 1; j < segs.length; j += 1) {
      const hit = segmentCrossLocal(segs[i]!.a, segs[i]!.b, segs[j]!.a, segs[j]!.b);
      if (hit) {
        verts.add(
          snapWorldToLattice(
            cellX + hit[0] / STREET_SUB,
            cellZ + hit[1] / STREET_SUB,
            cellX,
            cellZ,
          ),
        );
      }
    }
  }
  const faces = extractArrangementFaces(
    normalizePlanarEdges(verts, routeSegmentsToEdges(segs, verts)),
  );
  const pieces: StreetSectionPiece[] = [];
  const owners: string[] = [];
  for (const face of faces) {
    const pts = face.flatMap((k) => fromIntKey(k));
    const entry = pickFaceOwner(pts, localPolys);
    pieces.push({ pts, tile: entry.tile, curbH: entry.curbH, edge: entry.edge });
    owners.push(entry.owner);
  }
  return { pieces, owners };
};

// --- Stage: Obstacles, cell info, corridors & lane bands ---

const collectBuildingObstacles = (
  settlements: readonly WorldCompiledSettlement[],
  halo: StreetBorderWindow,
): BuildingObstacle[] => {
  const obstacles: BuildingObstacle[] = [];
  for (const settlement of settlements) {
    for (const placement of settlement.placements) {
      const halfWidth = placement.footprint[0] * 0.5;
      const halfDepth = placement.footprint[1] * 0.5;
      const boundRadius = Math.hypot(halfWidth, halfDepth) + 0.5;
      const centerX = placement.position[0];
      const centerZ = placement.position[2];
      const bounds: Bounds2d = [
        centerX - boundRadius,
        centerX + boundRadius,
        centerZ - boundRadius,
        centerZ + boundRadius,
      ];
      if (!boundsOverlapWindow(bounds, halo)) continue;
      const rad = (placement.facingDeg * Math.PI) / 180;
      obstacles.push({
        centerX,
        centerZ,
        forwardX: Math.sin(rad),
        forwardZ: Math.cos(rad),
        rightX: Math.cos(rad),
        rightZ: -Math.sin(rad),
        halfWidth,
        halfDepth,
        boundRadius,
      });
    }
  }
  return obstacles;
};

const minObstacleClearance = (
  obstacles: readonly BuildingObstacle[],
  wx: number,
  wz: number,
): number => {
  let best = Infinity;
  for (const obstacle of obstacles) {
    const dx = wx - obstacle.centerX;
    const dz = wz - obstacle.centerZ;
    const localX = Math.abs(dx * obstacle.rightX + dz * obstacle.rightZ) - obstacle.halfWidth;
    const localZ = Math.abs(dx * obstacle.forwardX + dz * obstacle.forwardZ) - obstacle.halfDepth;
    const dist =
      localX <= 0 && localZ <= 0 ? 0 : Math.hypot(Math.max(0, localX), Math.max(0, localZ));
    if (dist < best) best = dist;
  }
  return best;
};

const buildBlockedCells = (
  obstacles: readonly BuildingObstacle[],
  worldBounds: Bounds2d,
  halo: StreetBorderWindow,
): Set<number> => {
  const blocked = new Set<number>();
  const haloBounds: Bounds2d = [
    clampWorldToCell(halo.minX, worldBounds[0], worldBounds[1]),
    clampWorldToCell(halo.maxX, worldBounds[0], worldBounds[1]),
    clampWorldToCell(halo.minZ, worldBounds[2], worldBounds[3]),
    clampWorldToCell(halo.maxZ, worldBounds[2], worldBounds[3]),
  ];
  for (const obs of obstacles) {
    forEachCellInBox(
      obs.centerX - obs.boundRadius,
      obs.centerX + obs.boundRadius,
      obs.centerZ - obs.boundRadius,
      obs.centerZ + obs.boundRadius,
      haloBounds,
      (cellX, cellZ) => {
        const dx = cellX + 0.5 - obs.centerX;
        const dz = cellZ + 0.5 - obs.centerZ;
        const inDepth = Math.abs(dx * obs.forwardX + dz * obs.forwardZ) <= obs.halfDepth + 0.05;
        const inWidth = Math.abs(dx * obs.rightX + dz * obs.rightZ) <= obs.halfWidth + 0.05;
        if (inDepth && inWidth) blocked.add(cellKey(cellX, cellZ));
      },
    );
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
  const wx = cellX + 0.5;
  const wz = cellZ + 0.5;
  const idx = columnGridIndex(surface, wx, wz);
  const topY = columnTopHeight(surface, idx, wx, wz);
  const isWet =
    waterSurface(surface.waterLevel[idx]!, topY, null) >= topY + WATER_FLUSH_OFFSET - 1e-4;
  const isCavePortal = (surface.cavePortalMask[idx]! & 3) !== 0;
  const blocked = isWet || blockedCells.has(cellKey(cellX, cellZ)) || isCavePortal;
  const mask = effectiveRoadMask(surface.roadMask, idx, ROAD_MIN_MASK);
  if (mask < ROAD_MIN_MASK) return { topY, blocked, paved: false, tile: '' };
  const surfaceCode = surface.roadSurface[idx]!;
  const tileOverride = surface.roadTiles?.[idx];
  if (tileOverride?.code === surfaceCode) {
    return { topY, blocked, paved: true, tile: tileOverride.tile };
  }
  const section = roadSurfaceAt(surfaceCode).section;
  const role = mask >= section.coreMin ? section.coreTile : section.edgeTile;
  const tile = 'base' in section ? role : resolveBoundTile(bindings, role);
  return { topY, blocked, paved: true, tile };
};

const miterTangent = (ax: number, az: number, bx: number, bz: number, sign: number): Point2d => {
  const len = Math.hypot(ax + bx, az + bz);
  return len > 1e-4 ? [((ax + bx) / len) * sign, ((az + bz) / len) * sign] : [bx * sign, bz * sign];
};

const buildCorridorSegments = (
  points: readonly (readonly [number, number, number])[],
): CorridorSegment[] => {
  const raw: {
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
    const a = points[i - 1]!;
    const b = points[i]!;
    const len = Math.hypot(b[0] - a[0], b[2] - a[2]);
    if (len < 1e-4) continue;
    raw.push({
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
  return raw.map((seg, i) => {
    const prev = raw[i - 1];
    const next = raw[i + 1];
    return {
      ...seg,
      nx: -seg.tz,
      nz: seg.tx,
      miterStart: prev ? miterTangent(prev.tx, prev.tz, seg.tx, seg.tz, 1) : [seg.tx, seg.tz],
      miterEnd: next ? miterTangent(seg.tx, seg.tz, next.tx, next.tz, -1) : [-seg.tx, -seg.tz],
    };
  });
};

const buildLaneBands = (
  halfWidth: number,
  totalWidth: number,
  lanes: readonly {
    readonly width: number;
    readonly offset: number;
    readonly surface: string;
  }[],
  fallbackTile: string,
): CrossSectionBand[] => {
  if (lanes.length === 0) {
    return [
      {
        lo: -halfWidth,
        hi: halfWidth,
        tile: fallbackTile,
        curbH: 0,
        edge: 'none',
        outer: false,
      },
    ];
  }
  let minEdge = Infinity;
  let maxEdge = -Infinity;
  for (const lane of lanes) {
    minEdge = Math.min(minEdge, lane.offset - lane.width * 0.5);
    maxEdge = Math.max(maxEdge, lane.offset + lane.width * 0.5);
  }
  const mid = (minEdge + maxEdge) * 0.5;
  const scale = maxEdge - minEdge > 1e-6 && totalWidth > 0 ? totalWidth / (maxEdge - minEdge) : 1;
  const bands: CrossSectionBand[] = [];
  for (const lane of lanes) {
    const lo = (lane.offset - mid - lane.width * 0.5) * scale;
    const hi = (lane.offset - mid + lane.width * 0.5) * scale;
    const tile = lane.surface || fallbackTile;
    const prev = bands.at(-1);
    if (prev && prev.tile === tile && Math.abs(prev.hi - lo) < 1e-4) {
      prev.hi = hi;
    } else {
      bands.push({ lo, hi, tile, curbH: 0, edge: 'none', outer: false });
    }
  }
  return bands;
};

const buildCorridorBands = (
  halfWidth: number,
  totalWidth: number,
  lanes: readonly {
    readonly width: number;
    readonly offset: number;
    readonly surface: string;
  }[],
  edge: StreetSectionEdge,
  fallbackTile: string,
): {
  bands: CrossSectionBand[];
  outerBand: CrossSectionBand | null;
  edgeTile: string;
} => {
  const bands = buildLaneBands(halfWidth, totalWidth, lanes, fallbackTile);
  const edgeTile = bands.at(-1)?.tile ?? fallbackTile;
  const isCurbOrGutter = edge.kind === 'curb' || edge.kind === 'gutter';
  if (!isCurbOrGutter && edge.kind !== 'shoulder') {
    return { bands, outerBand: null, edgeTile };
  }
  const isGutter = edge.kind === 'gutter';
  const bandWidth = isCurbOrGutter ? CURB_WIDTH_M : STREET_SECTION_METRICS.shoulderDefaultM;
  const tile = isCurbOrGutter
    ? isGutter
      ? ROAD_MARKINGS.stormDrainGrate.coreTile
      : (edge.surface ?? ROAD_MARKINGS.curbStone.coreTile)
    : (edge.surface ?? ROAD_MARKINGS.sidewalkPaver.coreTile);
  const curbH = isCurbOrGutter
    ? isGutter
      ? 0
      : Math.max(0, edge.height || STREET_SECTION_METRICS.defaultCurbHeightM)
    : 0;
  const edgeClass: BorderEdgeClass = isCurbOrGutter ? (isGutter ? 'none' : 'curb') : 'worn';
  const outerBand: CrossSectionBand = {
    lo: halfWidth,
    hi: halfWidth + bandWidth,
    tile,
    curbH,
    edge: edgeClass,
    outer: true,
  };
  bands.unshift({ ...outerBand, lo: -halfWidth - bandWidth, hi: -halfWidth });
  bands.push(outerBand);
  return { bands, outerBand, edgeTile };
};

const buildCorridor = (
  id: string,
  priority: number,
  returnRadius: number,
  points: readonly (readonly [number, number, number])[],
  width: number,
  lanes: readonly {
    readonly width: number;
    readonly offset: number;
    readonly surface: string;
  }[],
  edge: StreetSectionEdge,
  surfaceCode: number,
  bindings: RoadBindings | undefined,
  window: StreetBorderWindow,
): Corridor | null => {
  const segments = buildCorridorSegments(points);
  if (segments.length === 0) return null;
  const halfWidth = Math.max(0, width * 0.5);
  const fallbackTile = resolveBoundTile(bindings, roadSurfaceAt(surfaceCode).slope.coreTile);
  const { bands, outerBand, edgeTile } = buildCorridorBands(
    halfWidth,
    width,
    lanes,
    edge,
    fallbackTile,
  );
  const hasCurb = edge.kind === 'curb' || edge.kind === 'gutter';
  const outerWidth = outerBand ? outerBand.hi : halfWidth;
  const bounds = bounds2dFromPoints(
    segments.flatMap((seg): Point2d[] => [
      [seg.ax, seg.az],
      [seg.bx, seg.bz],
    ]),
  );
  if (!boundsOverlapWindow(bounds, window, outerWidth + 1.5)) return null;
  return {
    id,
    priority,
    halfWidth,
    outerWidth,
    hasCurb,
    returnRadius,
    edgeTile,
    outerBand,
    bands,
    tiles: new Set(bands.map((band) => band.tile)),
    drainStations: hasCurb ? resolveDrainStationsFromPoints(points) : [],
    segments,
    bounds,
    endCaps: [[], []],
  };
};

const addRoadCorridor = (
  road: WorldCompiledRoad,
  bindings: RoadBindings | undefined,
  window: StreetBorderWindow,
  out: Corridor[],
): void => {
  if (road.routeKind === 'ferry' || road.points.length < 2) return;
  const profileEdge = road.profile?.edge;
  const edge: StreetSectionEdge = profileEdge
    ? {
        kind: profileEdge.kind,
        height: profileEdge.height,
        ...(profileEdge.surface ? { surface: profileEdge.surface } : {}),
      }
    : { kind: 'none', height: 0 };
  const surfaceCode = road.profile ? road.profile.code : surfaceIndexOf(road.surface);
  const corridor = buildCorridor(
    `road:${road.name}`,
    300,
    STREET_SECTION_METRICS.cornerReturnRoadM,
    road.points,
    road.width,
    road.profile?.lanes ?? [],
    edge,
    surfaceCode,
    bindings,
    window,
  );
  if (corridor) out.push(corridor);
};

const addSettlementCorridors = (
  settlement: WorldCompiledSettlement,
  bindings: RoadBindings | undefined,
  window: StreetBorderWindow,
  out: Corridor[],
): void => {
  const village = settlement.village;
  if (!village?.theme) return;
  for (const lane of village.lanes) {
    if (lane.points.length < 2 || lane.isStepped) continue;
    const section = streetSection(village.theme, lane);
    const edge: StreetSectionEdge = lane.targetAlias
      ? {
          kind: village.theme.features.sidewalks ? 'shoulder' : 'none',
          height: 0,
        }
      : section.edge;
    const priority = lane.targetAlias ? 120 : lane.rank === 'avenue' ? 200 : 150;
    const returnRadius = lane.targetAlias
      ? STREET_SECTION_METRICS.cornerReturnAlleyM
      : lane.rank === 'avenue'
        ? STREET_SECTION_METRICS.cornerReturnAvenueM
        : STREET_SECTION_METRICS.cornerReturnLaneM;
    const corridor = buildCorridor(
      `lane:${settlement.name}:${lane.id}`,
      priority,
      returnRadius,
      lane.points,
      lane.width,
      section.lanes,
      edge,
      section.code,
      bindings,
      window,
    );
    if (corridor) out.push(corridor);
  }
};

const collectCorridors = (
  roads: readonly WorldCompiledRoad[],
  settlements: readonly WorldCompiledSettlement[],
  bindings: RoadBindings | undefined,
  window: StreetBorderWindow,
): Corridor[] => {
  const corridors: Corridor[] = [];
  for (const road of roads) addRoadCorridor(road, bindings, window, corridors);
  for (const settlement of settlements) {
    addSettlementCorridors(settlement, bindings, window, corridors);
  }
  return corridors.sort((a, b) => b.priority - a.priority || compareText(a.id, b.id));
};

// --- Stage: Metric corner returns & rounded dead-end caps ---

const straightRunLength = (
  segments: readonly CorridorSegment[],
  startIndex: number,
  direction: 1 | -1,
): number => {
  const baseSeg = segments[startIndex]!;
  let total = 0;
  for (let i = startIndex; i >= 0 && i < segments.length; i += direction) {
    const seg = segments[i]!;
    if (i !== startIndex && seg.tx * baseSeg.tx + seg.tz * baseSeg.tz < 0.96) break;
    total += seg.len;
  }
  return total;
};

const distanceToCorridorInterior = (corridor: Corridor, wx: number, wz: number): number => {
  let best = Infinity;
  for (const seg of corridor.segments) {
    const proj = ((wx - seg.ax) * seg.tx + (wz - seg.az) * seg.tz) / seg.len;
    const clampedT = Math.max(0, Math.min(1, proj));
    const footX = seg.ax + seg.tx * clampedT * seg.len;
    const footZ = seg.az + seg.tz * clampedT * seg.len;
    const dist = Math.hypot(wx - footX, wz - footZ) - corridor.halfWidth;
    if (dist < best) best = dist;
  }
  return best;
};

const buildArcChords = (
  centerX: number,
  centerZ: number,
  radius: number,
  startAngle: number,
  sweepAngle: number,
): HalfPlaneChord[] => {
  const chords: HalfPlaneChord[] = [];
  for (let i = 0; i < ARC_SEGMENTS; i += 1) {
    const angle0 = startAngle + (sweepAngle * i) / ARC_SEGMENTS;
    const angle1 = startAngle + (sweepAngle * (i + 1)) / ARC_SEGMENTS;
    const x0 = centerX + Math.cos(angle0) * radius;
    const z0 = centerZ + Math.sin(angle0) * radius;
    const x1 = centerX + Math.cos(angle1) * radius;
    const z1 = centerZ + Math.sin(angle1) * radius;
    const edgeLen = Math.hypot(x1 - x0, z1 - z0);
    if (edgeLen < 1e-6) continue;
    let nx = -(z1 - z0) / edgeLen;
    let nz = (x1 - x0) / edgeLen;
    if (nx * (x0 - centerX) + nz * (z0 - centerZ) < 0) {
      nx = -nx;
      nz = -nz;
    }
    chords.push({ nx, nz, lim: x0 * nx + z0 * nz });
  }
  return chords;
};

const buildDeadEndCap = (
  corridor: Corridor,
  atStart: boolean,
  otherCorridors: readonly Corridor[],
  obstacles: readonly BuildingObstacle[],
): HalfPlaneChord[][] => {
  const seg = atStart ? corridor.segments[0]! : corridor.segments.at(-1)!;
  const endX = atStart ? seg.ax : seg.bx;
  const endZ = atStart ? seg.az : seg.bz;
  if (otherCorridors.some((other) => distanceToCorridorInterior(other, endX, endZ) <= 0.15)) {
    return [];
  }
  const forwardX = atStart ? -seg.tx : seg.tx;
  const forwardZ = atStart ? -seg.tz : seg.tz;
  const runLimit = straightRunLength(
    corridor.segments,
    atStart ? 0 : corridor.segments.length - 1,
    atStart ? 1 : -1,
  );
  const clearanceLimit = Math.max(0, minObstacleClearance(obstacles, endX, endZ) - 0.1);
  const radius = Math.min(corridor.returnRadius, corridor.halfWidth, runLimit, clearanceLimit);
  if (radius < STREET_SECTION_METRICS.cornerReturnMinM) return [];
  const startAngle = Math.atan2(forwardZ, forwardX);
  return ([-1, 1] as const).map((side) => {
    const centerX = endX - forwardX * radius + seg.nx * side * (corridor.halfWidth - radius);
    const centerZ = endZ - forwardZ * radius + seg.nz * side * (corridor.halfWidth - radius);
    const targetAngle = Math.atan2(seg.nz * side, seg.nx * side);
    return buildArcChords(
      centerX,
      centerZ,
      radius,
      startAngle,
      wrapSignedAngle(startAngle, targetAngle),
    );
  });
};

const buildCornerFillet = (
  id: string,
  corridorA: Corridor,
  corridorB: Corridor,
  indexA: number,
  indexB: number,
  quadrantMask: number,
  obstacles: readonly BuildingObstacle[],
): CornerFillet | null => {
  const segA = corridorA.segments[indexA]!;
  const segB = corridorB.segments[indexB]!;
  const sideA = quadrantMask & 1 ? 1 : -1;
  const sideB = quadrantMask & 2 ? 1 : -1;
  const dirA = quadrantMask & 4 ? 1 : -1;
  const dirB = quadrantMask & 8 ? 1 : -1;
  const [uAx, uAz] = [segA.tx * dirA, segA.tz * dirA];
  const [uBx, uBz] = [segB.tx * dirB, segB.tz * dirB];
  const [nAx, nAz] = [segA.nx * sideA, segA.nz * sideA];
  const [nBx, nBz] = [segB.nx * sideB, segB.nz * sideB];
  const det = uAx * uBz - uAz * uBx;
  if (uAx * nBx + uAz * nBz <= 0.1 || uBx * nAx + uBz * nAz <= 0.1 || Math.abs(det) < 0.15) {
    return null;
  }
  const pAx = segA.ax + nAx * corridorA.halfWidth;
  const pAz = segA.az + nAz * corridorA.halfWidth;
  const pBx = segB.ax + nBx * corridorB.halfWidth;
  const pBz = segB.az + nBz * corridorB.halfWidth;
  const tStart = ((pBx - pAx) * uBz - (pBz - pAz) * uBx) / det;
  const cornerX = pAx + tStart * uAx;
  const cornerZ = pAz + tStart * uAz;
  const avail = (seg: CorridorSegment, idx: number, ux: number, uz: number, dir: 1 | -1) => {
    const endX = dir === 1 ? seg.bx : seg.ax;
    const endZ = dir === 1 ? seg.bz : seg.az;
    const straight = Math.max(
      0,
      straightRunLength(idx === indexA ? corridorA.segments : corridorB.segments, idx, dir) -
        seg.len,
    );
    return Math.max(0, (endX - cornerX) * ux + (endZ - cornerZ) * uz) + straight;
  };
  const halfAngle = Math.acos(Math.max(-0.99, Math.min(0.99, uAx * uBx + uAz * uBz))) * 0.5;
  const tanHalf = Math.tan(halfAngle);
  const availA = avail(segA, indexA, uAx, uAz, dirA);
  const availB = avail(segB, indexB, uBx, uBz, dirB);
  const maxByRun =
    Math.min(Math.min(corridorA.returnRadius, corridorB.returnRadius) / tanHalf, availA, availB) *
    tanHalf;
  const radius = Math.min(
    maxByRun,
    Math.max(0, minObstacleClearance(obstacles, cornerX, cornerZ) - 0.1),
  );
  const bisectorLen = Math.hypot(uAx + uBx, uAz + uBz);
  if (radius < STREET_SECTION_METRICS.cornerReturnMinM || bisectorLen < 1e-4) return null;
  const tangentLen = radius / tanHalf;
  const centerDist = radius / Math.sin(halfAngle);
  const centerX = cornerX + ((uAx + uBx) / bisectorLen) * centerDist;
  const centerZ = cornerZ + ((uAz + uBz) / bisectorLen) * centerDist;
  const startAngle = Math.atan2(
    cornerZ + uAz * tangentLen - centerZ,
    cornerX + uAx * tangentLen - centerX,
  );
  const endAngle = Math.atan2(
    cornerZ + uBz * tangentLen - centerZ,
    cornerX + uBx * tangentLen - centerX,
  );
  const sweepAngle = wrapSignedAngle(startAngle, endAngle);
  const outerBand = corridorA.outerBand ?? corridorB.outerBand;
  const outerRadius = outerBand
    ? Math.max(0.05, radius - (outerBand.hi - Math.max(corridorA.halfWidth, corridorB.halfWidth)))
    : 0;
  const bounds = createEmptyBounds2d();
  const arcPt = (angle: number, r: number): Point2d => {
    const pt: Point2d = [centerX + Math.cos(angle) * r, centerZ + Math.sin(angle) * r];
    expandBounds2d(bounds, pt[0], pt[1]);
    return pt;
  };
  expandBounds2d(bounds, cornerX, cornerZ);
  const innerPolys: Point2d[][] = [];
  const outerPolys: Point2d[][] = [];
  for (let i = 0; i < ARC_SEGMENTS; i += 1) {
    const a0 = startAngle + (sweepAngle * i) / ARC_SEGMENTS;
    const a1 = startAngle + (sweepAngle * (i + 1)) / ARC_SEGMENTS;
    const [in0, in1] = [arcPt(a0, radius), arcPt(a1, radius)];
    innerPolys.push([[cornerX, cornerZ], in0, in1]);
    if (outerRadius > 0 && outerBand) {
      outerPolys.push([in0, arcPt(a0, outerRadius), arcPt(a1, outerRadius), in1]);
    }
  }
  return {
    id,
    priority: Math.max(corridorA.priority, corridorB.priority),
    bounds,
    innerPolys,
    innerTile: corridorA.priority >= corridorB.priority ? corridorA.edgeTile : corridorB.edgeTile,
    outerPolys,
    outerBand,
  };
};

const segmentsIntersect = (segA: CorridorSegment, segB: CorridorSegment): boolean => {
  const det = segA.tx * segB.tz - segA.tz * segB.tx;
  if (Math.abs(det) < 0.15) return false;
  const dx = segB.ax - segA.ax;
  const dz = segB.az - segA.az;
  const paramA = (dx * segB.tz - dz * segB.tx) / det;
  const paramB = (dx * segA.tz - dz * segA.tx) / det;
  return (
    paramA >= -0.15 && paramA <= segA.len + 0.15 && paramB >= -0.15 && paramB <= segB.len + 0.15
  );
};

const addPairFillets = (
  corridorA: Corridor,
  corridorB: Corridor,
  obstacles: readonly BuildingObstacle[],
  window: StreetBorderWindow,
  out: CornerFillet[],
): void => {
  const pad = Math.max(corridorA.outerWidth, corridorB.outerWidth) + 0.5;
  const windowB: StreetBorderWindow = {
    minX: corridorB.bounds[0],
    maxX: corridorB.bounds[1],
    minZ: corridorB.bounds[2],
    maxZ: corridorB.bounds[3],
  };
  if (!boundsOverlapWindow(corridorA.bounds, windowB, pad)) return;
  for (let iA = 0; iA < corridorA.segments.length; iA += 1) {
    for (let iB = 0; iB < corridorB.segments.length; iB += 1) {
      if (!segmentsIntersect(corridorA.segments[iA]!, corridorB.segments[iB]!)) continue;
      for (let mask = 0; mask < 16; mask += 1) {
        const id = `ret:${corridorA.id}+${corridorB.id}:${iA}:${iB}:${mask}`;
        const fillet = buildCornerFillet(id, corridorA, corridorB, iA, iB, mask, obstacles);
        if (fillet && boundsOverlapWindow(fillet.bounds, window, 0.5)) out.push(fillet);
      }
    }
  }
};

const collectCornerFillets = (
  corridors: readonly Corridor[],
  obstacles: readonly BuildingObstacle[],
  window: StreetBorderWindow,
): CornerFillet[] => {
  const fillets: CornerFillet[] = [];
  for (let i = 0; i < corridors.length; i += 1) {
    for (let j = i + 1; j < corridors.length; j += 1) {
      addPairFillets(corridors[i]!, corridors[j]!, obstacles, window, fillets);
    }
  }
  return fillets.sort((a, b) => b.priority - a.priority || compareText(a.id, b.id));
};

// --- Stage: Multi-corridor non-overlapping cell partitioning & plaza clipping ---

const paintPolygonInto = (
  remaining: Point2d[][],
  painted: PaintedPolygon[],
  poly: readonly Point2d[],
  tile: string,
  curbH: number,
  edge: BorderEdgeClass,
  owner: string,
): Point2d[][] => {
  const nextRemaining: Point2d[][] = [];
  for (const subject of remaining) {
    const result = subtractConvexPolygon(subject, poly);
    if (result.inside.length > 0) {
      painted.push({ poly: result.inside, tile, curbH, edge, owner });
    }
    for (const part of result.remainder) nextRemaining.push(part);
  }
  return nextRemaining;
};

const splitBandByDrains = (
  corridor: Corridor,
  seg: CorridorSegment,
  bandPoly: readonly Point2d[],
): { poly: Point2d[]; isDrain: boolean }[] => {
  if (corridor.drainStations.length === 0) return [{ poly: [...bandPoly], isDrain: false }];
  let minStation = Infinity;
  let maxStation = -Infinity;
  for (const [x, z] of bandPoly) {
    const station = seg.along0 + (x - seg.ax) * seg.tx + (z - seg.az) * seg.tz;
    if (station < minStation) minStation = station;
    if (station > maxStation) maxStation = station;
  }
  const halfInlet = STREET_SECTION_METRICS.drainInletHalfLenM;
  const activeDrains = corridor.drainStations.filter(
    (d) => d + halfInlet > minStation + 1e-4 && d - halfInlet < maxStation - 1e-4,
  );
  if (activeDrains.length === 0) return [{ poly: [...bandPoly], isDrain: false }];
  const originStation = seg.ax * seg.tx + seg.az * seg.tz - seg.along0;
  const parts: { poly: Point2d[]; isDrain: boolean }[] = [];
  let rest: Point2d[][] = [[...bandPoly]];
  for (const drainStation of activeDrains) {
    const nextRest: Point2d[][] = [];
    for (const poly of rest) {
      const [afterLow, beforeLow] = splitPolygonByHalfPlane(
        poly,
        -seg.tx,
        -seg.tz,
        -(originStation + drainStation - halfInlet),
      );
      if (beforeLow.length > 0) parts.push({ poly: beforeLow, isDrain: false });
      const [drainMid, afterHigh] = afterLow.length
        ? splitPolygonByHalfPlane(
            afterLow,
            seg.tx,
            seg.tz,
            originStation + drainStation + halfInlet,
          )
        : [[], []];
      if (drainMid.length > 0) parts.push({ poly: drainMid, isDrain: true });
      if (afterHigh.length > 0) nextRest.push(afterHigh);
    }
    rest = nextRest;
  }
  for (const poly of rest) parts.push({ poly, isDrain: false });
  return parts;
};

const paintBand = (
  corridor: Corridor,
  seg: CorridorSegment,
  clippedCell: readonly Point2d[],
  centerOffset: number,
  band: CrossSectionBand,
  remaining: Point2d[][],
  painted: PaintedPolygon[],
): Point2d[][] => {
  const bandMinClipped = clipPolygonByHalfPlane(
    clippedCell,
    -seg.nx,
    -seg.nz,
    -(centerOffset + band.lo),
  );
  const bandPoly = clipPolygonByHalfPlane(bandMinClipped, seg.nx, seg.nz, centerOffset + band.hi);
  if (bandPoly.length === 0) return remaining;
  if (band.curbH <= 0) {
    return paintPolygonInto(remaining, painted, bandPoly, band.tile, 0, band.edge, corridor.id);
  }
  let current = remaining;
  for (const part of splitBandByDrains(corridor, seg, bandPoly)) {
    current = paintPolygonInto(
      current,
      painted,
      part.poly,
      part.isDrain ? ROAD_MARKINGS.stormDrainGrate.coreTile : band.tile,
      part.isDrain ? 0 : band.curbH,
      part.isDrain ? 'none' : band.edge,
      corridor.id,
    );
  }
  return current;
};

const paintSegment = (
  cellBox: readonly Point2d[],
  corridor: Corridor,
  segmentIndex: number,
  outerPass: boolean,
  remaining: Point2d[][],
  painted: PaintedPolygon[],
): Point2d[][] => {
  const seg = corridor.segments[segmentIndex]!;
  const pad = corridor.outerWidth + 1.5;
  const originX = cellBox[0]![0];
  const originZ = cellBox[0]![1];
  if (
    originX + 1 < Math.min(seg.ax, seg.bx) - pad ||
    originX > Math.max(seg.ax, seg.bx) + pad ||
    originZ + 1 < Math.min(seg.az, seg.bz) - pad ||
    originZ > Math.max(seg.az, seg.bz) + pad
  ) {
    return remaining;
  }
  const startLimit = -(seg.ax * seg.miterStart[0] + seg.az * seg.miterStart[1]);
  const endLimit = -(seg.bx * seg.miterEnd[0] + seg.bz * seg.miterEnd[1]);
  let clipped = clipPolygonByHalfPlane(cellBox, -seg.miterStart[0], -seg.miterStart[1], startLimit);
  clipped = clipPolygonByHalfPlane(clipped, -seg.miterEnd[0], -seg.miterEnd[1], endLimit);
  const caps = [
    ...(segmentIndex === 0 ? corridor.endCaps[0] : []),
    ...(segmentIndex === corridor.segments.length - 1 ? corridor.endCaps[1] : []),
  ];
  for (const cap of caps) {
    for (const chord of cap) {
      clipped = clipPolygonByHalfPlane(clipped, chord.nx, chord.nz, chord.lim);
    }
  }
  let current = remaining;
  if (clipped.length > 0) {
    const centerOffset = seg.ax * seg.nx + seg.az * seg.nz;
    for (const band of corridor.bands) {
      if (band.outer === outerPass && current.length > 0) {
        current = paintBand(corridor, seg, clipped, centerOffset, band, current, painted);
      }
    }
  }
  return current;
};

const paintLayerPass = (
  cellBox: readonly Point2d[],
  corridors: readonly Corridor[],
  fillets: readonly CornerFillet[],
  outerPass: boolean,
  remaining: Point2d[][],
  painted: PaintedPolygon[],
): Point2d[][] => {
  let current = remaining;
  for (const corridor of corridors) {
    for (let si = 0; si < corridor.segments.length && current.length > 0; si += 1) {
      current = paintSegment(cellBox, corridor, si, outerPass, current, painted);
    }
  }
  for (const fillet of fillets) {
    const isOuter = outerPass && fillet.outerBand !== null;
    const polys = isOuter ? fillet.outerPolys : !outerPass ? fillet.innerPolys : [];
    const tile = isOuter ? fillet.outerBand!.tile : fillet.innerTile;
    const curbH = isOuter ? fillet.outerBand!.curbH : 0;
    const edge: BorderEdgeClass = isOuter ? fillet.outerBand!.edge : 'none';
    for (const poly of polys) {
      if (current.length > 0) {
        current = paintPolygonInto(current, painted, poly, tile, curbH, edge, fillet.id);
      }
    }
  }
  return current;
};

const clipAgainstPlaza = (
  polys: readonly Point2d[][],
  plaza: PlazaCircle,
  tile: string,
): { inside: PaintedPolygon[]; outside: Point2d[][] } => {
  const inside: PaintedPolygon[] = [];
  const outside: Point2d[][] = [];
  const owner = `plaza:${plaza.centerX},${plaza.centerZ}`;
  for (const poly of polys) {
    const distances = poly.map(
      ([x, z]) => Math.hypot(x - plaza.centerX, z - plaza.centerZ) - plaza.radius,
    );
    const insideCount = distances.filter((d) => d <= 0).length;
    if (insideCount === poly.length) {
      inside.push({ poly, tile, curbH: 0, edge: plaza.edge, owner });
      continue;
    }
    if (insideCount === 0) {
      outside.push(poly);
      continue;
    }
    const inPart: Point2d[] = [];
    const outPart: Point2d[] = [];
    for (let i = 0; i < poly.length; i += 1) {
      const a = poly[i]!;
      const b = poly[(i + 1) % poly.length]!;
      const distA = distances[i]!;
      const distB = distances[(i + 1) % poly.length]!;
      if (distA <= 0) inPart.push(a);
      else outPart.push(a);
      if (distA <= 0 !== distB <= 0) {
        const t = distA / (distA - distB);
        const cut: Point2d = [a[0] + (b[0] - a[0]) * t, a[1] + (b[1] - a[1]) * t];
        inPart.push(cut);
        outPart.push(cut);
      }
    }
    if (keepValidPolygon(inPart).length > 0) {
      inside.push({ poly: inPart, tile, curbH: 0, edge: plaza.edge, owner });
    }
    if (keepValidPolygon(outPart).length > 0) {
      outside.push(outPart);
    }
  }
  return { inside, outside };
};

const cutRemainingByPlazas = (
  remaining: Point2d[][],
  plazas: readonly PlazaCircle[],
  centerX: number,
  centerZ: number,
  tile: string,
  painted: PaintedPolygon[],
): { remaining: Point2d[][]; changed: boolean } => {
  let current = remaining;
  let changed = false;
  for (const plaza of plazas) {
    if (
      Math.abs(Math.hypot(centerX - plaza.centerX, centerZ - plaza.centerZ) - plaza.radius) > 1.5
    ) {
      continue;
    }
    const cut = clipAgainstPlaza(current, plaza, tile);
    if (cut.inside.length > 0 && cut.outside.length > 0) {
      changed = true;
      painted.push(...cut.inside);
      current = cut.outside;
    }
  }
  return { remaining: current, changed };
};

const resolveCell = (
  cellX: number,
  cellZ: number,
  info: CellInfo,
  activeCorridors: Corridor[],
  fillets: readonly CornerFillet[],
  plazas: readonly PlazaCircle[],
): PendingCell | null => {
  const centerX = cellX + 0.5;
  const centerZ = cellZ + 0.5;
  const rawTile = info.paved ? info.tile : '';
  const cellBox: Point2d[] = [
    [cellX, cellZ],
    [cellX + 1, cellZ],
    [cellX + 1, cellZ + 1],
    [cellX, cellZ + 1],
  ];
  const painted: PaintedPolygon[] = [];
  const afterInner = paintLayerPass(cellBox, activeCorridors, fillets, false, [cellBox], painted);
  const remainingAfterCorridors = paintLayerPass(
    cellBox,
    activeCorridors,
    fillets,
    true,
    afterInner,
    painted,
  );
  const hasCorridorPaint = painted.length > 0;
  const nearPlaza = plazas.some(
    (p) => Math.hypot(centerX - p.centerX, centerZ - p.centerZ) <= p.radius + 1.5,
  );
  const backgroundTile =
    info.paved && !nearPlaza && activeCorridors.some((c) => c.tiles.has(info.tile)) ? '' : rawTile;
  const plazaResult =
    remainingAfterCorridors.length > 0 && info.paved
      ? cutRemainingByPlazas(remainingAfterCorridors, plazas, centerX, centerZ, info.tile, painted)
      : { remaining: remainingAfterCorridors, changed: false };
  for (const poly of plazaResult.remaining) {
    painted.push({
      poly,
      tile: backgroundTile,
      curbH: 0,
      edge: 'none',
      owner: backgroundTile ? `raw:${backgroundTile}` : 'turf',
    });
  }
  if (
    (!hasCorridorPaint && !plazaResult.changed && backgroundTile === rawTile) ||
    painted.every((poly) => poly.curbH === 0 && poly.tile === rawTile)
  ) {
    return null;
  }
  const { pieces, owners } = snapRoundCell(painted, cellX, cellZ);
  if (pieces.length === 0 || pieces.every((piece) => piece.curbH === 0 && piece.tile === rawTile)) {
    return null;
  }
  const flatTile =
    painted.find((poly) => poly.curbH === 0 && poly.tile)?.tile ??
    ROAD_MARKINGS.sidewalkPaver.coreTile;
  return { flatTile, rawTile, pieces, owners };
};

// --- Stage: Connected short & isolated curb sliver pruning ---

const collectCurbComponents = (
  pending: ReadonlyMap<number, PendingCell>,
): CurbComponentNode[][] => {
  const nodes: CurbComponentNode[] = [];
  for (const [key, entry] of pending) {
    const [cellX, cellZ] = decodeCellKey(key);
    for (let pieceIndex = 0; pieceIndex < entry.pieces.length; pieceIndex += 1) {
      const piece = entry.pieces[pieceIndex]!;
      if (piece.curbH <= 0) continue;
      const latticeVerts: Point2d[] = [];
      for (let v = 0; v < piece.pts.length / 2; v += 1) {
        latticeVerts.push([
          cellX * STREET_SUB + piece.pts[2 * v]!,
          cellZ * STREET_SUB + piece.pts[2 * v + 1]!,
        ]);
      }
      nodes.push({ key, pieceIndex, latticeVerts, flatTile: entry.flatTile });
    }
  }
  const parents = nodes.map((_, i) => i);
  const findRoot = (index: number): number => {
    if (parents[index] === index) return index;
    const root = findRoot(parents[index]!);
    parents[index] = root;
    return root;
  };
  const ownerByVertex = new Map<string, number>();
  for (let i = 0; i < nodes.length; i += 1) {
    for (const [vx, vz] of nodes[i]!.latticeVerts) {
      const vertexKey = `${vx},${vz}`;
      const previous = ownerByVertex.get(vertexKey);
      if (previous !== undefined) parents[findRoot(i)] = findRoot(previous);
      else ownerByVertex.set(vertexKey, i);
    }
  }
  const components = new Map<number, CurbComponentNode[]>();
  for (let i = 0; i < nodes.length; i += 1) {
    const root = findRoot(i);
    const group = components.get(root);
    if (group) group.push(nodes[i]!);
    else components.set(root, [nodes[i]!]);
  }
  return [...components.values()];
};

const curbComponentMetrics = (
  component: readonly CurbComponentNode[],
  pending: ReadonlyMap<number, PendingCell>,
): { spanM: number; touchesVerge: boolean } => {
  const bounds = createEmptyBounds2d();
  let touchesVerge = false;
  for (const node of component) {
    for (const [vx, vz] of node.latticeVerts) expandBounds2d(bounds, vx, vz);
    if (!touchesVerge && pending.get(node.key)!.pieces.some((piece) => piece.tile === '')) {
      touchesVerge = true;
    }
  }
  return {
    spanM: Math.hypot(bounds[1] - bounds[0], bounds[3] - bounds[2]) / STREET_SUB,
    touchesVerge,
  };
};

const pruneShortCurbs = (pending: Map<number, PendingCell>): void => {
  for (const component of collectCurbComponents(pending)) {
    const { spanM, touchesVerge } = curbComponentMetrics(component, pending);
    if (
      spanM >= CURB_WIDTH_M &&
      (touchesVerge || spanM >= STREET_SECTION_METRICS.curbMinIsolatedSpanM)
    ) {
      continue;
    }
    for (const node of component) {
      const cell = pending.get(node.key)!;
      cell.pieces[node.pieceIndex] = {
        pts: cell.pieces[node.pieceIndex]!.pts,
        tile: node.flatTile,
        curbH: 0,
        edge: 'none',
      };
    }
  }
};

// --- Stage: Corner chamfering for unowned 1- or 3-paved voxel corners ---

const CHAMFER_CORNERS: readonly {
  nx: number;
  nz: number;
  lim: number;
  tri: Point2d[];
}[] = [
  [0, 0, -1, -1, -CHAMFER_SIZE_M],
  [1, 0, 1, -1, 1 - CHAMFER_SIZE_M],
  [1, 1, 1, 1, 2 - CHAMFER_SIZE_M],
  [0, 1, -1, 1, 1 - CHAMFER_SIZE_M],
].map(([cx, cz, nx, nz, lim]) => ({
  nx: nx!,
  nz: nz!,
  lim: lim!,
  tri: [
    [cx!, cz!],
    [cx === 0 ? CHAMFER_SIZE_M : 1 - CHAMFER_SIZE_M, cz!],
    [cx!, cz === 0 ? CHAMFER_SIZE_M : 1 - CHAMFER_SIZE_M],
  ],
}));

const evaluateChamferVertex = (
  vertexX: number,
  vertexZ: number,
  infoOf: (cellX: number, cellZ: number) => CellInfo,
  ownedCells: ReadonlySet<number>,
  chamfersByCell: Map<number, [number, string][]>,
): void => {
  const quad = [
    { x: vertexX - 1, z: vertexZ - 1, corner: 2 },
    { x: vertexX, z: vertexZ - 1, corner: 3 },
    { x: vertexX, z: vertexZ, corner: 0 },
    { x: vertexX - 1, z: vertexZ, corner: 1 },
  ];
  if (quad.some((entry) => ownedCells.has(cellKey(entry.x, entry.z)))) return;
  const infos = quad.map((entry) => infoOf(entry.x, entry.z));
  const pavedCount = infos.filter((info) => info.paved).length;
  const refTopY = infos[0]!.topY;
  if (infos.some((info) => info.blocked || info.topY !== refTopY)) return;
  if (pavedCount !== 1 && pavedCount !== 3) return;
  const minorityIndex = infos.findIndex((info) => (pavedCount === 1 ? info.paved : !info.paved));
  const target = quad[minorityIndex]!;
  const targetKey = cellKey(target.x, target.z);
  const fillTile = pavedCount === 1 ? '' : infos[(minorityIndex + 1) % 4]!.tile;
  const list = chamfersByCell.get(targetKey);
  if (list) list.push([target.corner, fillTile]);
  else chamfersByCell.set(targetKey, [[target.corner, fillTile]]);
};

const emitChamferCell = (
  tile: string,
  corners: readonly [number, string][],
): StreetSectionPiece[] | null => {
  let poly: Point2d[] = [
    [0, 0],
    [1, 0],
    [1, 1],
    [0, 1],
  ];
  const painted: PaintedPolygon[] = [];
  for (const [cornerIndex, fillTile] of corners) {
    const def = CHAMFER_CORNERS[cornerIndex]!;
    poly = clipPolygonByHalfPlane(poly, def.nx, def.nz, def.lim);
    painted.push({
      poly: def.tri,
      tile: fillTile,
      curbH: 0,
      edge: 'worn',
      owner: 'chamfer',
    });
  }
  if (poly.length >= 3) {
    painted.unshift({ poly, tile, curbH: 0, edge: 'worn', owner: 'chamfer' });
  }
  const { pieces } = snapRoundCell(painted, 0, 0);
  return pieces.length >= 2 ? pieces : null;
};

const resolveChamfers = (
  syncBounds: Bounds2d,
  worldBounds: Bounds2d,
  infoOf: (cellX: number, cellZ: number) => CellInfo,
  ownedCells: ReadonlySet<number>,
  pending: Map<number, PendingCell>,
): void => {
  const chamfersByCell = new Map<number, [number, string][]>();
  const seenVertices = new Set<number>();
  const offsets: readonly (readonly [number, number])[] = [
    [0, 0],
    [1, 0],
    [0, 1],
    [1, 1],
  ];
  forEachCellInBox(
    Math.max(worldBounds[0] + 1, syncBounds[0] - 1),
    Math.min(worldBounds[1] - 1, syncBounds[1] + 1),
    Math.max(worldBounds[2] + 1, syncBounds[2] - 1),
    Math.min(worldBounds[3] - 1, syncBounds[3] + 1),
    worldBounds,
    (cellX, cellZ) => {
      if (!infoOf(cellX, cellZ).paved) return;
      for (const [dx, dz] of offsets) {
        const vx = cellX + dx;
        const vz = cellZ + dz;
        const vKey = cellKey(vx, vz);
        if (
          vx > worldBounds[0] &&
          vz > worldBounds[2] &&
          vx <= worldBounds[1] &&
          vz <= worldBounds[3] &&
          !seenVertices.has(vKey)
        ) {
          seenVertices.add(vKey);
          evaluateChamferVertex(vx, vz, infoOf, ownedCells, chamfersByCell);
        }
      }
    },
  );
  for (const [key, corners] of chamfersByCell) {
    const [cellX, cellZ] = decodeCellKey(key);
    const outsideBounds =
      cellX < syncBounds[0] ||
      cellX > syncBounds[1] ||
      cellZ < syncBounds[2] ||
      cellZ > syncBounds[3];
    if (outsideBounds || ownedCells.has(key) || pending.has(key)) continue;
    const rawTile = infoOf(cellX, cellZ).tile;
    const pieces = emitChamferCell(rawTile, corners);
    if (!pieces) continue;
    pending.set(key, {
      flatTile: rawTile,
      rawTile,
      pieces,
      owners: pieces.map(() => 'chamfer'),
    });
  }
};

// --- Stage: Candidate cell gathering, plaza lookup & solver entrypoint ---

const gatherCandidateCells = (
  corridors: readonly Corridor[],
  fillets: readonly CornerFillet[],
  plazas: readonly PlazaCircle[],
  haloBounds: Bounds2d,
): Map<number, CellCandidates> => {
  const candidates = new Map<number, CellCandidates>();
  const ensureCell = (cellX: number, cellZ: number): CellCandidates => {
    const key = cellKey(cellX, cellZ);
    const existing = candidates.get(key);
    if (existing) return existing;
    const created: CellCandidates = { corridors: [], fillets: [] };
    candidates.set(key, created);
    return created;
  };
  for (const corridor of corridors) {
    const pad = corridor.outerWidth + 1.5;
    for (const seg of corridor.segments) {
      forEachCellInBox(
        Math.min(seg.ax, seg.bx) - pad,
        Math.max(seg.ax, seg.bx) + pad,
        Math.min(seg.az, seg.bz) - pad,
        Math.max(seg.az, seg.bz) + pad,
        haloBounds,
        (cellX, cellZ) => {
          const entry = ensureCell(cellX, cellZ);
          if (entry.corridors.at(-1) !== corridor) entry.corridors.push(corridor);
        },
      );
    }
  }
  for (const fillet of fillets) {
    forEachCellInBox(
      fillet.bounds[0] - 0.5,
      fillet.bounds[1] + 0.5,
      fillet.bounds[2] - 0.5,
      fillet.bounds[3] + 0.5,
      haloBounds,
      (cellX, cellZ) => ensureCell(cellX, cellZ).fillets.push(fillet),
    );
  }
  for (const plaza of plazas) {
    const reach = plaza.radius + 2;
    forEachCellInBox(
      plaza.centerX - reach,
      plaza.centerX + reach,
      plaza.centerZ - reach,
      plaza.centerZ + reach,
      haloBounds,
      (cellX, cellZ) => {
        const dist = Math.hypot(cellX + 0.5 - plaza.centerX, cellZ + 0.5 - plaza.centerZ);
        if (Math.abs(dist - plaza.radius) <= 1.5) ensureCell(cellX, cellZ);
      },
    );
  }
  return candidates;
};

const collectPlazas = (
  settlements: readonly WorldCompiledSettlement[],
  halo: StreetBorderWindow,
): PlazaCircle[] => {
  const plazas: PlazaCircle[] = [];
  for (const settlement of settlements) {
    const village = settlement.village;
    if (!village || village.center === 'none') continue;
    const centerX = village.plazaCenter[0];
    const centerZ = village.plazaCenter[1];
    const radius = village.plazaRadius;
    const bounds: Bounds2d = [
      centerX - radius,
      centerX + radius,
      centerZ - radius,
      centerZ + radius,
    ];
    if (boundsOverlapWindow(bounds, halo, 2)) {
      plazas.push({
        centerX,
        centerZ,
        radius,
        edge: village.theme?.features.sidewalks ? 'none' : 'worn',
      });
    }
  }
  return plazas;
};

const splitPieceSideEdges = (
  piece: StreetSectionPiece,
  sideSplits: readonly (readonly number[])[],
): StreetSectionPiece => {
  const nextPts: number[] = [];
  let changed = false;
  forEachPieceEdge(piece, (ax, az, bx, bz) => {
    nextPts.push(ax, az);
    const side = sideOfCellEdge(ax, az, bx, bz);
    if (side < 0 || !sideSplits[side]!.length) return;
    const isVert = side <= 1;
    const [t0, t1] = isVert ? [az, bz] : [ax, bx];
    const [lo, hi] = t0 < t1 ? [t0, t1] : [t1, t0];
    const mids = sideSplits[side]!.filter((t) => t > lo && t < hi);
    if (!mids.length) return;
    if (t1 < t0) mids.reverse();
    for (const t of mids) nextPts.push(isVert ? ax : t, isVert ? t : az);
    changed = true;
  });
  return changed ? { ...piece, pts: nextPts } : piece;
};

const collectSideCoords = (
  pieces: readonly StreetSectionPiece[],
  side: number,
  out: Set<number>,
) => {
  const isVert = side <= 1;
  for (const piece of pieces) {
    forEachPieceEdge(piece, (ax, az, bx, bz) => {
      if (sideOfCellEdge(ax, az, bx, bz) !== side) return;
      out.add(isVert ? az : ax);
      out.add(isVert ? bz : bx);
    });
  }
};

const syncCellBorders = (pending: ReadonlyMap<number, PendingCell>): void => {
  const splitsByCell = new Map<number, number[][]>();
  for (const [key, entry] of pending) {
    const [cellX, cellZ] = decodeCellKey(key);
    const cellSplits = CELL_SIDES.map(([dx, dz], side) => {
      const neighbor = pending.get(cellKey(cellX + dx, cellZ + dz));
      if (!neighbor) return [];
      const coords = new Set<number>();
      collectSideCoords(entry.pieces, side, coords);
      collectSideCoords(neighbor.pieces, side ^ 1, coords);
      return [...coords].sort((a, b) => a - b);
    });
    if (cellSplits.some((s) => s.length > 2)) splitsByCell.set(key, cellSplits);
  }
  for (const [key, splits] of splitsByCell) {
    const entry = pending.get(key)!;
    for (let i = 0; i < entry.pieces.length; i += 1) {
      entry.pieces[i] = splitPieceSideEdges(entry.pieces[i]!, splits);
    }
  }
};

const spanKey = (side: number, t0: number, t1: number): number =>
  side * 1024 + (t0 < t1 ? t0 * 32 + t1 : t1 * 32 + t0);

const buildBorderCurbMap = (
  pending: ReadonlyMap<number, PendingCell>,
): Map<number, Map<number, number>> => {
  const borderCurbH = new Map<number, Map<number, number>>();
  for (const [key, entry] of pending) {
    const map = new Map<number, number>();
    for (const piece of entry.pieces) {
      if (piece.curbH <= 0) continue;
      forEachPieceEdge(piece, (ax, az, bx, bz) => {
        const side = sideOfCellEdge(ax, az, bx, bz);
        if (side >= 0)
          map.set(spanKey(side, side <= 1 ? az : ax, side <= 1 ? bz : bx), piece.curbH);
      });
    }
    if (map.size > 0) borderCurbH.set(key, map);
  }
  return borderCurbH;
};

const collectInnerCurbMap = (pieces: readonly StreetSectionPiece[]): Map<number, number> => {
  const innerCurbH = new Map<number, number>();
  for (const piece of pieces) {
    if (piece.curbH <= 0) continue;
    forEachPieceEdge(piece, (ax, az, bx, bz) => {
      if (sideOfCellEdge(ax, az, bx, bz) < 0) {
        innerCurbH.set(dirKey(intKey(ax, az), intKey(bx, bz)), piece.curbH);
      }
    });
  }
  return innerCurbH;
};

const applyCellRisers = (
  cellX: number,
  cellZ: number,
  pieces: StreetSectionPiece[],
  borderCurbH: ReadonlyMap<number, ReadonlyMap<number, number>>,
): void => {
  const innerCurbH = collectInnerCurbMap(pieces);
  for (let pi = 0; pi < pieces.length; pi += 1) {
    const piece = pieces[pi]!;
    if (piece.curbH <= 0) continue;
    let riserMask = 0;
    forEachPieceEdge(piece, (ax, az, bx, bz, edgeIndex) => {
      const side = sideOfCellEdge(ax, az, bx, bz);
      const nbH =
        side >= 0
          ? (borderCurbH
              .get(cellKey(cellX + CELL_SIDES[side]![0], cellZ + CELL_SIDES[side]![1]))
              ?.get(spanKey(side ^ 1, side <= 1 ? az : ax, side <= 1 ? bz : bx)) ?? 0)
          : (innerCurbH.get(dirKey(intKey(bx, bz), intKey(ax, az))) ?? 0);
      if (piece.curbH > nbH + 1e-4) riserMask |= 1 << edgeIndex;
    });
    pieces[pi] =
      riserMask > 0
        ? { ...piece, riserMask }
        : { pts: piece.pts, tile: piece.tile, curbH: piece.curbH, edge: piece.edge };
  }
};

const assignCellRisers = (pending: ReadonlyMap<number, PendingCell>): void => {
  const borderCurbH = buildBorderCurbMap(pending);
  for (const [key, entry] of pending) {
    if (!entry.pieces.some((p) => p.curbH > 0)) continue;
    const [cellX, cellZ] = decodeCellKey(key);
    applyCellRisers(cellX, cellZ, entry.pieces, borderCurbH);
  }
};

const flushPendingCells = (
  pending: ReadonlyMap<number, PendingCell>,
  windowBounds: Bounds2d,
  sections: StreetSectionMap,
  owners?: Record<number, readonly string[]>,
): void => {
  for (const [key, entry] of pending) {
    const [cellX, cellZ] = decodeCellKey(key);
    const outsideWindow =
      cellX < windowBounds[0] ||
      cellX > windowBounds[1] ||
      cellZ < windowBounds[2] ||
      cellZ > windowBounds[3];
    if (outsideWindow) continue;
    if (entry.pieces.every((piece) => piece.curbH === 0 && piece.tile === entry.rawTile)) continue;
    sections[key] = { pieces: entry.pieces };
    if (owners) owners[key] = entry.owners;
  }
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
  const haloM = options?.haloM ?? STREET_BORDER_MARGIN_M;
  const owners = options?.owners;
  const halfSize = surface.size * 0.5;
  const worldBounds: Bounds2d = [
    worldToCell(-halfSize),
    worldToCell(halfSize) - 1,
    worldToCell(-halfSize),
    worldToCell(halfSize) - 1,
  ];
  const activeWindow: StreetBorderWindow = window ?? {
    minX: -halfSize,
    minZ: -halfSize,
    maxX: halfSize,
    maxZ: halfSize,
  };
  const windowBounds: Bounds2d = [
    clampWorldToCell(activeWindow.minX, worldBounds[0], worldBounds[1]),
    clampWorldToCell(activeWindow.maxX - 1e-9, worldBounds[0], worldBounds[1]),
    clampWorldToCell(activeWindow.minZ, worldBounds[2], worldBounds[3]),
    clampWorldToCell(activeWindow.maxZ - 1e-9, worldBounds[2], worldBounds[3]),
  ];
  if (!window) {
    for (const key of Object.keys(sections)) delete sections[Number(key)];
  }
  if (windowBounds[0] > windowBounds[1] || windowBounds[2] > windowBounds[3]) return;
  const haloBounds: Bounds2d = [
    Math.max(worldBounds[0], windowBounds[0] - haloM),
    Math.min(worldBounds[1], windowBounds[1] + haloM),
    Math.max(worldBounds[2], windowBounds[2] - haloM),
    Math.min(worldBounds[3], windowBounds[3] + haloM),
  ];
  const haloWindow: StreetBorderWindow = {
    minX: haloBounds[0],
    minZ: haloBounds[2],
    maxX: haloBounds[1] + 1,
    maxZ: haloBounds[3] + 1,
  };
  const obstacles = collectBuildingObstacles(settlements, haloWindow);
  const blockedCells = buildBlockedCells(obstacles, worldBounds, haloWindow);
  const infoCache = new Map<number, CellInfo>();
  const infoOf = (cellX: number, cellZ: number): CellInfo => {
    const key = cellKey(cellX, cellZ);
    const cached = infoCache.get(key);
    if (cached) return cached;
    const computed = readCellInfo(surface, bindings, blockedCells, cellX, cellZ);
    infoCache.set(key, computed);
    return computed;
  };
  const corridors = collectCorridors(roads, settlements, bindings, haloWindow);
  for (const corridor of corridors) {
    const others = corridors.filter((other) => other !== corridor);
    corridor.endCaps = [
      buildDeadEndCap(corridor, true, others, obstacles),
      buildDeadEndCap(corridor, false, others, obstacles),
    ];
  }
  const fillets = collectCornerFillets(corridors, obstacles, haloWindow);
  const plazas = collectPlazas(settlements, haloWindow);
  const ownedCells = new Set<number>();
  const pending = new Map<number, PendingCell>();
  for (const [key, cellCandidates] of gatherCandidateCells(
    corridors,
    fillets,
    plazas,
    haloBounds,
  )) {
    const [cellX, cellZ] = decodeCellKey(key);
    const info = infoOf(cellX, cellZ);
    if (info.blocked) continue;
    const resolved = resolveCell(
      cellX,
      cellZ,
      info,
      cellCandidates.corridors,
      cellCandidates.fillets,
      plazas,
    );
    if (resolved) pending.set(key, resolved);
    if (cellCandidates.corridors.length > 0 || cellCandidates.fillets.length > 0 || resolved) {
      ownedCells.add(key);
    }
  }
  pruneShortCurbs(pending);
  const syncBounds: Bounds2d = [
    Math.max(worldBounds[0], windowBounds[0] - 1),
    Math.min(worldBounds[1], windowBounds[1] + 1),
    Math.max(worldBounds[2], windowBounds[2] - 1),
    Math.min(worldBounds[3], windowBounds[3] + 1),
  ];
  resolveChamfers(syncBounds, worldBounds, infoOf, ownedCells, pending);
  syncCellBorders(pending);
  assignCellRisers(pending);
  flushPendingCells(pending, windowBounds, sections, owners);
};
