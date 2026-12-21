/**
 * Domain-neutral planar corridor-face extraction and exact polygon clipping.
 *
 * Consumes directed corridor segments with optional vertical level and kind (`surface`, `bridge`,
 * `tunnel`, `boundary`). Nodes same-level crossings, handles coincident and dangling edges, keeps
 * grade-separated crossings distinct without noding them together, traverses directed half-edges to
 * recover bounded CCW faces with CW holes, discards the unbounded face, clips setbacks / protected
 * areas / access corridors, and emits deterministic content-derived face IDs invariant to input
 * ordering.
 */

export type Pt2 = readonly [number, number];
export type ParcelRing = readonly Pt2[];

export type CorridorBoundaryKind = 'surface' | 'boundary';

export interface CorridorBoundarySource {
  readonly segmentId: string;
  readonly parentId: string;
  readonly kind: CorridorBoundaryKind;
}

/** Usable boundary line segment on the clipped face carrying exact source provenance. */
export interface CorridorBoundarySegment {
  readonly a: Pt2;
  readonly b: Pt2;
  readonly offsetM: number;
  readonly kind: CorridorBoundaryKind;
  readonly sources: readonly CorridorBoundarySource[];
}

export interface CorridorSegmentInput {
  readonly id: string;
  /** Exact parent corridor/street ID; defaults to `id` when omitted. */
  readonly parentId?: string;
  readonly a: Pt2;
  readonly b: Pt2;
  readonly level?: number;
  readonly kind?: 'surface' | 'bridge' | 'tunnel' | 'boundary';
  readonly width?: number;
  readonly protected?: boolean;
  readonly access?: boolean;
}

interface ProtectedAreaInput {
  readonly id: string;
  readonly ring: ParcelRing;
  readonly kind: 'protected' | 'access' | 'hole';
}

interface FaceExtractionOptions {
  readonly snapTol?: number;
  readonly areaTol?: number;
  readonly source?: string;
  readonly maxSegments?: number;
  readonly maxIntersections?: number;
  readonly setbackM?: number;
  readonly protectedAreas?: readonly ProtectedAreaInput[];
}

interface GradeSeparatedCrossing {
  readonly edgeA: string;
  readonly edgeB: string;
  readonly point: Pt2;
  readonly levelA: number;
  readonly levelB: number;
  readonly kindA: string;
  readonly kindB: string;
}

export interface CorridorFace {
  readonly id: string;
  readonly outer: ParcelRing;
  readonly holes: readonly ParcelRing[];
  readonly cells: readonly ParcelRing[];
  readonly area: number;
  readonly grossArea: number;
  readonly edgeIds: readonly string[];
  readonly boundarySegments: readonly CorridorBoundarySegment[];
  readonly level: number;
  readonly clippedSetbackArea: number;
  readonly clippedProtectedArea: number;
}

interface FaceExtractionResult {
  readonly faces: readonly CorridorFace[];
  readonly crossings: readonly GradeSeparatedCrossing[];
  readonly danglingEdges: readonly string[];
  readonly mergedCoincidentCount: number;
  readonly source?: string;
}

export class ParcelTopologyError extends Error {
  readonly code: string;
  readonly source?: string;

  constructor(code: string, message: string, source?: string) {
    super(source ? `${source}: ${message}` : message);
    this.name = 'ParcelTopologyError';
    this.code = code;
    if (source !== undefined) this.source = source;
  }
}

const DEFAULT_SNAP_TOL = 1e-5;
const DEFAULT_AREA_TOL = 1e-4;
const DEFAULT_MAX_SEGMENTS = 4096;
const DEFAULT_MAX_INTERSECTIONS = 16384;

const roundTol = (v: number, tol: number): number => {
  const s = Math.round(v / tol) * tol;
  return Object.is(s, -0) ? 0 : s;
};

const ptKey = (p: Pt2, tol = DEFAULT_SNAP_TOL): string =>
  `${Math.round(p[0] / tol)},${Math.round(p[1] / tol)}`;

const ptLess = (a: Pt2, b: Pt2, tol = DEFAULT_SNAP_TOL): boolean =>
  Math.abs(a[0] - b[0]) > tol ? a[0] < b[0] : a[1] < b[1] - tol;

const ptEq = (a: Pt2, b: Pt2, tol = DEFAULT_SNAP_TOL): boolean =>
  Math.abs(a[0] - b[0]) <= tol && Math.abs(a[1] - b[1]) <= tol;

const cross2 = (ax: number, az: number, bx: number, bz: number): number => ax * bz - az * bx;

const dist2 = (a: Pt2, b: Pt2): number => Math.hypot(b[0] - a[0], b[1] - a[1]);

const hashText = (text: string): string => {
  let h = 0x811c9dc5;
  for (let i = 0; i < text.length; i += 1) {
    h ^= text.charCodeAt(i);
    h = Math.imul(h, 0x01000193) >>> 0;
  }
  return h.toString(16).padStart(8, '0');
};

/** Signed shoelace area (positive = CCW in `(x, z)`). */
const signedRingArea = (ring: ParcelRing): number => {
  let sum = 0;
  const n = ring.length;
  for (let i = 0; i < n; i += 1) {
    const a = ring[i]!;
    const b = ring[(i + 1) % n]!;
    sum += a[0] * b[1] - b[0] * a[1];
  }
  return sum * 0.5;
};

export const ringArea = (ring: ParcelRing): number => Math.abs(signedRingArea(ring));

