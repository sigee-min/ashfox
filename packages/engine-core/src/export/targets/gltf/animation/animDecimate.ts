import type { Quat } from '../../../../animation/contract';
import { dotQuat, slerpQuat as slerpUnitQuat } from '../../../../animation/quat';
import type { TransformChannelProperty } from '../../../../model/motion';

/**
 * Error budgets for adaptive keyframe decimation. The visual contract is a maximum
 * rotation error of 0.15 degrees per bone; the decimation budget keeps 0.01 degrees
 * in reserve for the normalized SHORT quantization of rotation outputs.
 */
export const ROTATION_ERROR_RADIANS = (0.14 * Math.PI) / 180;
/** Translation error in exported meters (after the unit scale is applied). */
export const TRANSLATION_ERROR = 0.00049;
/** Absolute scale-factor error. */
export const SCALE_ERROR = 0.00049;
/** Longest geodesic arc a single LINEAR rotation segment may span. */
export const MAX_QUAT_CHORD_RADIANS = Math.PI / 3;

const QUAT_EPS = 1e-8;
const SLERP_LINEAR_THRESHOLD = 0.99995;
const LINEAR_KEY_CHECKS_PER_KEY = 16;

interface DecimationSamples {
  readonly times: readonly number[];
  readonly values: readonly number[];
  readonly componentCount: 3 | 4;
}

interface QuatSpan {
  readonly ax: number;
  readonly ay: number;
  readonly az: number;
  readonly aw: number;
  readonly bx: number;
  readonly by: number;
  readonly bz: number;
  readonly bw: number;
  readonly linear: boolean;
  readonly halfTheta: number;
  readonly invSinHalf: number;
}

const decimationTolerance = (property: TransformChannelProperty): number =>
  property === 'rotation'
    ? ROTATION_ERROR_RADIANS
    : property === 'position'
      ? TRANSLATION_ERROR
      : SCALE_ERROR;

const asQuat = (value: readonly number[]): Quat => [
  value[0] ?? 0,
  value[1] ?? 0,
  value[2] ?? 0,
  value[3] ?? 1,
];

/** Geodesic angle in radians between two unit quaternions, independent of hemisphere. */
export const quatAngle = (left: readonly number[], right: readonly number[]): number =>
  2 * Math.acos(Math.min(1, Math.abs(dotQuat(asQuat(left), asQuat(right)))));

const maxComponentDelta = (left: readonly number[], right: readonly number[]): number =>
  left.reduce((error, component, index) => Math.max(error, Math.abs(component - right[index]!)), 0);

/** Distance between two samples: radians for rotations, max component delta otherwise. */
export const sampleDistance = (
  property: TransformChannelProperty,
  left: readonly number[],
  right: readonly number[],
): number => (property === 'rotation' ? quatAngle(left, right) : maxComponentDelta(left, right));

/** Value glTF playback reconstructs between two retained keys (SLERP or LERP). */
export const interpolateSample = (
  property: TransformChannelProperty,
  left: readonly number[],
  right: readonly number[],
  alpha: number,
): number[] =>
  property === 'rotation'
    ? [...slerpUnitQuat(asQuat(left), asQuat(right), alpha)]
    : left.map((component, index) => component + (right[index]! - component) * alpha);

const quatAngleAt = (values: readonly number[], left: number, right: number): number => {
  const l = left * 4;
  const r = right * 4;
  const dot =
    values[l]! * values[r]! +
    values[l + 1]! * values[r + 1]! +
    values[l + 2]! * values[r + 2]! +
    values[l + 3]! * values[r + 3]!;
  return 2 * Math.acos(Math.min(1, Math.abs(dot)));
};

