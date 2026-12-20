type EdgeInputPoint = readonly [number, number, number];

interface EdgeCadenceOptions {
  /** Arc-length spacing between successive stations in metres (must be finite and > 0). */
  readonly stepM: number;
  /** Signed lateral offset from canonical centerline (+right / -left) in metres. */
  readonly offsetM?: number;
  /** Initial arc-length phase from `insetM` inside `[0, stepM)` (or non-negative finite). */
  readonly phaseM?: number;
  /** Usable-boundary trim applied at each end of an open edge in metres (must be finite and >= 0). */
  readonly insetM?: number;
  /** Skip edges whose usable arc length is below `stepM * minFraction`. */
  readonly minFraction?: number;
  /**
   * When true (default), deterministically orient open polylines by endpoint XZ lexicographic
   * order so reversed vertex input or chunk visitation order produces identical IDs and poses.
   */
  readonly canonicalize?: boolean;
  /** Closed boundary loop with half-open `[0, perimeter)` ownership (never repeats seam vertex). */
  readonly closed?: boolean;
  /** Hard bound on emitted stations to keep candidate work strictly bounded. */
  readonly maxSamples?: number;
  /** Stable feature identity prefix (e.g. `<rule>:<edge>`). */
  readonly ownerId?: string;
}

interface EdgeCadenceSample {
  /** Stable world-space feature ID independent of chunk visitation order. */
  readonly id: string;
  /** Centerline station index along the canonical edge. */
  readonly index: number;
  /** Offset world XZ position `(center + right * offsetM)`. */
  readonly at: readonly [number, number];
  /** Centerline world XZ position before lateral offset. */
  readonly center: readonly [number, number];
  /** Interpolated centerline elevation in metres. */
  readonly y: number;
  /** Unit forward tangent along canonical edge direction in XZ. */
  readonly dir: readonly [number, number];
  /** Unit right normal `[-dir[1], dir[0]]` in XZ. */
  readonly right: readonly [number, number];
  /** Accumulated arc length in metres from the canonical start of the edge. */
  readonly dist: number;
  /** Total arc length of the edge in metres (before inset). */
  readonly totalLen: number;
  /** Sign of the applied lateral offset (`1` right, `-1` left, `0` centerline). */
  readonly side: 1 | -1 | 0;
  /** Owning segment index under half-open `[segStart, segEnd)` ownership. */
  readonly segmentIndex: number;
}

interface Segment {
  readonly index: number;
  readonly ax: number;
  readonly ay: number;
  readonly az: number;
  readonly vx: number;
  readonly vy: number;
  readonly vz: number;
  readonly len: number;
  readonly start: number;
  readonly end: number;
  readonly dirX: number;
  readonly dirZ: number;
}

const DEFAULT_MAX_SAMPLES = 8000;
const MIN_SEG_LEN_M = 1e-6;
const END_EPS_M = 1e-9;

const compareXz = (a: EdgeInputPoint, b: EdgeInputPoint): number => a[0] - b[0] || a[2] - b[2];

/** Returns a deterministically oriented open polyline copy (or original when already canonical). */
const canonicalizeEdgePoints = (points: readonly EdgeInputPoint[]): readonly EdgeInputPoint[] => {
  if (points.length < 2) return points;
  const cmp = compareXz(points[0]!, points[points.length - 1]!);
  if (cmp < 0) return points;
  if (cmp > 0) return [...points].reverse();
  // Symmetric endpoints: compare inward pairs so orientation stays completely deterministic.
  for (let i = 1, j = points.length - 2; i < j; i += 1, j -= 1) {
    const mid = compareXz(points[i]!, points[j]!);
    if (mid < 0) return points;
    if (mid > 0) return [...points].reverse();
  }
  return points;
};

const assertFinitePositive = (value: number, label: string): void => {
  if (!Number.isFinite(value) || value <= 0) {
    throw new Error(`${label} must be a positive finite number (got ${value})`);
  }
};

const assertFiniteNonNeg = (value: number, label: string): void => {
  if (!Number.isFinite(value) || value < 0) {
    throw new Error(`${label} must be a non-negative finite number (got ${value})`);
  }
};

const buildSegments = (points: readonly EdgeInputPoint[], closed: boolean): readonly Segment[] => {
  const count = closed ? points.length : points.length - 1;
  const segments: Segment[] = [];
  let acc = 0;
  for (let i = 0; i < count; i += 1) {
    const a = points[i]!;
    const b = points[(i + 1) % points.length]!;
    const vx = b[0] - a[0];
    const vy = b[1] - a[1];
    const vz = b[2] - a[2];
    const len = Math.hypot(vx, vz);
    if (len <= MIN_SEG_LEN_M) continue;
    segments.push({
      index: i,
      ax: a[0],
      ay: a[1],
      az: a[2],
      vx,
      vy,
      vz,
      len,
      start: acc,
      end: acc + len,
      dirX: vx / len,
      dirZ: vz / len,
    });
    acc += len;
  }
  return segments;
};

/** Exact accumulated XZ arc length of a polyline in metres. */
export const edgeArcLength = (points: readonly EdgeInputPoint[], closed = false): number => {
  const segments = buildSegments(points, closed);
  return segments.length === 0 ? 0 : segments[segments.length - 1]!.end;
};

