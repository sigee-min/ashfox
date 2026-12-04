import type { Vec3 } from '../model/identity';
import type { VfxQuat } from './contract';

/**
 * Ramer-Douglas-Peucker over a time-sampled track. The error of dropping a key is measured
 * against what a LINEAR sampler would play at that key's time (interpolation by time, not the
 * closest point of the value-space segment), so timing such as a size-over-life ease survives.
 */
const rdpIndices = <T>(
  times: readonly number[],
  items: readonly T[],
  start: number,
  end: number,
  epsilon: number,
  dist: (mid: T, a: T, b: T, frac: number) => number,
  keep: Uint8Array,
): void => {
  if (end - start <= 1) return;
  let maxDist = -1;
  let splitIndex = -1;
  const a = items[start]!;
  const b = items[end]!;
  const span = Math.max(1e-12, times[end]! - times[start]!);
  for (let i = start + 1; i < end; i += 1) {
    const d = dist(items[i]!, a, b, (times[i]! - times[start]!) / span);
    if (d > maxDist) {
      maxDist = d;
      splitIndex = i;
    }
  }
  if (maxDist > epsilon && splitIndex > start) {
    keep[splitIndex] = 1;
    rdpIndices(times, items, start, splitIndex, epsilon, dist, keep);
    rdpIndices(times, items, splitIndex, end, epsilon, dist, keep);
  }
};

const simplify = <T>(
  times: readonly number[],
  values: readonly T[],
  epsilon: number,
  dist: (mid: T, a: T, b: T, frac: number) => number,
): { readonly times: readonly number[]; readonly values: readonly T[] } => {
  if (times.length <= 2) return { times, values };
  const keep = new Uint8Array(times.length);
  keep[0] = 1;
  keep[times.length - 1] = 1;
  rdpIndices(times, values, 0, values.length - 1, epsilon, dist, keep);
  const outTimes: number[] = [];
  const outValues: T[] = [];
  for (let i = 0; i < times.length; i += 1) {
    if (keep[i] === 1) {
      outTimes.push(times[i]!);
      outValues.push(values[i]!);
    }
  }
  return { times: outTimes, values: outValues };
};

/** Simplify a sampled Vec3 track within `epsilon` of its LINEAR playback. */
export const rdpSimplifyVec3 = (
  times: readonly number[],
  values: readonly Vec3[],
  epsilon: number,
): { readonly times: readonly number[]; readonly values: readonly Vec3[] } =>
  simplify(times, values, epsilon, (p, a, b, k) =>
    Math.hypot(
      p[0] - (a[0] + (b[0] - a[0]) * k),
      p[1] - (a[1] + (b[1] - a[1]) * k),
      p[2] - (a[2] + (b[2] - a[2]) * k),
    ),
  );

const nlerpQuat = (a: VfxQuat, b: VfxQuat, t: number): VfxQuat => {
  const dot = a[0] * b[0] + a[1] * b[1] + a[2] * b[2] + a[3] * b[3];
  const sign = dot < 0 ? -1 : 1;
  const x = a[0] + (b[0] * sign - a[0]) * t;
  const y = a[1] + (b[1] * sign - a[1]) * t;
  const z = a[2] + (b[2] * sign - a[2]) * t;
  const w = a[3] + (b[3] * sign - a[3]) * t;
  const len = Math.hypot(x, y, z, w) || 1;
  return [x / len, y / len, z / len, w / len];
};

const quatAngularErrorDeg = (q: VfxQuat, ref: VfxQuat): number => {
  const dot = Math.min(1, Math.abs(q[0] * ref[0] + q[1] * ref[1] + q[2] * ref[2] + q[3] * ref[3]));
  return (2 * Math.acos(dot) * 180) / Math.PI;
};

/** Simplify a unit quaternion track within an angular tolerance (deg) of its playback. */
export const rdpSimplifyQuat = (
  times: readonly number[],
  values: readonly VfxQuat[],
  epsilonDeg: number,
): { readonly times: readonly number[]; readonly values: readonly VfxQuat[] } =>
  simplify(times, values, epsilonDeg, (mid, a, b, frac) =>
    quatAngularErrorDeg(mid, nlerpQuat(a, b, frac)),
  );