const buildQuatSpan = (values: readonly number[], start: number, end: number): QuatSpan => {
  const s = start * 4;
  const e = end * 4;
  const aLen = Math.hypot(values[s]!, values[s + 1]!, values[s + 2]!, values[s + 3]!);
  const ax = aLen <= QUAT_EPS ? 0 : values[s]! / aLen;
  const ay = aLen <= QUAT_EPS ? 0 : values[s + 1]! / aLen;
  const az = aLen <= QUAT_EPS ? 0 : values[s + 2]! / aLen;
  const aw = aLen <= QUAT_EPS ? 1 : values[s + 3]! / aLen;

  const bLen = Math.hypot(values[e]!, values[e + 1]!, values[e + 2]!, values[e + 3]!);
  let bx = bLen <= QUAT_EPS ? 0 : values[e]! / bLen;
  let by = bLen <= QUAT_EPS ? 0 : values[e + 1]! / bLen;
  let bz = bLen <= QUAT_EPS ? 0 : values[e + 2]! / bLen;
  let bw = bLen <= QUAT_EPS ? 1 : values[e + 3]! / bLen;

  let dot = ax * bx + ay * by + az * bz + aw * bw;
  if (dot < 0) {
    bx = -bx;
    by = -by;
    bz = -bz;
    bw = -bw;
    dot = -dot;
  }
  const cosHalf = Math.min(1, Math.max(-1, dot));
  const linear = cosHalf > SLERP_LINEAR_THRESHOLD;
  const halfTheta = linear ? 0 : Math.acos(cosHalf);
  const invSinHalf = linear ? 0 : 1 / Math.sin(halfTheta);
  return { ax, ay, az, aw, bx, by, bz, bw, linear, halfTheta, invSinHalf };
};

const quatSpanError = (
  span: QuatSpan,
  values: readonly number[],
  index: number,
  alpha: number,
): number => {
  let px: number;
  let py: number;
  let pz: number;
  let pw: number;
  if (span.linear) {
    px = span.ax + alpha * (span.bx - span.ax);
    py = span.ay + alpha * (span.by - span.ay);
    pz = span.az + alpha * (span.bz - span.az);
    pw = span.aw + alpha * (span.bw - span.aw);
  } else {
    const wa = Math.sin((1 - alpha) * span.halfTheta) * span.invSinHalf;
    const wb = Math.sin(alpha * span.halfTheta) * span.invSinHalf;
    px = wa * span.ax + wb * span.bx;
    py = wa * span.ay + wb * span.by;
    pz = wa * span.az + wb * span.bz;
    pw = wa * span.aw + wb * span.bw;
  }
  const len = Math.hypot(px, py, pz, pw);
  const nx = len <= QUAT_EPS ? 0 : px / len;
  const ny = len <= QUAT_EPS ? 0 : py / len;
  const nz = len <= QUAT_EPS ? 0 : pz / len;
  const nw = len <= QUAT_EPS ? 1 : pw / len;
  const o = index * 4;
  const dot = values[o]! * nx + values[o + 1]! * ny + values[o + 2]! * nz + values[o + 3]! * nw;
  return 2 * Math.acos(Math.min(1, Math.abs(dot)));
};

const findVec3SplitIndex = (
  samples: DecimationSamples,
  start: number,
  end: number,
  tolerance: number,
): number => {
  const { times, values } = samples;
  const t0 = times[start]!;
  const duration = times[end]! - t0;
  const s = start * 3;
  const e = end * 3;
  const lx = values[s]!;
  const ly = values[s + 1]!;
  const lz = values[s + 2]!;
  const dx = values[e]! - lx;
  const dy = values[e + 1]! - ly;
  const dz = values[e + 2]! - lz;
  let worstIndex = -1;
  let worstError = tolerance;
  for (let index = start + 1; index < end; index += 1) {
    const alpha = duration <= Number.EPSILON ? 0 : (times[index]! - t0) / duration;
    const o = index * 3;
    const error = Math.max(
      Math.abs(values[o]! - (lx + dx * alpha)),
      Math.abs(values[o + 1]! - (ly + dy * alpha)),
      Math.abs(values[o + 2]! - (lz + dz * alpha)),
    );
    if (!Number.isFinite(error) || error > worstError) {
      worstError = error;
      worstIndex = index;
    }
  }
  return worstIndex;
};

const findQuatSplitIndex = (
  samples: DecimationSamples,
  start: number,
  end: number,
  tolerance: number,
): number => {
  const { times, values } = samples;
  const t0 = times[start]!;
  const duration = times[end]! - t0;
  const span = buildQuatSpan(values, start, end);
  let worstIndex = -1;
  let worstError = tolerance;
  for (let index = start + 1; index < end; index += 1) {
    const alpha = duration <= Number.EPSILON ? 0 : (times[index]! - t0) / duration;
    const error = quatSpanError(span, values, index, alpha);
    if (!Number.isFinite(error) || error > worstError) {
      worstError = error;
      worstIndex = index;
    }
  }
  if (worstIndex >= 0) return worstIndex;
  const longArc = end - start > 1 && quatAngleAt(values, start, end) > MAX_QUAT_CHORD_RADIANS;
  return longArc ? Math.floor((start + end) / 2) : -1;
};