const sideSign = (offsetM: number): 1 | -1 | 0 => (offsetM > 0 ? 1 : offsetM < 0 ? -1 : 0);

const emitSample = (
  seg: Segment,
  dist: number,
  totalLen: number,
  index: number,
  offsetM: number,
  ownerId: string,
): EdgeCadenceSample => {
  const t = Math.max(0, Math.min(1, (dist - seg.start) / seg.len));
  const cx = seg.ax + seg.vx * t;
  const cy = seg.ay + seg.vy * t;
  const cz = seg.az + seg.vz * t;
  const rx = -seg.dirZ;
  const rz = seg.dirX;
  return {
    id: `${ownerId}:${index}`,
    index,
    at: [cx + rx * offsetM, cz + rz * offsetM],
    center: [cx, cz],
    y: cy,
    dir: [seg.dirX, seg.dirZ],
    right: [rx, rz],
    dist,
    totalLen,
    side: sideSign(offsetM),
    segmentIndex: seg.index,
  };
};

const sampleSegments = (
  segments: readonly Segment[],
  totalLen: number,
  usableStart: number,
  usableEnd: number,
  inclusiveEnd: boolean,
  opts: EdgeCadenceOptions,
): readonly EdgeCadenceSample[] => {
  const stepM = opts.stepM;
  const offsetM = opts.offsetM ?? 0;
  const phaseM = opts.phaseM ?? 0;
  const maxSamples = Math.max(0, Math.floor(opts.maxSamples ?? DEFAULT_MAX_SAMPLES));
  const ownerId = opts.ownerId ?? 'edge';
  const usableLen = usableEnd - usableStart;
  if (segments.length === 0 || maxSamples === 0 || usableLen < -END_EPS_M) return [];
  if (opts.minFraction !== undefined && usableLen < stepM * opts.minFraction) return [];

  const first = usableStart + phaseM;
  const out: EdgeCadenceSample[] = [];
  let segCursor = 0;
  for (let idx = 0; out.length < maxSamples; idx += 1) {
    const d = first + idx * stepM;
    const pastEnd = inclusiveEnd ? d > usableEnd + END_EPS_M : d >= usableEnd - END_EPS_M;
    if (pastEnd) break;
    // Half-open ownership `[seg.start, seg.end)` prevents duplicated join vertices.
    while (segCursor + 1 < segments.length && d >= segments[segCursor]!.end - END_EPS_M) {
      segCursor += 1;
    }
    const seg = segments[segCursor]!;
    out.push(emitSample(seg, d, totalLen, idx, offsetM, ownerId));
  }
  return out;
};

/**
 * Samples stations along an open multisegment polyline by accumulated arc length.
 * Joins use half-open segment ownership `[start, end)` so shared vertices are never emitted twice,
 * and `insetM` trims both ends before placing the first station.
 */
export const sampleEdgeCadence = (
  rawPoints: readonly EdgeInputPoint[],
  opts: EdgeCadenceOptions,
): readonly EdgeCadenceSample[] => {
  assertFinitePositive(opts.stepM, 'along_edge step');
  const offsetM = opts.offsetM ?? 0;
  const phaseM = opts.phaseM ?? 0;
  const insetM = opts.insetM ?? 0;
  if (!Number.isFinite(offsetM)) {
    throw new Error(`along_edge offset must be finite (got ${offsetM})`);
  }
  assertFiniteNonNeg(phaseM, 'along_edge phase');
  assertFiniteNonNeg(insetM, 'along_edge inset');
  const closed = opts.closed === true;
  if (rawPoints.length < (closed ? 3 : 2)) return [];
  const points =
    !closed && (opts.canonicalize ?? true) ? canonicalizeEdgePoints(rawPoints) : rawPoints;
  const segments = buildSegments(points, closed);
  if (segments.length === 0) return [];
  const totalLen = segments[segments.length - 1]!.end;
  if (closed) {
    return sampleSegments(segments, totalLen, 0, totalLen, false, opts);
  }
  const usableStart = insetM;
  const usableEnd = totalLen - insetM;
  if (usableEnd < usableStart - END_EPS_M) return [];
  return sampleSegments(segments, totalLen, usableStart, usableEnd, true, opts);
};

/** Samples a single interpolated frame at arc-length fraction `fraction` in `[0, 1]`. */
export const sampleEdgeAtFraction = (
  rawPoints: readonly EdgeInputPoint[],
  fraction: number,
  canonicalize = false,
): {
  readonly at: readonly [number, number];
  readonly y: number;
  readonly dir: readonly [number, number];
} | null => {
  if (!Number.isFinite(fraction) || rawPoints.length < 2) return null;
  const points = canonicalize ? canonicalizeEdgePoints(rawPoints) : rawPoints;
  const segments = buildSegments(points, false);
  if (segments.length === 0) return null;
  const totalLen = segments[segments.length - 1]!.end;
  const target = Math.max(0, Math.min(1, fraction)) * totalLen;
  let seg = segments[segments.length - 1]!;
  for (const s of segments) {
    if (target < s.end - END_EPS_M) {
      seg = s;
      break;
    }
  }
  const t = Math.max(0, Math.min(1, (target - seg.start) / seg.len));
  return {
    at: [seg.ax + seg.vx * t, seg.az + seg.vz * t],
    y: seg.ay + seg.vy * t,
    dir: [seg.dirX, seg.dirZ],
  };
};