export const ringCentroid = (ring: ParcelRing): Pt2 => {
  let twiceArea = 0;
  let cx = 0;
  let cz = 0;
  const n = ring.length;
  for (let i = 0; i < n; i += 1) {
    const a = ring[i]!;
    const b = ring[(i + 1) % n]!;
    const c = a[0] * b[1] - b[0] * a[1];
    twiceArea += c;
    cx += (a[0] + b[0]) * c;
    cz += (a[1] + b[1]) * c;
  }
  if (Math.abs(twiceArea) < 1e-12) {
    let sx = 0;
    let sz = 0;
    for (const p of ring) {
      sx += p[0];
      sz += p[1];
    }
    const inv = n > 0 ? 1 / n : 0;
    return [sx * inv, sz * inv];
  }
  const f = 1 / (3 * twiceArea);
  return [cx * f, cz * f];
};

const stripCollinearAndDups = (ring: ParcelRing, tol: number): Pt2[] => {
  const dedup: Pt2[] = [];
  for (const p of ring) {
    const prev = dedup[dedup.length - 1];
    if (!prev || !ptEq(prev, p, tol)) dedup.push(p);
  }
  while (dedup.length > 1 && ptEq(dedup[0]!, dedup[dedup.length - 1]!, tol)) dedup.pop();
  if (dedup.length < 3) return dedup;
  const out: Pt2[] = [];
  for (let i = 0; i < dedup.length; i += 1) {
    const a = dedup[(i - 1 + dedup.length) % dedup.length]!;
    const b = dedup[i]!;
    const c = dedup[(i + 1) % dedup.length]!;
    const cr = cross2(b[0] - a[0], b[1] - a[1], c[0] - b[0], c[1] - b[1]);
    if (Math.abs(cr) > tol * Math.max(1, dist2(a, b) + dist2(b, c))) out.push(b);
  }
  return out.length >= 3 ? out : dedup;
};

/** Rotates a ring to start at its lexicographically smallest vertex for order invariance. */
export const canonicalizeRing = (
  ring: ParcelRing,
  orientation: 'ccw' | 'cw',
  tol = DEFAULT_SNAP_TOL,
): ParcelRing => {
  const clean = stripCollinearAndDups(ring, tol);
  if (clean.length < 3) return clean;
  const area = signedRingArea(clean);
  const oriented = (orientation === 'ccw' ? area < 0 : area > 0) ? [...clean].reverse() : clean;
  let best = 0;
  for (let i = 1; i < oriented.length; i += 1) {
    if (ptLess(oriented[i]!, oriented[best]!, tol)) best = i;
  }
  return oriented.slice(best).concat(oriented.slice(0, best));
};

export const ringId = (prefix: string, ring: ParcelRing, tol = DEFAULT_SNAP_TOL): string => {
  const key = ring
    .map((p) => `${roundTol(p[0], tol).toFixed(4)},${roundTol(p[1], tol).toFixed(4)}`)
    .join(';');
  return `${prefix}_${hashText(key)}`;
};

const pointOnSeg = (p: Pt2, a: Pt2, b: Pt2, tol: number): boolean => {
  const cr = cross2(b[0] - a[0], b[1] - a[1], p[0] - a[0], p[1] - a[1]);
  if (Math.abs(cr) > tol * Math.max(1, dist2(a, b))) return false;
  return (
    p[0] >= Math.min(a[0], b[0]) - tol &&
    p[0] <= Math.max(a[0], b[0]) + tol &&
    p[1] >= Math.min(a[1], b[1]) - tol &&
    p[1] <= Math.max(a[1], b[1]) + tol
  );
};

/** Returns true when `ring` is a convex CCW polygon within relative turn tolerance `eps`. */
export const isConvexCcwRing = (ring: ParcelRing, eps = 1e-6): boolean => {
  const n = ring.length;
  if (n < 3) return false;
  let hasTurn = false;
  for (let i = 0; i < n; i += 1) {
    const a = ring[i]!;
    const b = ring[(i + 1) % n]!;
    const c = ring[(i + 2) % n]!;
    const ux = b[0] - a[0];
    const uz = b[1] - a[1];
    const vx = c[0] - b[0];
    const vz = c[1] - b[1];
    const scale = Math.max(1, Math.hypot(ux, uz) * Math.hypot(vx, vz));
    const cr = cross2(ux, uz, vx, vz);
    if (cr < -eps * scale) return false;
    if (cr > eps * scale) hasTurn = true;
  }
  return hasTurn && signedRingArea(ring) > 0;
};

/** Standard ray-casting point-in-ring test (strict interior or boundary). */
export const pointInRing = (p: Pt2, ring: ParcelRing, tol = DEFAULT_SNAP_TOL): boolean => {
  let inside = false;
  const n = ring.length;
  for (let i = 0, j = n - 1; i < n; j = i++) {
    const a = ring[i]!;
    const b = ring[j]!;
    if (pointOnSeg(p, a, b, tol)) return true;
    const straddles = a[1] > p[1] !== b[1] > p[1];
    if (straddles) {
      const ix = ((b[0] - a[0]) * (p[1] - a[1])) / (b[1] - a[1]) + a[0];
      if (p[0] < ix) inside = !inside;
    }
  }
  return inside;
};

export const pointInFace = (
  p: Pt2,
  outer: ParcelRing,
  holes: readonly ParcelRing[],
  tol = DEFAULT_SNAP_TOL,
): boolean => {
  if (!pointInRing(p, outer, tol)) return false;
  for (const h of holes) {
    if (
      pointInRing(p, h, tol) &&
      !h.some((v, i) => pointOnSeg(p, v, h[(i + 1) % h.length]!, tol))
    ) {
      return false;
    }
  }
  return true;
};

