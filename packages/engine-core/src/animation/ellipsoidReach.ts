import { add3, dot3, length3, normalize3, scale3, sub3 } from '../math/vec3';
import type { Vec3 } from '../model/identity';

const NON_UNIFORM_CURVE_STEPS = 64;
const NON_UNIFORM_BISECT_ITERS = 40;

export const clampCos = (v: number): number => Math.max(-1, Math.min(1, v));

export const computeSoftReach = (
  dist: number,
  minReach: number,
  maxReach: number,
  softScale: number,
): { readonly reach: number; readonly clamped: boolean } => {
  if (softScale >= 1) {
    if (dist <= minReach) return { reach: minReach, clamped: dist < minReach };
    if (dist >= maxReach) return { reach: maxReach, clamped: dist > maxReach };
    return { reach: dist, clamped: false };
  }
  const softDist = maxReach * Math.min(0.995, Math.max(0.85, softScale));
  if (dist <= minReach) return { reach: minReach, clamped: true };
  if (dist <= softDist) return { reach: dist, clamped: false };
  const margin = Math.max(1e-4, maxReach - softDist);
  const soft = softDist + margin * (1 - Math.exp(-(dist - softDist) / margin));
  return { reach: Math.min(maxReach, soft), clamped: true };
};

export const orthogonalPole = (dir: Vec3, poleDir: Vec3, fallbackPole?: Vec3): Vec3 => {
  const proj = dot3(poleDir, dir);
  const perp = sub3(poleDir, scale3(dir, proj));
  if (length3(perp) > 1e-4) return normalize3(perp);
  if (fallbackPole) {
    const fbPerp = sub3(fallbackPole, scale3(dir, dot3(fallbackPole, dir)));
    if (length3(fbPerp) > 1e-4) return normalize3(fbPerp);
  }
  const fallback: Vec3 = Math.abs(dir[2]) < 0.9 ? [0, 0, -1] : [1, 0, 0];
  return normalize3(sub3(fallback, scale3(dir, dot3(fallback, dir))));
};

const bisectRoot = (
  fn: (x: number) => number,
  loInit: number,
  hiInit: number,
  fLoInit: number,
): number => {
  let lo = loInit;
  let hi = hiInit;
  let fLo = fLoInit;
  for (let iter = 0; iter < NON_UNIFORM_BISECT_ITERS; iter += 1) {
    const mid = 0.5 * (lo + hi);
    const fMid = fn(mid);
    if (fLo * fMid <= 0) hi = mid;
    else {
      lo = mid;
      fLo = fMid;
    }
  }
  return 0.5 * (lo + hi);
};

const partitionBoundAxes = (
  h: Vec3,
  hBound: number,
  tieTol: number,
): { readonly tied: readonly (0 | 1 | 2)[]; readonly other: readonly (0 | 1 | 2)[] } => {
  const tied: (0 | 1 | 2)[] = [];
  const other: (0 | 1 | 2)[] = [];
  for (const i of [0, 1, 2] as const) {
    if (Math.abs(h[i] - hBound) <= tieTol) tied.push(i);
    else other.push(i);
  }
  return { tied, other };
};

const pickPoleAxis = (tied: readonly (0 | 1 | 2)[], poleHint: Vec3): 0 | 1 | 2 => {
  let pick = tied[0]!;
  for (const i of tied) {
    if (Math.abs(poleHint[i]) > Math.abs(poleHint[pick])) pick = i;
  }
  return pick;
};

const tryHardCaseExtremum = (
  h: Vec3,
  b: Vec3,
  hBound: number,
  tied: readonly (0 | 1 | 2)[],
  other: readonly (0 | 1 | 2)[],
  bNorm: number,
  poleHint: Vec3,
): Vec3 | null => {
  const tiedBNormSq = tied.reduce<number>((sum, i) => sum + b[i] * b[i], 0);
  if (tiedBNormSq > 1e-24 * Math.max(1, bNorm * bNorm)) return null;
  const d: [number, number, number] = [0, 0, 0];
  let sumSq = 0;
  for (const i of other) {
    d[i] = -b[i] / (h[i] - hBound);
    sumSq += d[i] * d[i];
  }
  if (sumSq > 1 + 1e-12) return null;
  const pick = pickPoleAxis(tied, poleHint);
  const sign = poleHint[pick] >= 0 ? 1 : -1;
  d[pick] = sign * Math.sqrt(Math.max(0, 1 - sumSq));
  return normalize3(d);
};

const bracketSecularLambda = (
  normSqAt: (lam: number) => number,
  hBound: number,
  mode: 'min' | 'max',
  stepBound: number,
  minDelta: number,
): readonly [number, number] => {
  const dir = mode === 'max' ? 1 : -1;
  let delta = stepBound;
  for (let i = 0; i < 80 && normSqAt(hBound + dir * delta) < 1 && delta > minDelta; i += 1) {
    delta *= 0.5;
  }
  return mode === 'max'
    ? [hBound + delta, hBound + stepBound]
    : [hBound - stepBound, hBound - delta];
};

const bisectSecularLambda = (
  normSqAt: (lam: number) => number,
  loInit: number,
  hiInit: number,
  mode: 'min' | 'max',
): number => {
  let lo = loInit;
  let hi = hiInit;
  const isMax = mode === 'max';
  for (let iter = 0; iter < 60; iter += 1) {
    const mid = 0.5 * (lo + hi);
    const moveLo = normSqAt(mid) > 1 === isMax;
    if (moveLo) lo = mid;
    else hi = mid;
  }
  return 0.5 * (lo + hi);
};

