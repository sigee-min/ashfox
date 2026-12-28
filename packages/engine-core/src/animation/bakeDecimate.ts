import { cleanVec3, cleanZero, length3, lerp3, sub3 } from '../math/vec3';
import type { Vec3 } from '../model/identity';
import type { BakedKey, Quat } from './contract';
import { quatAngleDeg, slerpQuat } from './quat';

const DEFAULT_ANGLE_TOL_DEG = 0.15;
const DEFAULT_POS_TOL = 0.002;
const EPS = 1e-6;
const BAKE_CLEAN = { epsilon: 1e-6, decimals: 6 } as const;
const QUAT_CLEAN = { epsilon: 1e-6, decimals: 8 } as const;

type TimedVal<T> = { readonly time: number; readonly val: T };

const quatErr = (a: Quat, b: Quat, u: number, actual: Quat): number =>
  quatAngleDeg(actual, slerpQuat(a, b, u));

const vec3Err = (a: Vec3, b: Vec3, u: number, actual: Vec3): number =>
  length3(sub3(actual, lerp3(a, b, u)));

const cleanQuat = (q: Quat): Quat => [
  cleanZero(q[0], QUAT_CLEAN),
  cleanZero(q[1], QUAT_CLEAN),
  cleanZero(q[2], QUAT_CLEAN),
  cleanZero(q[3], QUAT_CLEAN),
];

const cleanVec = (v: Vec3): Vec3 => cleanVec3(v, BAKE_CLEAN);

/**
 * Ramer-Douglas-Peucker index selection over a time-sampled sequence: splits `[lo, hi]`
 * recursively while the worst interior sample's playback error exceeds `tol`.
 */
export const rdpCollectIndices = (
  lo: number,
  hi: number,
  timeAt: (index: number) => number,
  errorAt: (lo: number, hi: number, index: number, frac: number) => number,
  tol: number,
  out: Set<number>,
): void => {
  if (hi - lo <= 1) return;
  const t0 = timeAt(lo);
  const span = timeAt(hi) - t0;
  if (span <= 0) return;
  let maxErr = -1;
  let maxIdx = -1;
  for (let i = lo + 1; i < hi; i += 1) {
    const err = errorAt(lo, hi, i, (timeAt(i) - t0) / span);
    if (err > maxErr) {
      maxErr = err;
      maxIdx = i;
    }
  }
  if (maxErr > tol && maxIdx > lo && maxIdx < hi) {
    out.add(maxIdx);
    rdpCollectIndices(lo, maxIdx, timeAt, errorAt, tol, out);
    rdpCollectIndices(maxIdx, hi, timeAt, errorAt, tol, out);
  }
};

const rdpCollect = <T>(
  items: readonly TimedVal<T>[],
  lo: number,
  hi: number,
  tol: number,
  errorFn: (a: T, b: T, u: number, actual: T) => number,
  out: Set<number>,
): void =>
  rdpCollectIndices(
    lo,
    hi,
    (index) => items[index]!.time,
    (start, end, index, frac) =>
      Number(errorFn(items[start]!.val, items[end]!.val, frac, items[index]!.val).toFixed(6)),
    tol,
    out,
  );

const splitLargeQuatSpan = (
  samples: readonly TimedVal<Quat>[],
  lo: number,
  hi: number,
  keep: Set<number>,
): void => {
  if (hi - lo <= 1 || quatAngleDeg(samples[lo]!.val, samples[hi]!.val) <= 60) return;
  const mid = Math.floor((lo + hi) / 2);
  keep.add(mid);
  splitLargeQuatSpan(samples, lo, mid, keep);
  splitLargeQuatSpan(samples, mid, hi, keep);
};

const splitLargeQuatChords = (samples: readonly TimedVal<Quat>[], keep: Set<number>): void => {
  const ordered = [...keep].sort((a, b) => a - b);
  for (let i = 0; i < ordered.length - 1; i += 1) {
    splitLargeQuatSpan(samples, ordered[i]!, ordered[i + 1]!, keep);
  }
};

const decimateSamples = <T extends Vec3 | Quat>(
  samples: readonly TimedVal<T>[],
  stepBoundaries: readonly number[],
  tolerance: number,
  errorFn: (a: T, b: T, u: number, actual: T) => number,
  cleanFn: (val: T) => T,
  postSplitFn?: (items: readonly TimedVal<T>[], keep: Set<number>) => void,
): readonly BakedKey[] => {
  if (samples.length === 0) return [];
  if (samples.length === 1) {
    return [
      {
        time: cleanZero(samples[0]!.time, BAKE_CLEAN),
        value: cleanFn(samples[0]!.val),
        interpolation: 'linear',
      },
    ];
  }
  const indices = new Set<number>([0, samples.length - 1]);
  const stepIdxSet = new Set<number>();
  for (const mark of stepBoundaries) {
    let best = -1;
    let bestDist = Infinity;
    for (let i = 0; i < samples.length; i += 1) {
      const d = Math.abs(samples[i]!.time - mark);
      if (d < bestDist) {
        bestDist = d;
        best = i;
      }
    }
    if (best < 0 || bestDist > 0.015) continue;
    if (best > 0) {
      indices.add(best - 1);
      stepIdxSet.add(samples[best]!.time > mark + EPS ? best - 1 : best);
    } else {
      stepIdxSet.add(best);
    }
    indices.add(best);
  }
  const splits = [...indices].sort((a, b) => a - b);
  const keep = new Set<number>(splits);
  for (let s = 0; s < splits.length - 1; s += 1) {
    rdpCollect(samples, splits[s]!, splits[s + 1]!, tolerance, errorFn, keep);
  }
  postSplitFn?.(samples, keep);
  return [...keep]
    .sort((a, b) => a - b)
    .map((idx) => ({
      time: cleanZero(samples[idx]!.time, BAKE_CLEAN),
      value: cleanFn(samples[idx]!.val),
      interpolation: stepIdxSet.has(idx) ? 'step' : 'linear',
    }));
};