const segmentsIntersect = (
  a: Pt2,
  b: Pt2,
  c: Pt2,
  d: Pt2,
  tol: number,
):
  | { readonly kind: 'none' }
  | { readonly kind: 'point'; readonly p: Pt2; readonly t: number; readonly u: number }
  | { readonly kind: 'collinear' } => {
  const rx = b[0] - a[0];
  const rz = b[1] - a[1];
  const sx = d[0] - c[0];
  const sz = d[1] - c[1];
  const denom = cross2(rx, rz, sx, sz);
  const qpx = c[0] - a[0];
  const qpz = c[1] - a[1];
  const scale = Math.max(1, Math.hypot(rx, rz) * Math.hypot(sx, sz));
  if (Math.abs(denom) <= tol * 0.1 * scale) {
    const qpCross = cross2(qpx, qpz, rx, rz);
    if (Math.abs(qpCross) <= tol * Math.max(1, Math.hypot(rx, rz))) return { kind: 'collinear' };
    return { kind: 'none' };
  }
  const t = cross2(qpx, qpz, sx, sz) / denom;
  const u = cross2(qpx, qpz, rx, rz) / denom;
  if (t >= -tol && t <= 1 + tol && u >= -tol && u <= 1 + tol) {
    const ct = Math.max(0, Math.min(1, t));
    return {
      kind: 'point',
      p: [a[0] + rx * ct, a[1] + rz * ct],
      t: ct,
      u: Math.max(0, Math.min(1, u)),
    };
  }
  return { kind: 'none' };
};

const assertSimpleRing = (ring: ParcelRing, label: string, tol: number, source?: string): void => {
  if (ring.length < 3) {
    throw new ParcelTopologyError(
      'parcel.ring',
      `Ring ${label} requires at least 3 vertices`,
      source,
    );
  }
  for (const p of ring) {
    if (!Number.isFinite(p[0]) || !Number.isFinite(p[1])) {
      throw new ParcelTopologyError(
        'parcel.ring',
        `Ring ${label} contains non-finite vertex`,
        source,
      );
    }
  }
  const n = ring.length;
  for (let i = 0; i < n; i += 1) {
    const a = ring[i]!;
    const b = ring[(i + 1) % n]!;
    for (let j = i + 2; j < n; j += 1) {
      if (i === 0 && j === n - 1) continue;
      const hit = segmentsIntersect(a, b, ring[j]!, ring[(j + 1) % n]!, tol);
      if (hit.kind === 'point' || hit.kind === 'collinear') {
        throw new ParcelTopologyError(
          'parcel.self_intersection',
          `Ring ${label} self-intersects`,
          source,
        );
      }
    }
  }
};

/** Clips a convex polygon against the directed half-plane `side * cross(b-a, p-a) >= -eps`. */
export const clipConvexHalfPlane = (
  poly: ParcelRing,
  a: Pt2,
  b: Pt2,
  side: 1 | -1,
  eps = 1e-9,
): ParcelRing => {
  const n = poly.length;
  if (n === 0) return [];
  const dx = b[0] - a[0];
  const dz = b[1] - a[1];
  const out: Pt2[] = [];
  const signed = (p: Pt2) => side * cross2(dx, dz, p[0] - a[0], p[1] - a[1]);
  for (let i = 0; i < n; i += 1) {
    const curr = poly[i]!;
    const prev = poly[(i - 1 + n) % n]!;
    const sc = signed(curr);
    const sp = signed(prev);
    const cIn = sc >= -eps;
    const pIn = sp >= -eps;
    if (cIn !== pIn) {
      const denom = sp - sc;
      if (Math.abs(denom) > 1e-12) {
        const t = Math.max(0, Math.min(1, sp / denom));
        out.push([prev[0] + (curr[0] - prev[0]) * t, prev[1] + (curr[1] - prev[1]) * t]);
      }
    }
    if (cIn) out.push(curr);
  }
  return stripCollinearAndDups(out, 1e-7);
};

/** Exact boolean intersection of two convex CCW polygons. */
export const intersectConvexPolygons = (
  a: ParcelRing,
  b: ParcelRing,
  areaTol = DEFAULT_AREA_TOL,
): ParcelRing => {
  let out: ParcelRing = a;
  for (let i = 0; i < b.length && out.length >= 3; i += 1) {
    out = clipConvexHalfPlane(out, b[i]!, b[(i + 1) % b.length]!, 1);
  }
  return out.length >= 3 && ringArea(out) > areaTol ? out : [];
};

/** Exact disjoint convex partition of `subject \ blocker` (both CCW convex). */
const subtractConvexPolygon = (
  subject: ParcelRing,
  blocker: ParcelRing,
  areaTol = DEFAULT_AREA_TOL,
): readonly ParcelRing[] => {
  const pieces: ParcelRing[] = [];
  let rem: ParcelRing = subject;
  for (let i = 0; i < blocker.length && rem.length >= 3; i += 1) {
    const a = blocker[i]!;
    const b = blocker[(i + 1) % blocker.length]!;
    const outside = clipConvexHalfPlane(rem, a, b, -1);
    if (outside.length >= 3 && ringArea(outside) > areaTol) pieces.push(outside);
    rem = clipConvexHalfPlane(rem, a, b, 1);
    if (rem.length < 3 || ringArea(rem) <= areaTol) break;
  }
  return pieces;
};

const pointInTriangle = (p: Pt2, a: Pt2, b: Pt2, c: Pt2): boolean => {
  const c1 = cross2(b[0] - a[0], b[1] - a[1], p[0] - a[0], p[1] - a[1]);
  const c2 = cross2(c[0] - b[0], c[1] - b[1], p[0] - b[0], p[1] - b[1]);
  const c3 = cross2(a[0] - c[0], a[1] - c[1], p[0] - c[0], p[1] - c[1]);
  return c1 >= -1e-9 && c2 >= -1e-9 && c3 >= -1e-9;
};

