import { clamp01, smoothstep01 } from '@ashfox/internal-contracts';
import type { CurveSpec, TransformKeyframe } from './contract';
import type { Vec3 } from '../model/identity';
import { keySample, trackClock } from './timing';

const EPS = 1e-9;

const cubicCoord = (u: number, p1: number, p2: number): number => {
  const inv = 1 - u;
  return 3 * inv * inv * u * p1 + 3 * inv * u * u * p2 + u * u * u;
};

const evalCubicBezier = (u: number, params: readonly number[] | undefined): number => {
  if (u <= 0 || u >= 1) return u;
  const p = params ?? [0.25, 0.1, 0.25, 1];
  const [x1, y1, x2, y2] = [p[0] ?? 0.25, p[1] ?? 0.1, p[2] ?? 0.25, p[3] ?? 1];
  let s = u;
  for (let i = 0; i < 6; i += 1) {
    const err = cubicCoord(s, x1, x2) - u;
    if (Math.abs(err) < 1e-7) return cubicCoord(s, y1, y2);
    const inv = 1 - s;
    const deriv = 3 * inv * inv * x1 + 6 * inv * s * (x2 - x1) + 3 * s * s * (1 - x2);
    if (Math.abs(deriv) < 1e-6) break;
    s = clamp01(s - err / deriv);
  }
  let lo = 0;
  let hi = 1;
  s = u;
  for (let i = 0; i < 16; i += 1) {
    const x = cubicCoord(s, x1, x2);
    if (Math.abs(x - u) < 1e-7) break;
    if (x < u) lo = s;
    else hi = s;
    s = 0.5 * (lo + hi);
  }
  return cubicCoord(s, y1, y2);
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
    case 'cubic':
      return evalCubicBezier(u, curve.params);
    case 'anticipate': {
      const s = Math.max(0.05, curve.params?.[0] ?? 0.35) * 5.0;
      return u * u * ((s + 1) * u - s);
    }
    case 'overshoot': {
      const s = Math.max(0.05, curve.params?.[0] ?? 0.25) * 5.0;
      const v = u - 1;
      return 1 + v * v * ((s + 1) * v + s);
    }
    case 'bounce': {
      const n1 = 7.5625;
      const d1 = 2.75;
      if (u < 1 / d1) return n1 * u * u;
      if (u < 2 / d1) {
        const x = u - 1.5 / d1;
        return n1 * x * x + 0.75;
      }
      if (u < 2.5 / d1) {
        const x = u - 2.25 / d1;
        return n1 * x * x + 0.9375;
      }
      const x = u - 2.625 / d1;
      return n1 * x * x + 0.984375;
    }
    case 'elastic':
      return u <= 0 || u >= 1
        ? u
        : Math.pow(2, -10 * u) * Math.sin((u * 10 - 0.75) * ((2 * Math.PI) / 3)) + 1;
  }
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
  const deltas = Array.from({ length: intervals }, (_, i) => {
    const dt = times[i + 1]! - times[i]!;
    return dt > EPS ? (values[i + 1]! - values[i]!) / dt : 0;
  });
  const tangents = new Array<number>(n).fill(0);
  const loopClosed = cyclic && Math.abs(values[0]! - values[n - 1]!) <= 1e-5;
  const slope = (a: number, b: number) => (a * b <= 0 ? 0 : 0.5 * (a + b));
  if (loopClosed && times[0]! <= EPS && duration - times[n - 1]! <= EPS) {
    for (let i = 0; i < intervals; i += 1) {
      tangents[i] = slope(deltas[(i - 1 + intervals) % intervals]!, deltas[i]!);
    }
    for (let pass = 0; pass < 2; pass += 1) {
      for (let i = 0; i < intervals; i += 1) {
        clampMonotoneInterval(tangents, i, (i + 1) % intervals, deltas[i]!);
      }
    }
    tangents[intervals] = tangents[0]!;
    return tangents;
  }
  tangents[0] = loopClosed ? 0 : deltas[0]!;
  tangents[n - 1] = loopClosed ? 0 : deltas[intervals - 1]!;
  for (let i = 1; i < intervals; i += 1) tangents[i] = slope(deltas[i - 1]!, deltas[i]!);
  for (let i = 0; i < intervals; i += 1) clampMonotoneInterval(tangents, i, i + 1, deltas[i]!);
  return tangents;
};

export type Vec3Sampler = (time: number, antiphase?: boolean) => Vec3;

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
  const sorted = keys
    .map((k) => ({
      time: k.time,
      value: Object.freeze([k.value[0], k.value[1], k.value[2]] as Vec3),
      curve: k.curve && { kind: k.curve.kind, params: k.curve.params && [...k.curve.params] },
    }))
    .sort((a, b) => a.time - b.time);
  if (sorted.length === 1) {
    const value = sorted[0]!.value;
    return () => value;
  }
  const total = duration ?? sorted[sorted.length - 1]!.time;
  const hasSmooth = sorted.slice(0, -1).some((k) => k.curve?.kind === 'smooth');
  const times = hasSmooth ? sorted.map((k) => k.time) : [];
  const tangents = hasSmooth
    ? ([0, 1, 2] as const).map((axis) =>
        computeMonotoneSlopes(
          times,
          sorted.map((k) => k.value[axis]),
          loop,
          total,
        ),
      )
    : null;
  const directClock = trackClock(total, loop);
  const mirroredClock = trackClock(total, loop, true);
  return (time, antiphase) => {
    const { index, progress: u } = keySample(
      sorted,
      (antiphase ? mirroredClock : directClock).sample(time),
    );
    const a = sorted[index]!;
    if (u === 0 || a.curve?.kind === 'step') return a.value;
    const b = sorted[index + 1]!;
    if (a.curve?.kind === 'smooth' && tangents) {
      const dt = b.time - a.time;
      const u2 = u * u;
      const u3 = u2 * u;
      const [h00, h10, h01, h11] = [
        2 * u3 - 3 * u2 + 1,
        u3 - 2 * u2 + u,
        -2 * u3 + 3 * u2,
        u3 - u2,
      ];
      const h = (axis: 0 | 1 | 2) =>
        h00 * a.value[axis] +
        h10 * dt * tangents[axis][index]! +
        h01 * b.value[axis] +
        h11 * dt * tangents[axis][index + 1]!;
      return [h(0), h(1), h(2)];
    }
    const eased = evaluateCurve(a.curve, u);
    return [
      a.value[0] + (b.value[0] - a.value[0]) * eased,
      a.value[1] + (b.value[1] - a.value[1]) * eased,
      a.value[2] + (b.value[2] - a.value[2]) * eased,
    ];
  };
};