/**
 * Global minimizer or maximizer of `||c + diag(a) * d||` over `||d|| = 1` via the
 * Moré-Sorensen trust-region secular equation `(diag(a^2) - lambda I) d = -diag(a) c`.
 */
export const solveEllipsoidReachExtremum = (
  c: Vec3,
  a: Vec3,
  mode: 'min' | 'max',
  poleHint: Vec3,
): Vec3 => {
  const h: Vec3 = [a[0] * a[0], a[1] * a[1], a[2] * a[2]];
  const b: Vec3 = [a[0] * c[0], a[1] * c[1], a[2] * c[2]];
  const hMax = Math.max(h[0], h[1], h[2]);
  const hBound = mode === 'max' ? hMax : Math.min(h[0], h[1], h[2]);
  const bNorm = Math.hypot(b[0], b[1], b[2]);
  const { tied, other } = partitionBoundAxes(h, hBound, 1e-12 * Math.max(1, hMax));
  const hardCase = tryHardCaseExtremum(h, b, hBound, tied, other, bNorm, poleHint);
  if (hardCase) return hardCase;
  const normSqAt = (lam: number): number => {
    const d0 = b[0] / (h[0] - lam);
    const d1 = b[1] / (h[1] - lam);
    const d2 = b[2] / (h[2] - lam);
    return d0 * d0 + d1 * d1 + d2 * d2;
  };
  const [lo, hi] = bracketSecularLambda(
    normSqAt,
    hBound,
    mode,
    Math.max(bNorm, 1e-9),
    1e-15 * Math.max(1, hMax),
  );
  const lam = bisectSecularLambda(normSqAt, lo, hi, mode);
  return normalize3([-b[0] / (h[0] - lam), -b[1] / (h[1] - lam), -b[2] / (h[2] - lam)]);
};

const slerpUnitDir = (from: Vec3, to: Vec3, s: number, fallbackAxis: Vec3): Vec3 => {
  const cosA = clampCos(dot3(from, to));
  if (cosA > 1 - 1e-12) return from;
  if (cosA < -1 + 1e-6) {
    const mid = orthogonalPole(from, fallbackAxis);
    const ang = s * Math.PI;
    return add3(scale3(from, Math.cos(ang)), scale3(mid, Math.sin(ang)));
  }
  const theta = Math.acos(cosA);
  const sinT = Math.sin(theta);
  return normalize3(
    add3(scale3(from, Math.sin((1 - s) * theta) / sinT), scale3(to, Math.sin(s * theta) / sinT)),
  );
};

const samplePlaneReach = (
  lowerDirAt: (theta: number) => Vec3,
  reachLenFor: (dir: Vec3) => number,
  step: number,
): { readonly lens: readonly number[]; readonly minIdx: number; readonly maxIdx: number } => {
  const lens = Array.from({ length: NON_UNIFORM_CURVE_STEPS + 1 }, (_, k) =>
    reachLenFor(lowerDirAt(k * step)),
  );
  let minIdx = 0;
  let maxIdx = 0;
  for (let k = 1; k <= NON_UNIFORM_CURVE_STEPS; k += 1) {
    if (lens[k]! < lens[minIdx]!) minIdx = k;
    if (lens[k]! > lens[maxIdx]!) maxIdx = k;
  }
  return { lens, minIdx, maxIdx };
};

export const solveLowerDirectionForReach = (
  lowerDirAt: (theta: number) => Vec3,
  reachLenFor: (dir: Vec3) => number,
  dMin: Vec3,
  dMax: Vec3,
  dist: number,
  softScale: number,
  fallbackAxis: Vec3,
): Vec3 => {
  const globalMin = reachLenFor(dMin);
  const globalMax = reachLenFor(dMax);
  if (globalMax - globalMin <= 2e-4) return dMax;
  const { reach } = computeSoftReach(dist, globalMin + 1e-4, globalMax - 1e-4, softScale);
  const step = Math.PI / NON_UNIFORM_CURVE_STEPS;
  const { lens, minIdx, maxIdx } = samplePlaneReach(lowerDirAt, reachLenFor, step);
  const bracket = lens.findIndex(
    (v, k) => k < NON_UNIFORM_CURVE_STEPS && (v - reach) * (lens[k + 1]! - reach) <= 0,
  );
  if (bracket >= 0) {
    const theta = bisectRoot(
      (t) => reachLenFor(lowerDirAt(t)) - reach,
      bracket * step,
      (bracket + 1) * step,
      lens[bracket]! - reach,
    );
    return lowerDirAt(theta);
  }
  const overMax = reach > lens[maxIdx]!;
  const fromDir = lowerDirAt((overMax ? maxIdx : minIdx) * step);
  const toDir = overMax ? dMax : dMin;
  const f0 = reachLenFor(fromDir) - reach;
  const f1 = reachLenFor(toDir) - reach;
  if (f0 * f1 > 0) return toDir;
  const s = bisectRoot(
    (u) => reachLenFor(slerpUnitDir(fromDir, toDir, u, fallbackAxis)) - reach,
    0,
    1,
    f0,
  );
  return slerpUnitDir(fromDir, toDir, s, fallbackAxis);
};