/** Bridges a single CW hole into a CCW outer ring deterministically using the rightmost vertex. */
const bridgeHole = (outer: Pt2[], hole: Pt2[]): Pt2[] => {
  let hIdx = 0;
  for (let i = 1; i < hole.length; i += 1) {
    if (
      hole[i]![0] > hole[hIdx]![0] ||
      (hole[i]![0] === hole[hIdx]![0] && hole[i]![1] < hole[hIdx]![1])
    ) {
      hIdx = i;
    }
  }
  const m = hole[hIdx]!;
  let bestDist = Infinity;
  let bestIdx = 0;
  for (let i = 0; i < outer.length; i += 1) {
    const v = outer[i]!;
    if (v[0] < m[0] - 1e-9) continue;
    const d = dist2(m, v);
    if (d >= bestDist) continue;
    const blocked = outer.some((a, ei) => {
      if (ei === i || (ei + 1) % outer.length === i) return false;
      const b = outer[(ei + 1) % outer.length]!;
      const hit = segmentsIntersect(m, v, a, b, 1e-8);
      return (
        hit.kind === 'point' && hit.t > 1e-6 && hit.t < 1 - 1e-6 && hit.u > 1e-6 && hit.u < 1 - 1e-6
      );
    });
    if (!blocked) {
      bestDist = d;
      bestIdx = i;
    }
  }
  const rotatedHole: Pt2[] = [];
  for (let i = 0; i <= hole.length; i += 1) rotatedHole.push(hole[(hIdx + i) % hole.length]!);
  return [
    ...outer.slice(0, bestIdx + 1),
    ...rotatedHole,
    outer[bestIdx]!,
    ...outer.slice(bestIdx + 1),
  ];
};

const isEarVertex = (poly: readonly Pt2[], i: number): boolean => {
  const n = poly.length;
  const a = poly[(i - 1 + n) % n]!;
  const b = poly[i]!;
  const c = poly[(i + 1) % n]!;
  if (cross2(b[0] - a[0], b[1] - a[1], c[0] - b[0], c[1] - b[1]) <= 1e-10) return false;
  for (let j = 0; j < n; j += 1) {
    const p = poly[j]!;
    if (ptEq(p, a, 1e-8) || ptEq(p, b, 1e-8) || ptEq(p, c, 1e-8)) continue;
    if (pointInTriangle(p, a, b, c)) return false;
  }
  return true;
};

const clipNextEar = (poly: Pt2[], areaTol: number): ParcelRing | null | false => {
  for (let i = 0; i < poly.length; i += 1) {
    if (!isEarVertex(poly, i)) continue;
    const n = poly.length;
    const tri: ParcelRing = [poly[(i - 1 + n) % n]!, poly[i]!, poly[(i + 1) % n]!];
    poly.splice(i, 1);
    return ringArea(tri) > areaTol * 0.1 ? tri : null;
  }
  return false;
};

/** Exact deterministic ear-clipping triangulation of a CCW ring with optional CW holes. */
const triangulateFace = (
  outer: ParcelRing,
  holes: readonly ParcelRing[] = [],
  areaTol = DEFAULT_AREA_TOL,
): readonly ParcelRing[] => {
  let poly: Pt2[] = [...canonicalizeRing(outer, 'ccw')];
  const sortedHoles = [...holes]
    .map((h) => [...canonicalizeRing(h, 'cw')])
    .filter((h) => h.length >= 3)
    .sort((a, b) => Math.max(...b.map((p) => p[0])) - Math.max(...a.map((p) => p[0])));
  for (const h of sortedHoles) poly = bridgeHole(poly, h);
  const tris: ParcelRing[] = [];
  let guard = poly.length * poly.length + 16;
  while (poly.length > 3 && guard-- > 0) {
    const tri = clipNextEar(poly, areaTol);
    if (tri === false) break;
    if (tri) tris.push(tri);
  }
  if (poly.length === 3 && signedRingArea(poly) > areaTol * 0.1) tris.push(poly);
  return tris;
};

interface NormalizedSeg {
  readonly id: string;
  readonly parentId: string;
  readonly a: Pt2;
  readonly b: Pt2;
  readonly level: number;
  readonly kind: 'surface' | 'bridge' | 'tunnel' | 'boundary';
  readonly planeKey: string;
  readonly width: number;
}

const cmpCodeUnit = (a: string, b: string): number => (a < b ? -1 : a > b ? 1 : 0);

const compareBoundarySources = (a: CorridorBoundarySource, b: CorridorBoundarySource): number =>
  (a.kind === b.kind ? 0 : a.kind === 'surface' ? -1 : 1) ||
  cmpCodeUnit(a.parentId, b.parentId) ||
  cmpCodeUnit(a.segmentId, b.segmentId);

const sourceOfSeg = (seg: NormalizedSeg): CorridorBoundarySource => ({
  segmentId: seg.id,
  parentId: seg.parentId,
  kind: seg.kind === 'boundary' ? 'boundary' : 'surface',
});

const normalizeSegments = (
  segments: readonly CorridorSegmentInput[],
  tol: number,
  maxSegments: number,
  source?: string,
): NormalizedSeg[] => {
  if (segments.length > maxSegments) {
    throw new ParcelTopologyError(
      'parcel.budget',
      `Segment count ${segments.length} exceeds ${maxSegments}`,
      source,
    );
  }
  const out: NormalizedSeg[] = [];
  for (const s of segments) {
    if (
      !Number.isFinite(s.a[0]) ||
      !Number.isFinite(s.a[1]) ||
      !Number.isFinite(s.b[0]) ||
      !Number.isFinite(s.b[1])
    ) {
      throw new ParcelTopologyError(
        'parcel.segment',
        `Segment ${s.id} has non-finite endpoint`,
        source,
      );
    }
    const width = s.width ?? 0;
    if (!Number.isFinite(width) || width < 0) {
      throw new ParcelTopologyError(
        'parcel.segment',
        `Segment ${s.id} has invalid width ${width}`,
        source,
      );
    }
    const a: Pt2 = [roundTol(s.a[0], tol), roundTol(s.a[1], tol)];
    const b: Pt2 = [roundTol(s.b[0], tol), roundTol(s.b[1], tol)];
    if (ptEq(a, b, tol)) continue;
    const level = s.level ?? 0;
    const kind = s.kind ?? 'surface';
    const planeKey =
      kind === 'bridge'
        ? `bridge:${level}`
        : kind === 'tunnel'
          ? `tunnel:${level}`
          : `surface:${level}`;
    const [p0, p1] = ptLess(a, b, tol) ? [a, b] : [b, a];
    out.push({
      id: s.id,
      parentId: s.parentId ?? s.id,
      a: p0,
      b: p1,
      level,
      kind,
      planeKey,
      width,
    });
  }
  return out;
};

