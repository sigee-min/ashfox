import { clamp01, smoothstep01 } from '@ashfox/internal-contracts';
import type { CurveSpec, TransformKeyframe } from './contract';
import type { Vec3 } from '../model/identity';
import { keySample, trackClock } from './timing';

const EPS = 1e-9;

const cubicBezierCoord = (u: number, p1: number, p2: number): number => {
  const inv = 1 - u;
  return 3 * inv * inv * u * p1 + 3 * inv * u * u * p2 + u * u * u;
};

const cubicBezierDeriv = (u: number, p1: number, p2: number): number => {
  const inv = 1 - u;
  return 3 * inv * inv * p1 + 6 * inv * u * (p2 - p1) + 3 * u * u * (1 - p2);
};

/** Evaluate standard CSS/Blender cubic-bezier(x1, y1, x2, y2) easing for t in [0, 1]. */
const evalCubicBezier = (t: number, x1: number, y1: number, x2: number, y2: number): number => {
  if (t <= 0) return 0;
  if (t >= 1) return 1;
  let u = t;
  for (let i = 0; i < 6; i += 1) {
    const err = cubicBezierCoord(u, x1, x2) - t;
    if (Math.abs(err) < 1e-7) return cubicBezierCoord(u, y1, y2);
    const deriv = cubicBezierDeriv(u, x1, x2);
    if (Math.abs(deriv) < 1e-6) break;
    u = clamp01(u - err / deriv);
  }
  let lo = 0;
  let hi = 1;
  u = t;
  for (let i = 0; i < 16; i += 1) {
    const x = cubicBezierCoord(u, x1, x2);
    if (Math.abs(x - t) < 1e-7) break;
    if (x < t) lo = u;
    else hi = u;
    u = 0.5 * (lo + hi);
  }
  return cubicBezierCoord(u, y1, y2);
};

const evalBounce = (t: number): number => {
  const n1 = 7.5625;
  const d1 = 2.75;
  if (t < 1 / d1) return n1 * t * t;
  if (t < 2 / d1) {
    const x = t - 1.5 / d1;
    return n1 * x * x + 0.75;
  }
  if (t < 2.5 / d1) {
    const x = t - 2.25 / d1;
    return n1 * x * x + 0.9375;
  }
  const x = t - 2.625 / d1;
  return n1 * x * x + 0.984375;
};

const evalElastic = (t: number): number => {
  if (t <= 0) return 0;
  if (t >= 1) return 1;
  const c4 = (2 * Math.PI) / 3;
  return Math.pow(2, -10 * t) * Math.sin((t * 10 - 0.75) * c4) + 1;
};

const evalAnticipate = (t: number, amount: number): number => {
  const s = Math.max(0.05, amount) * 5.0;
  return t * t * ((s + 1) * t - s);
};

const evalOvershoot = (t: number, amount: number): number => {
  const s = Math.max(0.05, amount) * 5.0;
  const u = t - 1;
  return 1 + u * u * ((s + 1) * u + s);
};

/** Evaluate a CurveSpec on normalized segment progress t in [0, 1]. */
export const evaluateCurve = (curve: CurveSpec | undefined, t: number): number => {
  const u = clamp01(t);
  if (!curve || curve.kind === 'linear') return u;
  switch (curve.kind) {
    case 'step':
      return u >= 1 ? 1 : 0;
    case 'smooth':
    case 'ease_in_out':
      return smoothstep01(u);
    case 'ease_in':
      return u * u * u;
    case 'ease_out':
      return 1 - (1 - u) * (1 - u) * (1 - u);
    case 'snap':
      return 1 - Math.pow(1 - u, 5);
    case 'cubic': {
      const p = curve.params ?? [0.25, 0.1, 0.25, 1];
      return evalCubicBezier(u, p[0] ?? 0.25, p[1] ?? 0.1, p[2] ?? 0.25, p[3] ?? 1);
    }
    case 'anticipate':
      return evalAnticipate(u, curve.params?.[0] ?? 0.35);
    case 'overshoot':
      return evalOvershoot(u, curve.params?.[0] ?? 0.25);
    case 'bounce':
      return evalBounce(u);
    case 'elastic':
      return evalElastic(u);
  }
};

const computeInitialSlope = (prevDelta: number, nextDelta: number): number => {
  if (prevDelta * nextDelta <= 0) return 0;
  return 0.5 * (prevDelta + nextDelta);
};

const clampMonotoneInterval = (
  tangents: number[],
  idxA: number,
  idxB: number,
  delta: number,
): void => {
  if (Math.abs(delta) <= EPS) {
    tangents[idxA] = 0;
    tangents[idxB] = 0;
    return;
  }
  const alpha = tangents[idxA]! / delta;
  const beta = tangents[idxB]! / delta;
  const sq = alpha * alpha + beta * beta;
  if (sq <= 9) return;
  const scale = 3 / Math.sqrt(sq);
  tangents[idxA] = scale * alpha * delta;
  tangents[idxB] = scale * beta * delta;
};

const fillCyclicTangents = (tangents: number[], deltas: readonly number[]): void => {
  const intervals = deltas.length;
  for (let i = 0; i < intervals; i += 1) {
    const prevD = deltas[(i - 1 + intervals) % intervals]!;
    const nextD = deltas[i]!;
    tangents[i] = computeInitialSlope(prevD, nextD);
  }
  for (let pass = 0; pass < 2; pass += 1) {
    for (let i = 0; i < intervals; i += 1) {
      clampMonotoneInterval(tangents, i, (i + 1) % intervals, deltas[i]!);
    }
  }
  tangents[intervals] = tangents[0]!;
};