const decimateChannelSamples = <T extends Vec3 | Quat>(
  samples: readonly TimedVal<T>[],
  stepJumpTimes: readonly number[],
  trailingStep: boolean,
  tolerance: number,
  errorFn: (a: T, b: T, u: number, actual: T) => number,
  equalFn: (a: T, b: T) => boolean,
  cleanFn: (val: T) => T,
  postSplitFn?: (items: readonly TimedVal<T>[], keep: Set<number>) => void,
): readonly BakedKey[] => {
  if (samples.length === 0) return [];
  if (samples.length === 1) {
    return [
      {
        time: samples[0]!.time,
        value: cleanFn(samples[0]!.val),
        interpolation: trailingStep ? 'step' : 'linear',
      },
    ];
  }
  const indicesByTime = new Map(samples.map((s, i) => [s.time, i]));
  const jumps = new Set<number>();
  for (const tJump of stepJumpTimes) {
    const idx = indicesByTime.get(tJump);
    if (idx === undefined || idx === 0) throw new Error(`Missing bake jump sample at ${tJump}s.`);
    jumps.add(idx);
  }
  const jumpIndices = [...jumps].sort((a, b) => a - b);
  const out: BakedKey[] = [];
  const runSegment = (
    segStart: number,
    segEnd: number,
    isBeforeStep: boolean,
    isTrailing: boolean,
  ) => {
    const keep = new Set<number>([segStart, segEnd]);
    rdpCollect(samples, segStart, segEnd, tolerance, errorFn, keep);
    postSplitFn?.(samples, keep);
    const ordered = [...keep].sort((a, b) => a - b);
    const stepIdx = new Set<number>();
    const last = ordered.length - 1;
    const collapseLast =
      last >= 1 && equalFn(samples[ordered[last - 1]!]!.val, samples[ordered[last]!]!.val);
    if (isBeforeStep || isTrailing) {
      if (collapseLast) {
        ordered.pop();
        stepIdx.add(ordered[ordered.length - 1]!);
      } else if (isBeforeStep) {
        stepIdx.add(ordered[last]!);
      } else if (last === 0) {
        stepIdx.add(ordered[0]!);
      }
    }
    for (const idx of ordered) {
      out.push({
        time: samples[idx]!.time,
        value: cleanFn(samples[idx]!.val),
        interpolation: stepIdx.has(idx) ? 'step' : 'linear',
      });
    }
  };
  let segStart = 0;
  for (const jumpIdx of jumpIndices) {
    runSegment(segStart, jumpIdx - 1, true, false);
    segStart = jumpIdx;
  }
  runSegment(segStart, samples.length - 1, false, trailingStep);
  return out;
};

/** Quaternion-aware Ramer-Douglas-Peucker decimation preserving STEP boundaries. */
export const decimateQuatSamples = (
  samples: readonly TimedVal<Quat>[],
  stepBoundaries: readonly number[],
): readonly BakedKey[] =>
  decimateSamples(
    samples,
    stepBoundaries,
    DEFAULT_ANGLE_TOL_DEG,
    quatErr,
    cleanQuat,
    splitLargeQuatChords,
  );

/** Vec3 Ramer-Douglas-Peucker decimation preserving STEP boundaries. */
export const decimateVec3Samples = (
  samples: readonly TimedVal<Vec3>[],
  stepBoundaries: readonly number[],
): readonly BakedKey[] =>
  decimateSamples(samples, stepBoundaries, DEFAULT_POS_TOL, vec3Err, cleanVec);

/** Segment-aware quaternion decimation that never interpolates across STEP jump boundaries. */
export const decimateBakedQuatChannel = (
  samples: readonly TimedVal<Quat>[],
  stepJumpTimes: readonly number[],
  trailingStep: boolean,
  toleranceDeg = DEFAULT_ANGLE_TOL_DEG,
): readonly BakedKey[] =>
  decimateChannelSamples(
    samples,
    stepJumpTimes,
    trailingStep,
    toleranceDeg,
    quatErr,
    (a, b) => quatAngleDeg(a, b) <= 1e-4,
    cleanQuat,
    splitLargeQuatChords,
  );

/** Segment-aware vec3 decimation that never interpolates across STEP jump boundaries. */
export const decimateBakedVec3Channel = (
  samples: readonly TimedVal<Vec3>[],
  stepJumpTimes: readonly number[],
  trailingStep: boolean,
  tolerance = DEFAULT_POS_TOL,
): readonly BakedKey[] =>
  decimateChannelSamples(
    samples,
    stepJumpTimes,
    trailingStep,
    tolerance,
    vec3Err,
    (a, b) => length3(sub3(a, b)) <= 1e-5,
    cleanVec,
  );