const detectGradeSeparatedCrossings = (
  segs: readonly NormalizedSeg[],
  tol: number,
): GradeSeparatedCrossing[] => {
  const crossings: GradeSeparatedCrossing[] = [];
  const seen = new Set<string>();
  for (let i = 0; i < segs.length; i += 1) {
    const s1 = segs[i]!;
    for (let j = i + 1; j < segs.length; j += 1) {
      const s2 = segs[j]!;
      if (s1.planeKey === s2.planeKey) continue;
      const hit = segmentsIntersect(s1.a, s1.b, s2.a, s2.b, tol);
      if (
        hit.kind === 'point' &&
        hit.t > tol &&
        hit.t < 1 - tol &&
        hit.u > tol &&
        hit.u < 1 - tol
      ) {
        const [first, second] = s1.planeKey <= s2.planeKey ? [s1, s2] : [s2, s1];
        const point: Pt2 = [roundTol(hit.p[0], tol), roundTol(hit.p[1], tol)];
        const dedupKey = `${ptKey(point, tol)}|${first.planeKey}|${second.planeKey}`;
        if (seen.has(dedupKey)) continue;
        seen.add(dedupKey);
        crossings.push({
          edgeA: first.id,
          edgeB: second.id,
          point,
          levelA: first.level,
          levelB: second.level,
          kindA: first.kind,
          kindB: second.kind,
        });
      }
    }
  }
  crossings.sort(
    (a, b) => a.point[0] - b.point[0] || a.point[1] - b.point[1] || a.edgeA.localeCompare(b.edgeA),
  );
  return crossings;
};

interface PlanarEdge {
  readonly a: string;
  readonly b: string;
  readonly ids: string[];
  readonly sources: CorridorBoundarySource[];
  width: number;
}

const recordSegIntersection = (
  s1: NormalizedSeg,
  s2: NormalizedSeg,
  splitA: Pt2[],
  splitB: Pt2[],
  tol: number,
): boolean => {
  const hit = segmentsIntersect(s1.a, s1.b, s2.a, s2.b, tol);
  if (hit.kind === 'none') return false;
  if (hit.kind === 'point') {
    const p: Pt2 = [roundTol(hit.p[0], tol), roundTol(hit.p[1], tol)];
    splitA.push(p);
    splitB.push(p);
    return true;
  }
  for (const p of [s2.a, s2.b]) if (pointOnSeg(p, s1.a, s1.b, tol)) splitA.push(p);
  for (const p of [s1.a, s1.b]) if (pointOnSeg(p, s2.a, s2.b, tol)) splitB.push(p);
  return true;
};

const collectPlaneSplits = (
  segs: readonly NormalizedSeg[],
  tol: number,
  maxIntersections: number,
  source?: string,
): Pt2[][] => {
  const splits = segs.map((s) => [s.a, s.b]);
  let intersections = 0;
  for (let i = 0; i < segs.length; i += 1) {
    for (let j = i + 1; j < segs.length; j += 1) {
      if (!recordSegIntersection(segs[i]!, segs[j]!, splits[i]!, splits[j]!, tol)) continue;
      intersections += 1;
      if (intersections > maxIntersections) {
        throw new ParcelTopologyError(
          'parcel.budget',
          `Intersection count exceeded ${maxIntersections}`,
          source,
        );
      }
    }
  }
  return splits;
};

const addSplitEdge = (
  vertices: Map<string, Pt2>,
  edgeMap: Map<string, PlanarEdge>,
  u: Pt2,
  v: Pt2,
  seg: NormalizedSeg,
  tol: number,
): boolean => {
  if (ptEq(u, v, tol)) return false;
  const ku = ptKey(u, tol);
  const kv = ptKey(v, tol);
  if (ku === kv) return false;
  if (!vertices.has(ku)) vertices.set(ku, u);
  if (!vertices.has(kv)) vertices.set(kv, v);
  const [e0, e1] = ku < kv ? [ku, kv] : [kv, ku];
  const ek = `${e0}|${e1}`;
  const existing = edgeMap.get(ek);
  const src = sourceOfSeg(seg);
  if (existing) {
    if (!existing.ids.includes(seg.id)) existing.ids.push(seg.id);
    if (
      !existing.sources.some(
        (s) => s.segmentId === src.segmentId && s.parentId === src.parentId && s.kind === src.kind,
      )
    ) {
      existing.sources.push(src);
    }
    existing.width = Math.max(existing.width, seg.width);
    return true;
  }
  edgeMap.set(ek, { a: e0, b: e1, ids: [seg.id], sources: [src], width: seg.width });
  return false;
};