/**
 * Fritsch-Carlson monotone cubic Hermite tangents.
 * Guarantees zero hold-overshoot and exact C1 loop boundary continuity when cyclic=true.
 */
const computeMonotoneSlopes = (
  times: readonly number[],
  values: readonly number[],
  cyclic: boolean,
  duration: number,
): readonly number[] => {
  const n = times.length;
  if (n < 2) return values.map(() => 0);
  const intervals = n - 1;
  const deltas: number[] = [];
  for (let i = 0; i < intervals; i += 1) {
    const dt = times[i + 1]! - times[i]!;
    deltas.push(dt > EPS ? (values[i + 1]! - values[i]!) / dt : 0);
  }

  const tangents = new Array<number>(n).fill(0);
  const loopClosed = cyclic && Math.abs(values[0]! - values[n - 1]!) <= 1e-5;
  const edgeHold = times[0]! > EPS || duration - times[n - 1]! > EPS;
  if (loopClosed && !edgeHold) {
    fillCyclicTangents(tangents, deltas);
    return tangents;
  }

  // A closed curve meets a stationary wrap interval when either edge holds.
  tangents[0] = loopClosed ? 0 : deltas[0]!;
  tangents[n - 1] = loopClosed ? 0 : deltas[intervals - 1]!;
  for (let i = 1; i < intervals; i += 1) {
    tangents[i] = computeInitialSlope(deltas[i - 1]!, deltas[i]!);
  }
  for (let i = 0; i < intervals; i += 1) {
    clampMonotoneInterval(tangents, i, i + 1, deltas[i]!);
  }
  return tangents;
};

const evalHermite = (
  y0: number,
  y1: number,
  m0: number,
  m1: number,
  dt: number,
  u: number,
): number => {
  const u2 = u * u;
  const u3 = u2 * u;
  const h00 = 2 * u3 - 3 * u2 + 1;
  const h10 = u3 - 2 * u2 + u;
  const h01 = -2 * u3 + 3 * u2;
  const h11 = u3 - u2;
  return h00 * y0 + h10 * dt * m0 + h01 * y1 + h11 * dt * m1;
};

export type Vec3Sampler = (time: number, antiphase?: boolean) => Vec3;

interface PreparedVec3Key {
  readonly time: number;
  readonly value: Vec3;
  readonly curve?: CurveSpec;
}

type Vec3Tangents = readonly [readonly number[], readonly number[], readonly number[]];

const samplePreparedVec3 = (
  sorted: readonly PreparedVec3Key[],
  tangents: Vec3Tangents | null,
  idx: number,
  u: number,
): Vec3 => {
  const a = sorted[idx]!;
  if (u === 0 || a.curve?.kind === 'step') return a.value;
  const b = sorted[idx + 1]!;
  if (a.curve?.kind === 'smooth' && tangents) {
    const dt = b.time - a.time;
    return [
      evalHermite(a.value[0], b.value[0], tangents[0][idx]!, tangents[0][idx + 1]!, dt, u),
      evalHermite(a.value[1], b.value[1], tangents[1][idx]!, tangents[1][idx + 1]!, dt, u),
      evalHermite(a.value[2], b.value[2], tangents[2][idx]!, tangents[2][idx + 1]!, dt, u),
    ];
  }
  const eased = evaluateCurve(a.curve, u);
  return [
    a.value[0] + (b.value[0] - a.value[0]) * eased,
    a.value[1] + (b.value[1] - a.value[1]) * eased,
    a.value[2] + (b.value[2] - a.value[2]) * eased,
  ];
};

/** Prepare sorted Vec3 keys and per-axis monotone Hermite tangents once per track. */
export const prepareVec3Curve = (
  keys: readonly TransformKeyframe[],
  defaultValue: Vec3,
  loop = false,
  duration?: number,
): Vec3Sampler => {
  if (keys.length === 0) {
    const fallback: Vec3 = Object.freeze([defaultValue[0], defaultValue[1], defaultValue[2]]);
    return () => fallback;
  }
  const sorted: readonly PreparedVec3Key[] = keys
    .map((k) => {
      const val = k.value;
      const curve = k.curve;
      const params = curve?.params;
      return {
        time: k.time,
        value: Object.freeze([val[0], val[1], val[2]] as Vec3),
        curve: curve && { kind: curve.kind, params: params && [...params] },
      };
    })
    .sort((a, b) => a.time - b.time);
  if (sorted.length === 1) {
    const value = sorted[0]!.value;
    return () => value;
  }
  const total = duration ?? sorted[sorted.length - 1]!.time;
  const hasSmooth = sorted.slice(0, -1).some((k) => k.curve?.kind === 'smooth');
  const times = hasSmooth ? sorted.map((k) => k.time) : [];
  const slopes = (axis: 0 | 1 | 2) =>
    computeMonotoneSlopes(
      times,
      sorted.map((k) => k.value[axis]),
      loop,
      total,
    );
  const tangents: Vec3Tangents | null = hasSmooth ? [slopes(0), slopes(1), slopes(2)] : null;
  const directClock = trackClock(total, loop);
  const mirroredClock = trackClock(total, loop, true);
  return (time, antiphase) => {
    const { index, progress } = keySample(
      sorted,
      (antiphase ? mirroredClock : directClock).sample(time),
    );
    return samplePreparedVec3(sorted, tangents, index, progress);
  };
};