const findSegmentSplitIndex = (
  property: TransformChannelProperty,
  samples: DecimationSamples,
  start: number,
  end: number,
  tolerance: number,
): number =>
  property === 'rotation'
    ? findQuatSplitIndex(samples, start, end, tolerance)
    : findVec3SplitIndex(samples, start, end, tolerance);

const isValidVec3Segment = (
  samples: DecimationSamples,
  start: number,
  end: number,
  tolerance: number,
): boolean => {
  const { times, values } = samples;
  const t0 = times[start]!;
  const duration = times[end]! - t0;
  const s = start * 3;
  const e = end * 3;
  const lx = values[s]!;
  const ly = values[s + 1]!;
  const lz = values[s + 2]!;
  const dx = values[e]! - lx;
  const dy = values[e + 1]! - ly;
  const dz = values[e + 2]! - lz;
  for (let index = start + 1; index < end; index += 1) {
    const alpha = duration <= Number.EPSILON ? 0 : (times[index]! - t0) / duration;
    const o = index * 3;
    const error = Math.max(
      Math.abs(values[o]! - (lx + dx * alpha)),
      Math.abs(values[o + 1]! - (ly + dy * alpha)),
      Math.abs(values[o + 2]! - (lz + dz * alpha)),
    );
    if (!(error <= tolerance)) return false;
  }
  return true;
};

const isValidQuatSegment = (
  samples: DecimationSamples,
  start: number,
  end: number,
  tolerance: number,
): boolean => {
  const { times, values } = samples;
  if (quatAngleAt(values, start, end) > MAX_QUAT_CHORD_RADIANS) return false;
  const t0 = times[start]!;
  const duration = times[end]! - t0;
  const span = buildQuatSpan(values, start, end);
  for (let index = start + 1; index < end; index += 1) {
    const alpha = duration <= Number.EPSILON ? 0 : (times[index]! - t0) / duration;
    if (!(quatSpanError(span, values, index, alpha) <= tolerance)) return false;
  }
  return true;
};

const isValidSegment = (
  property: TransformChannelProperty,
  samples: DecimationSamples,
  start: number,
  end: number,
  tolerance: number,
): boolean => {
  if (end - start <= 1) return true;
  return property === 'rotation'
    ? isValidQuatSegment(samples, start, end, tolerance)
    : isValidVec3Segment(samples, start, end, tolerance);
};

const findGreedyStepEnd = (
  property: TransformChannelProperty,
  samples: DecimationSamples,
  cur: number,
  end: number,
  tolerance: number,
): number => {
  let lo = cur + 2;
  let step = 4;
  while (cur + step <= end && isValidSegment(property, samples, cur, cur + step, tolerance)) {
    lo = cur + step;
    step *= 2;
  }
  if (lo >= end) return end;
  let hi = Math.min(end, cur + step);
  if (hi === end && isValidSegment(property, samples, cur, end, tolerance)) {
    return end;
  }
  while (lo + 1 < hi) {
    const mid = (lo + hi) >> 1;
    if (isValidSegment(property, samples, cur, mid, tolerance)) {
      lo = mid;
    } else {
      hi = mid;
    }
  }
  return lo;
};

const guardFloat32Bucket = (
  property: TransformChannelProperty,
  samples: DecimationSamples,
  start: number,
  end: number,
  cur: number,
  lo: number,
  tolerance: number,
): number => {
  if (lo >= end) return lo;
  const { times } = samples;
  const f32 = Math.fround(times[lo]!);
  if (f32 !== Math.fround(times[lo + 1]!)) return lo;
  let bStart = lo;
  while (bStart > start && Math.fround(times[bStart - 1]!) === f32) {
    bStart -= 1;
  }
  let bEnd = lo + 1;
  while (bEnd < end && Math.fround(times[bEnd + 1]!) === f32) {
    bEnd += 1;
  }
  const mustBackUp = bEnd === end || !isValidSegment(property, samples, lo, bEnd + 1, tolerance);
  if (
    mustBackUp &&
    bStart - 1 > cur &&
    isValidSegment(property, samples, cur, bStart - 1, tolerance)
  ) {
    return bStart - 1;
  }
  return lo;
};