const nodePlaneSegments = (
  segs: readonly NormalizedSeg[],
  tol: number,
  maxIntersections: number,
  source?: string,
): {
  readonly vertices: Map<string, Pt2>;
  readonly edges: PlanarEdge[];
  readonly mergedCoincidentCount: number;
} => {
  const splits = collectPlaneSplits(segs, tol, maxIntersections, source);
  const vertices = new Map<string, Pt2>();
  const edgeMap = new Map<string, PlanarEdge>();
  let mergedCoincidentCount = 0;
  segs.forEach((seg, i) => {
    const dx = seg.b[0] - seg.a[0];
    const dz = seg.b[1] - seg.a[1];
    const pts = splits[i]!.sort((p, q) => (p[0] - q[0]) * dx + (p[1] - q[1]) * dz);
    for (let k = 1; k < pts.length; k += 1) {
      if (addSplitEdge(vertices, edgeMap, pts[k - 1]!, pts[k]!, seg, tol)) {
        mergedCoincidentCount += 1;
      }
    }
  });
  for (const e of edgeMap.values()) {
    e.ids.sort();
    e.sources.sort(compareBoundarySources);
  }
  return { vertices, edges: [...edgeMap.values()], mergedCoincidentCount };
};

const pruneDanglingEdges = (
  edges: PlanarEdge[],
): { readonly kept: PlanarEdge[]; readonly dangling: string[] } => {
  const active = new Set(edges.map((_, i) => i));
  const dangling: string[] = [];
  let changed = true;
  while (changed) {
    changed = false;
    const deg = new Map<string, number>();
    for (const i of active) {
      const e = edges[i]!;
      deg.set(e.a, (deg.get(e.a) ?? 0) + 1);
      deg.set(e.b, (deg.get(e.b) ?? 0) + 1);
    }
    for (const i of [...active]) {
      const e = edges[i]!;
      if ((deg.get(e.a) ?? 0) < 2 || (deg.get(e.b) ?? 0) < 2) {
        active.delete(i);
        dangling.push(...e.ids);
        changed = true;
      }
    }
  }
  return { kept: [...active].map((i) => edges[i]!), dangling: [...new Set(dangling)].sort() };
};

interface HalfEdge {
  readonly from: string;
  readonly to: string;
  readonly edge: PlanarEdge;
  readonly angle: number;
  twin: number;
}

interface CycleEdgeRef {
  readonly a: Pt2;
  readonly b: Pt2;
  readonly edge: PlanarEdge;
}

interface TracedOuterRing {
  readonly ring: ParcelRing;
  readonly area: number;
  readonly edgeIds: string[];
  readonly widths: number[];
  readonly boundaryEdges: readonly CycleEdgeRef[];
}

interface TracedHoleRing {
  readonly ring: ParcelRing;
  readonly boundaryEdges: readonly CycleEdgeRef[];
}

const makeBoundarySegment = (
  ref: CycleEdgeRef,
  setbackM: number,
): CorridorBoundarySegment | null => {
  const dx = ref.b[0] - ref.a[0];
  const dz = ref.b[1] - ref.a[1];
  const len = Math.hypot(dx, dz);
  if (len < 1e-8) return null;
  const offsetM = Math.max(0, ref.edge.width * 0.5 + setbackM);
  const nx = (-dz / len) * offsetM;
  const nz = (dx / len) * offsetM;
  const sources = ref.edge.sources;
  return {
    a: [ref.a[0] + nx, ref.a[1] + nz],
    b: [ref.b[0] + nx, ref.b[1] + nz],
    offsetM,
    kind: sources[0]?.kind ?? 'boundary',
    sources,
  };
};

const compareBoundarySegments = (
  a: CorridorBoundarySegment,
  b: CorridorBoundarySegment,
): number => {
  const sa = a.sources[0];
  const sb = b.sources[0];
  return (
    (a.kind === b.kind ? 0 : a.kind === 'surface' ? -1 : 1) ||
    cmpCodeUnit(sa?.parentId ?? '', sb?.parentId ?? '') ||
    cmpCodeUnit(sa?.segmentId ?? '', sb?.segmentId ?? '') ||
    a.a[0] - b.a[0] ||
    a.a[1] - b.a[1] ||
    a.b[0] - b.b[0] ||
    a.b[1] - b.b[1]
  );
};

const traceHalfEdgeCycles = (
  vertices: ReadonlyMap<string, Pt2>,
  edges: readonly PlanarEdge[],
  tol: number,
  areaTol: number,
): {
  readonly outerRings: TracedOuterRing[];
  readonly holeRings: TracedHoleRing[];
} => {
  const halfEdges: HalfEdge[] = [];
  const outgoing = new Map<string, number[]>();
  const pushOut = (k: string, idx: number) => {
    const list = outgoing.get(k);
    if (list) list.push(idx);
    else outgoing.set(k, [idx]);
  };
  for (const e of edges) {
    const pa = vertices.get(e.a)!;
    const pb = vertices.get(e.b)!;
    const i0 = halfEdges.length;
    const i1 = i0 + 1;
    halfEdges.push({
      from: e.a,
      to: e.b,
      edge: e,
      angle: Math.atan2(pb[1] - pa[1], pb[0] - pa[0]),
      twin: i1,
    });
    halfEdges.push({
      from: e.b,
      to: e.a,
      edge: e,
      angle: Math.atan2(pa[1] - pb[1], pa[0] - pb[0]),
      twin: i0,
    });
    pushOut(e.a, i0);
    pushOut(e.b, i1);
  }
  for (const list of outgoing.values()) {
    list.sort((i, j) => halfEdges[i]!.angle - halfEdges[j]!.angle);
  }
  const visited = new Uint8Array(halfEdges.length);
  const outerRings: TracedOuterRing[] = [];
  const holeRings: TracedHoleRing[] = [];
  for (let start = 0; start < halfEdges.length; start += 1) {
    if (visited[start]) continue;
    const pts: Pt2[] = [];
    const edgeSet = new Set<string>();
    const widths: number[] = [];
    const boundaryEdges: CycleEdgeRef[] = [];
    let cur = start;
    let steps = 0;
    while (!visited[cur] && steps++ <= halfEdges.length) {
      visited[cur] = 1;
      const he = halfEdges[cur]!;
      const fromPt = vertices.get(he.from)!;
      const toPt = vertices.get(he.to)!;
      pts.push(fromPt);
      for (const id of he.edge.ids) edgeSet.add(id);
      widths.push(he.edge.width);
      boundaryEdges.push({ a: fromPt, b: toPt, edge: he.edge });
      const list = outgoing.get(he.to)!;
      const twinPos = list.indexOf(he.twin);
      cur = list[(twinPos - 1 + list.length) % list.length]!;
    }
    if (pts.length < 3) continue;
    const sa = signedRingArea(pts);
    if (sa > areaTol) {
      outerRings.push({
        ring: canonicalizeRing(pts, 'ccw', tol),
        area: sa,
        edgeIds: [...edgeSet].sort(),
        widths,
        boundaryEdges,
      });
    } else if (sa < -areaTol) {
      holeRings.push({
        ring: canonicalizeRing(pts, 'cw', tol),
        boundaryEdges,
      });
    }
  }
  return { outerRings, holeRings };
};

