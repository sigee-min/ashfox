interface SplinePoint {
  readonly x: number;
  readonly y: number;
}

/** Continentalness [-1..1] -> ocean shelf, broad coastal/meadow plain shelf, foothills, and plateaus. */
export const CONTINENTALNESS_SPLINE: readonly SplinePoint[] = [
  { x: -1.0, y: -1.0 },
  { x: -0.55, y: -0.82 },
  { x: -0.22, y: -0.26 },
  { x: -0.05, y: 0.0 },
  { x: 0.03, y: 0.04 },
  { x: 0.25, y: 0.072 },
  { x: 0.36, y: 0.16 },
  { x: 0.56, y: 0.44 },
  { x: 0.8, y: 0.78 },
  { x: 1.0, y: 1.0 },
];

/** Erosion [-1..1] -> relief amplitude multiplier (low erosion = jagged massifs, high = calm meadows). */
export const EROSION_SPLINE: readonly SplinePoint[] = [
  { x: -1.0, y: 1.32 },
  { x: -0.55, y: 1.06 },
  { x: -0.2, y: 0.68 },
  { x: 0.15, y: 0.24 },
  { x: 0.5, y: 0.06 },
  { x: 1.0, y: 0.03 },
];

/** Erosion [-1..1] -> massif pedestal uplift keeping mountain ranges elevated over valleys. */
export const EROSION_UPLIFT_SPLINE: readonly SplinePoint[] = [
  { x: -1.0, y: 0.34 },
  { x: -0.55, y: 0.25 },
  { x: -0.15, y: 0.11 },
  { x: 0.2, y: 0.02 },
  { x: 1.0, y: 0.0 },
];

/** Folded Peaks & Valleys [-1..1] -> incised U-valleys, broad flat benches, and sharp alpine crests. */
export const PV_SPLINE: readonly SplinePoint[] = [
  { x: -1.0, y: -0.24 },
  { x: -0.55, y: -0.05 },
  { x: -0.15, y: 0.0 },
  { x: 0.2, y: 0.05 },
  { x: 0.55, y: 0.54 },
  { x: 0.84, y: 0.88 },
  { x: 1.0, y: 1.0 },
];

/** Monumental alpine erosion amplitude spline for high-relief massifs. */
export const ALPINE_EROSION_SPLINE: readonly SplinePoint[] = [
  { x: -1.0, y: 1.62 },
  { x: -0.55, y: 1.18 },
  ...EROSION_SPLINE.slice(2),
];

/** Monumental massif pedestal uplift spline for high-relief alpine terrain. */
export const ALPINE_UPLIFT_SPLINE: readonly SplinePoint[] = [
  { x: -1.0, y: 0.48 },
  { x: -0.55, y: 0.28 },
  ...EROSION_UPLIFT_SPLINE.slice(2),
];

/** Sharpened alpine peak ridge spline for high-relief peaks and arêtes. */
export const ALPINE_PV_SPLINE: readonly SplinePoint[] = [
  ...PV_SPLINE.slice(0, 5),
  { x: 0.84, y: 0.92 },
  { x: 1.0, y: 1.12 },
];

/** Folds weirdness noise [-1..1] into continuous mountain chains and incised valleys (`1 - |3|w| - 2|`). */
export const foldPeaksValleys = (weirdness: number): number =>
  1 - Math.abs(3 * Math.abs(weirdness) - 2);

const knotSlope = (points: readonly SplinePoint[], idx: number, secant: number): number => {
  if (idx === 0) return secant;
  if (idx >= points.length - 1) return secant;
  const prev = points[idx - 1]!;
  const cur = points[idx]!;
  const next = points[idx + 1]!;
  const sPrev = (cur.y - prev.y) / Math.max(1e-8, cur.x - prev.x);
  const sNext = (next.y - cur.y) / Math.max(1e-8, next.x - cur.x);
  if (sPrev * sNext <= 0) return 0;
  return (2 * sPrev * sNext) / (sPrev + sNext);
};

/** Evaluates a piecewise monotone cubic Hermite spline LUT without overshoot or allocations. */
export const evalSpline = (points: readonly SplinePoint[], x: number): number => {
  const n = points.length;
  if (n === 0) return 0;
  if (n === 1 || x <= points[0]!.x) return points[0]!.y;
  const last = points[n - 1]!;
  if (x >= last.x) return last.y;
  let seg = n - 2;
  for (let i = 0; i < n - 1; i += 1) {
    if (x <= points[i + 1]!.x) {
      seg = i;
      break;
    }
  }
  const p0 = points[seg]!;
  const p1 = points[seg + 1]!;
  const dx = p1.x - p0.x;
  if (dx <= 1e-8) return p0.y;
  const secant = (p1.y - p0.y) / dx;
  const m0 = seg === 0 ? secant : knotSlope(points, seg, secant);
  const m1 = seg + 1 === n - 1 ? secant : knotSlope(points, seg + 1, secant);
  const t = (x - p0.x) / dx;
  const t2 = t * t;
  const t3 = t2 * t;
  return (
    (2 * t3 - 3 * t2 + 1) * p0.y +
    (t3 - 2 * t2 + t) * dx * m0 +
    (-2 * t3 + 3 * t2) * p1.y +
    (t3 - t2) * dx * m1
  );
};