const decimateFallbackSegment = (
  property: TransformChannelProperty,
  samples: DecimationSamples,
  start: number,
  end: number,
  tolerance: number,
  retained: Uint8Array,
): void => {
  let cur = start;
  while (cur + 1 < end) {
    if (!isValidSegment(property, samples, cur, cur + 2, tolerance)) {
      retained[cur + 1] = 1;
      cur += 1;
      continue;
    }
    const rawLo = findGreedyStepEnd(property, samples, cur, end, tolerance);
    const next = guardFloat32Bucket(property, samples, start, end, cur, rawLo, tolerance);
    retained[next] = 1;
    cur = next;
  }
};

/**
 * Error-bounded hybrid decimation of LINEAR samples: budgeted exact Douglas-Peucker
 * (Phase 1) followed by O(K log K) greedy longest-valid-segment with Float32-bucket
 * guard (Phase 2). Every dropped sample is reproduced by SLERP (rotations) or LERP
 * (vectors) of its retained neighbours within `tolerance`; endpoints are always kept.
 */
export const decimateLinearSamples = (
  property: TransformChannelProperty,
  samples: DecimationSamples,
  tolerance: number = decimationTolerance(property),
): number[] => {
  const count = samples.times.length;
  const last = count - 1;
  if (last <= 1) return samples.times.map((_, index) => index);
  const retained = new Uint8Array(count);
  retained[0] = 1;
  retained[last] = 1;
  let remainingChecks = LINEAR_KEY_CHECKS_PER_KEY * count;
  const segments: Array<[number, number]> = [[0, last]];
  const fallbackSegments: Array<[number, number]> = [];
  while (segments.length > 0) {
    const [start, end] = segments.pop()!;
    const interiorCount = end - start - 1;
    if (interiorCount <= 0) continue;
    if (interiorCount > remainingChecks) {
      fallbackSegments.push([start, end]);
      continue;
    }
    remainingChecks -= interiorCount;
    const splitIndex = findSegmentSplitIndex(property, samples, start, end, tolerance);
    if (splitIndex < 0) continue;
    retained[splitIndex] = 1;
    segments.push([start, splitIndex], [splitIndex, end]);
  }
  for (const [start, end] of fallbackSegments) {
    decimateFallbackSegment(property, samples, start, end, tolerance, retained);
  }
  const result: number[] = [];
  for (let index = 0; index < count; index += 1) {
    if (retained[index] === 1) result.push(index);
  }
  return result;
};

/** Flips quaternions so consecutive keys share a hemisphere (shortest-arc playback). */
export const alignQuatSequence = (values: readonly number[]): number[] => {
  const aligned = [...values];
  for (let offset = 4; offset < aligned.length; offset += 4) {
    const dot =
      aligned[offset - 4]! * aligned[offset]! +
      aligned[offset - 3]! * aligned[offset + 1]! +
      aligned[offset - 2]! * aligned[offset + 2]! +
      aligned[offset - 1]! * aligned[offset + 3]!;
    if (dot >= 0) continue;
    aligned[offset] = -aligned[offset]!;
    aligned[offset + 1] = -aligned[offset + 1]!;
    aligned[offset + 2] = -aligned[offset + 2]!;
    aligned[offset + 3] = -aligned[offset + 3]!;
  }
  return aligned;
};

/**
 * True when every sample matches the node's rest value within the decimation tolerance,
 * so the channel can be dropped and the glTF node's rest TRS reproduces it.
 */
export const isRestStatic = (
  property: TransformChannelProperty,
  samples: DecimationSamples,
  rest: readonly number[],
  tolerance: number = decimationTolerance(property),
): boolean => {
  if (rest.length !== samples.componentCount) return false;
  const { values } = samples;
  const count = samples.times.length;
  if (property === 'rotation') {
    const rx = rest[0]!;
    const ry = rest[1]!;
    const rz = rest[2]!;
    const rw = rest[3]!;
    for (let index = 0; index < count; index += 1) {
      const o = index * 4;
      const dot = values[o]! * rx + values[o + 1]! * ry + values[o + 2]! * rz + values[o + 3]! * rw;
      if (!(2 * Math.acos(Math.min(1, Math.abs(dot))) <= tolerance)) return false;
    }
    return true;
  }
  const rx = rest[0]!;
  const ry = rest[1]!;
  const rz = rest[2]!;
  for (let index = 0; index < count; index += 1) {
    const o = index * 3;
    const error = Math.max(
      Math.abs(values[o]! - rx),
      Math.abs(values[o + 1]! - ry),
      Math.abs(values[o + 2]! - rz),
    );
    if (!(error <= tolerance)) return false;
  }
  return true;
};