const corridorStrip = (a: Pt2, b: Pt2, setback: number): ParcelRing | null => {
  const dx = b[0] - a[0];
  const dz = b[1] - a[1];
  const len = Math.hypot(dx, dz);
  if (len < 1e-8 || setback <= 1e-8) return null;
  const nx = (-dz / len) * setback;
  const nz = (dx / len) * setback;
  return [
    [a[0] - nx, a[1] - nz],
    [b[0] - nx, b[1] - nz],
    [b[0] + nx, b[1] + nz],
    [a[0] + nx, a[1] + nz],
  ];
};

const ringBounds = (ring: ParcelRing) => {
  let minX = Infinity;
  let maxX = -Infinity;
  let minZ = Infinity;
  let maxZ = -Infinity;
  for (const [x, z] of ring) {
    if (x < minX) minX = x;
    if (x > maxX) maxX = x;
    if (z < minZ) minZ = z;
    if (z > maxZ) maxZ = z;
  }
  return { minX, maxX, minZ, maxZ };
};

const boundsOverlap = (
  a: { minX: number; maxX: number; minZ: number; maxZ: number },
  b: { minX: number; maxX: number; minZ: number; maxZ: number },
  pad = 1e-6,
): boolean =>
  a.minX <= b.maxX + pad &&
  a.maxX >= b.minX - pad &&
  a.minZ <= b.maxZ + pad &&
  a.maxZ >= b.minZ - pad;

const subtractAll = (
  cells: readonly ParcelRing[],
  blocker: ParcelRing,
  areaTol: number,
): readonly ParcelRing[] => {
  const bCcw = canonicalizeRing(blocker, 'ccw');
  if (bCcw.length < 3 || ringArea(bCcw) <= areaTol) return cells;
  const blockerBox = ringBounds(bCcw);
  if (!cells.some((c) => boundsOverlap(ringBounds(c), blockerBox))) return cells;
  const parts = triangulateFace(bCcw, [], areaTol);
  let cur = cells;
  for (const part of parts) {
    const partBox = ringBounds(part);
    const next: ParcelRing[] = [];
    for (const c of cur) {
      if (!boundsOverlap(ringBounds(c), partBox)) {
        next.push(c);
        continue;
      }
      for (const piece of subtractConvexPolygon(c, part, areaTol)) next.push(piece);
    }
    cur = next;
    if (!cur.length) break;
  }
  return cur;
};

const clipFaceCellSetbacks = (
  outer: ParcelRing,
  initial: readonly ParcelRing[],
  kept: readonly PlanarEdge[],
  vertices: ReadonlyMap<string, Pt2>,
  setbackM: number,
  areaTol: number,
): { readonly cells: readonly ParcelRing[]; readonly clipped: number } => {
  const before = initial.reduce((s, c) => s + ringArea(c), 0);
  const faceBox = ringBounds(outer);
  let cells = initial;
  for (const e of kept) {
    const band = e.width * 0.5 + setbackM;
    if (band <= 0) continue;
    const pa = vertices.get(e.a)!;
    const pb = vertices.get(e.b)!;
    const edgeBox = {
      minX: Math.min(pa[0], pb[0]) - band,
      maxX: Math.max(pa[0], pb[0]) + band,
      minZ: Math.min(pa[1], pb[1]) - band,
      maxZ: Math.max(pa[1], pb[1]) + band,
    };
    if (!boundsOverlap(faceBox, edgeBox)) continue;
    const strip = corridorStrip(pa, pb, band);
    if (strip) cells = subtractAll(cells, strip, areaTol);
  }
  const after = cells.reduce((s, c) => s + ringArea(c), 0);
  return { cells, clipped: Math.max(0, before - after) };
};

const clipFaceProtected = (
  initial: readonly ParcelRing[],
  clipZones: readonly ProtectedAreaInput[],
  areaTol: number,
): { readonly cells: readonly ParcelRing[]; readonly clipped: number } => {
  if (!clipZones.length || !initial.length) return { cells: initial, clipped: 0 };
  const before = initial.reduce((s, c) => s + ringArea(c), 0);
  let cells = initial;
  for (const cz of clipZones) cells = subtractAll(cells, cz.ring, areaTol);
  const after = cells.reduce((s, c) => s + ringArea(c), 0);
  return { cells, clipped: Math.max(0, before - after) };
};

