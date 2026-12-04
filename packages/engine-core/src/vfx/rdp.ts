import type { Vec3 } from '../model/identity';
import type { VfxQuat } from './contract';

/** Squared distance from `p` to the lerp of `a`..`b` at `frac`: what LINEAR playback shows. */
const lerpErrorSqVec3 = (p: Vec3, a: Vec3, b: Vec3, frac: number): number => {
  const dx = p[0] - (a[0] + (b[0] - a[0]) * frac);
  const dy = p[1] - (a[1] + (b[1] - a[1]) * frac);
  const dz = p[2] - (a[2] + (b[2] - a[2]) * frac);
  return dx * dx + dy * dy + dz * dz;
};

/**
 * Ramer-Douglas-Peucker over a time-sampled track. Error of dropping a key is measured against
 * what playback plays at that sample's time (time-interpolated LINEAR or held STEP), so timing and
 * speed changes (ease curves, drag braking) survive.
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
  const t0 = times[start]!;
  const span = times[end]! - t0;
  for (let i = start + 1; i < end; i += 1) {
    const frac = span > 1e-12 ? (times[i]! - t0) / span : 0;
    const d = dist(items[i]!, a, b, frac);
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

const pickKept = <T>(
  times: readonly number[],
  values: readonly T[],
  keep: Uint8Array,
): { readonly times: readonly number[]; readonly values: readonly T[] } => {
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

/**
 * Simplify a sampled Vec3 track within `epsilon` of the samples under the
 * track's own playback: LINEAR compares against the time lerp of the kept
 * keys, STEP against the held previous key.
 */
export const rdpSimplifyVec3 = (
  times: readonly number[],
  values: readonly Vec3[],
  epsilon: number,
  interpolation: 'LINEAR' | 'STEP' = 'LINEAR',
): { readonly times: readonly number[]; readonly values: readonly Vec3[] } => {
  if (times.length <= 2) return { times, values };
  const keep = new Uint8Array(times.length);
  keep[0] = 1;
  keep[times.length - 1] = 1;
  if (interpolation === 'STEP') {
    let held = values[0]!;
    for (let i = 1; i < values.length - 1; i += 1) {
      if (lerpErrorSqVec3(values[i]!, held, held, 0) > epsilon * epsilon) {
        keep[i] = 1;
        held = values[i]!;
      }
    }
    return pickKept(times, values, keep);
  }
  rdpIndices(times, values, 0, values.length - 1, epsilon * epsilon, lerpErrorSqVec3, keep);
  return pickKept(times, values, keep);
};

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
): { readonly times: readonly number[]; readonly values: readonly VfxQuat[] } => {
  if (times.length <= 2) return { times, values };
  const keep = new Uint8Array(times.length);
  keep[0] = 1;
  keep[times.length - 1] = 1;
  rdpIndices(
    times,
    values,
    0,
    values.length - 1,
    epsilonDeg,
    (mid, a, b, frac) => quatAngularErrorDeg(mid, nlerpQuat(a, b, frac)),
    keep,
  );
  return pickKept(times, values, keep);
};