const buildCorridorFace = (
  o: TracedOuterRing,
  rawHoles: readonly TracedHoleRing[],
  extraHoles: readonly ProtectedAreaInput[],
  clipZones: readonly ProtectedAreaInput[],
  kept: readonly PlanarEdge[],
  vertices: ReadonlyMap<string, Pt2>,
  level: number,
  setbackM: number,
  tol: number,
  areaTol: number,
): CorridorFace | null => {
  const holes = rawHoles.map((h) => h.ring);
  for (const eh of extraHoles) {
    if (pointInRing(eh.ring[0]!, o.ring, tol)) holes.push(canonicalizeRing(eh.ring, 'cw', tol));
  }
  const grossArea = Math.max(0, o.area - holes.reduce((s, h) => s + ringArea(h), 0));
  let cells: readonly ParcelRing[] = triangulateFace(o.ring, holes, areaTol);
  let clippedSetbackArea = 0;
  if (setbackM > 0 || o.widths.some((w) => w > 0)) {
    const res = clipFaceCellSetbacks(o.ring, cells, kept, vertices, setbackM, areaTol);
    cells = res.cells;
    clippedSetbackArea = res.clipped;
  }
  const prot = clipFaceProtected(cells, clipZones, areaTol);
  cells = prot.cells;
  const area = cells.reduce((s, c) => s + ringArea(c), 0);
  if (area <= areaTol) return null;
  const boundarySegments: CorridorBoundarySegment[] = [];
  for (const ref of o.boundaryEdges) {
    const seg = makeBoundarySegment(ref, setbackM);
    if (seg) boundarySegments.push(seg);
  }
  for (const h of rawHoles) {
    for (const ref of h.boundaryEdges) {
      const seg = makeBoundarySegment(ref, setbackM);
      if (seg) boundarySegments.push(seg);
    }
  }
  boundarySegments.sort(compareBoundarySegments);
  return {
    id: ringId('face', o.ring, tol),
    outer: o.ring,
    holes,
    cells,
    area,
    grossArea,
    edgeIds: o.edgeIds,
    boundarySegments,
    level,
    clippedSetbackArea,
    clippedProtectedArea: prot.clipped,
  };
};

const extractPlaneFaces = (
  planeSegs: readonly NormalizedSeg[],
  protectedAreas: readonly ProtectedAreaInput[],
  setbackM: number,
  tol: number,
  areaTol: number,
  maxIntersections: number,
  source?: string,
) => {
  const level = planeSegs[0]!.level;
  const noded = nodePlaneSegments(planeSegs, tol, maxIntersections, source);
  const { kept, dangling } = pruneDanglingEdges(noded.edges);
  const { outerRings, holeRings } = traceHalfEdgeCycles(noded.vertices, kept, tol, areaTol);
  const sortedOuters = [...outerRings].sort((a, b) => a.area - b.area);
  const faceHoles = sortedOuters.map(() => [] as TracedHoleRing[]);
  for (const h of holeRings) {
    const ha = ringArea(h.ring);
    const ownerIdx = sortedOuters.findIndex(
      (o) => o.area > ha + areaTol && pointInRing(h.ring[0]!, o.ring, tol),
    );
    if (ownerIdx >= 0) faceHoles[ownerIdx]!.push(h);
  }
  const extraHoles = protectedAreas.filter((a) => a.kind === 'hole');
  const clipZones = protectedAreas.filter((a) => a.kind !== 'hole');
  const faces: CorridorFace[] = [];
  for (let i = 0; i < sortedOuters.length; i += 1) {
    const face = buildCorridorFace(
      sortedOuters[i]!,
      faceHoles[i]!,
      extraHoles,
      clipZones,
      kept,
      noded.vertices,
      level,
      setbackM,
      tol,
      areaTol,
    );
    if (face) faces.push(face);
  }
  return { faces, dangling, mergedCoincidentCount: noded.mergedCoincidentCount };
};

/**
 * Extracts bounded, hole-preserving, setback-clipped planar faces from directed corridor segments.
 * Grade-separated bridges and tunnels are recorded in `crossings` and never split surface faces.
 */
export const extractCorridorFaces = (
  segments: readonly CorridorSegmentInput[],
  options: FaceExtractionOptions = {},
): FaceExtractionResult => {
  const tol = options.snapTol ?? DEFAULT_SNAP_TOL;
  const areaTol = options.areaTol ?? DEFAULT_AREA_TOL;
  const setbackM = options.setbackM ?? 0;
  const protectedAreas = options.protectedAreas ?? [];
  if (!Number.isFinite(setbackM) || setbackM < 0) {
    throw new ParcelTopologyError('parcel.setback', `Invalid setback ${setbackM}`, options.source);
  }
  const normalized = normalizeSegments(
    segments,
    tol,
    options.maxSegments ?? DEFAULT_MAX_SEGMENTS,
    options.source,
  );
  for (const area of protectedAreas) assertSimpleRing(area.ring, area.id, tol, options.source);
  const crossings = detectGradeSeparatedCrossings(normalized, tol);
  const byPlane = new Map<string, NormalizedSeg[]>();
  for (const s of normalized) {
    if (s.kind === 'bridge' || s.kind === 'tunnel') continue;
    const list = byPlane.get(s.planeKey);
    if (list) list.push(s);
    else byPlane.set(s.planeKey, [s]);
  }
  const faces: CorridorFace[] = [];
  const allDangling = new Set<string>();
  let mergedCoincidentCount = 0;
  const maxIntersections = options.maxIntersections ?? DEFAULT_MAX_INTERSECTIONS;
  for (const planeKey of [...byPlane.keys()].sort()) {
    const res = extractPlaneFaces(
      byPlane.get(planeKey)!,
      protectedAreas,
      setbackM,
      tol,
      areaTol,
      maxIntersections,
      options.source,
    );
    faces.push(...res.faces);
    mergedCoincidentCount += res.mergedCoincidentCount;
    for (const d of res.dangling) allDangling.add(d);
  }
  faces.sort(
    (a, b) =>
      a.level - b.level ||
      a.outer[0]![0] - b.outer[0]![0] ||
      a.outer[0]![1] - b.outer[0]![1] ||
      b.area - a.area,
  );
  return {
    faces,
    crossings,
    danglingEdges: [...allDangling].sort(),
    mergedCoincidentCount,
    ...(options.source !== undefined ? { source: options.source } : {}),
  };
};
