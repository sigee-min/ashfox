import { cleanVec3, cleanZero, length3, sub3 } from '../math/vec3';
import type { Vec3 } from '../model/identity';
import type { BakedKey, Quat } from './contract';
import { quatAngleDeg, slerpQuat } from './quat';

const DEFAULT_ANGLE_TOL_DEG = 0.15;
const DEFAULT_POS_TOL = 0.002;
const EPS = 1e-6;

const BAKE_CLEAN = { epsilon: 1e-6, decimals: 6 } as const;
const QUAT_CLEAN = { epsilon: 1e-6, decimals: 8 } as const;
const roundBakeTime = (t: number): number => cleanZero(t, BAKE_CLEAN);
const equalQuat = (a: Quat, b: Quat): boolean => quatAngleDeg(a, b) <= 1e-4;
const equalVec3 = (a: Vec3, b: Vec3): boolean => length3(sub3(a, b)) <= 1e-5;
const cleanQuat = (q: Quat): Quat => [
  cleanZero(q[0], QUAT_CLEAN),
  cleanZero(q[1], QUAT_CLEAN),
  cleanZero(q[2], QUAT_CLEAN),
  cleanZero(q[3], QUAT_CLEAN),
];

const lerpVec3 = (a: Vec3, b: Vec3, u: number): Vec3 => [
  a[0] + (b[0] - a[0]) * u,
  a[1] + (b[1] - a[1]) * u,
  a[2] + (b[2] - a[2]) * u,
];

const nearestMarkIndex = (
  times: readonly number[],
  mark: number,
): { idx: number; dist: number } => {
  let idx = -1;
  let dist = Infinity;
  for (let i = 0; i < times.length; i += 1) {
    const d = Math.abs(times[i]! - mark);
    if (d < dist) {
      dist = d;
      idx = i;
    }
  }
  return { idx, dist };
};

const splitSpanIndices = (
  times: readonly number[],
  stepMarks: readonly number[],
): {
  readonly splits: readonly number[];
  readonly stepIdxSet: ReadonlySet<number>;
} => {
  const indices = new Set<number>([0, times.length - 1]);
  const stepIdxSet = new Set<number>();
  for (const mark of stepMarks) {
    const { idx: best, dist: bestDist } = nearestMarkIndex(times, mark);
    if (best < 0 || bestDist > 0.015) continue;
    if (best > 0) {
      indices.add(best - 1);
      stepIdxSet.add(times[best]! > mark + EPS ? best - 1 : best);
    } else {
      stepIdxSet.add(best);
    }
    indices.add(best);
  }
  return { splits: [...indices].sort((a, b) => a - b), stepIdxSet };
};

const rdpCollect = <T>(
  items: readonly { readonly time: number; readonly val: T }[],
  lo: number,
  hi: number,
  tol: number,
  errorFn: (a: T, b: T, u: number, actual: T) => number,
  out: Set<number>,
): void => {
  if (hi - lo <= 1) return;
  const start = items[lo]!;
  const end = items[hi]!;
  const span = end.time - start.time;
  if (span <= 0) return;
  let maxErr = -1;
  let maxIdx = -1;
  for (let i = lo + 1; i < hi; i += 1) {
    const curr = items[i]!;
    const u = (curr.time - start.time) / span;
    const err = Number(errorFn(start.val, end.val, u, curr.val).toFixed(6));
    if (err > maxErr) {
      maxErr = err;
      maxIdx = i;
    }
  }
  if (maxErr > tol && maxIdx > lo && maxIdx < hi) {
    out.add(maxIdx);
    rdpCollect(items, lo, maxIdx, tol, errorFn, out);
    rdpCollect(items, maxIdx, hi, tol, errorFn, out);
  }
};

const splitLargeQuatSpan = (
  samples: readonly { readonly time: number; readonly val: Quat }[],
  lo: number,
  hi: number,
  keep: Set<number>,
): void => {
  if (hi - lo <= 1) return;
  if (quatAngleDeg(samples[lo]!.val, samples[hi]!.val) <= 60) return;
  const mid = Math.floor((lo + hi) / 2);
  keep.add(mid);
  splitLargeQuatSpan(samples, lo, mid, keep);
  splitLargeQuatSpan(samples, mid, hi, keep);
};

const splitLargeQuatChords = (
  samples: readonly { readonly time: number; readonly val: Quat }[],
  keep: Set<number>,
): void => {
  const ordered = [...keep].sort((a, b) => a - b);
  for (let i = 0; i < ordered.length - 1; i += 1) {
    splitLargeQuatSpan(samples, ordered[i]!, ordered[i + 1]!, keep);
  }
};

const decimateSamples = <T extends Vec3 | Quat>(
  samples: readonly { readonly time: number; readonly val: T }[],
  stepBoundaries: readonly number[],
  tolerance: number,
  errorFn: (a: T, b: T, u: number, actual: T) => number,
  cleanFn: (val: T) => T,
  postSplitFn?: (
    items: readonly { readonly time: number; readonly val: T }[],
    keep: Set<number>,
  ) => void,
): readonly BakedKey[] => {
  if (samples.length === 0) return [];
  if (samples.length === 1) {
    return [
      {
        time: roundBakeTime(samples[0]!.time),
        value: cleanFn(samples[0]!.val),
        interpolation: 'linear',
      },
    ];
  }
  const { splits, stepIdxSet } = splitSpanIndices(
    samples.map((s) => s.time),
    stepBoundaries,
  );
  const keep = new Set<number>(splits);
  for (let s = 0; s < splits.length - 1; s += 1) {
    rdpCollect(samples, splits[s]!, splits[s + 1]!, tolerance, errorFn, keep);
  }
  postSplitFn?.(samples, keep);
  return [...keep]
    .sort((a, b) => a - b)
    .map((idx) => {
      const sample = samples[idx]!;
      return {
        time: roundBakeTime(sample.time),
        value: cleanFn(sample.val),
        interpolation: stepIdxSet.has(idx) ? 'step' : 'linear',
      };
    });
};

/** Quaternion-aware Ramer-Douglas-Peucker decimation preserving STEP boundaries. */
export const decimateQuatSamples = (
  samples: readonly { readonly time: number; readonly val: Quat }[],
  stepBoundaries: readonly number[],
): readonly BakedKey[] =>
  decimateSamples(
    samples,
    stepBoundaries,
    DEFAULT_ANGLE_TOL_DEG,
    (a, b, u, actual) => quatAngleDeg(actual, slerpQuat(a, b, u)),
    cleanQuat,
    splitLargeQuatChords,
  );

/** Vec3 Ramer-Douglas-Peucker decimation preserving STEP boundaries. */
export const decimateVec3Samples = (
  samples: readonly { readonly time: number; readonly val: Vec3 }[],
  stepBoundaries: readonly number[],
): readonly BakedKey[] =>
  decimateSamples(
    samples,
    stepBoundaries,
    DEFAULT_POS_TOL,
    (a, b, u, actual) => length3(sub3(actual, lerpVec3(a, b, u))),
    (v) => cleanVec3(v, BAKE_CLEAN),
  );

const findJumpIndices = (
  samples: readonly { readonly time: number }[],
  stepJumpTimes: readonly number[],
): readonly number[] => {
  const indicesByTime = new Map(samples.map((s, i) => [s.time, i]));
  const indices = new Set<number>();
  for (const tJump of stepJumpTimes) {
    const idx = indicesByTime.get(tJump);
    if (idx === undefined || idx === 0) throw new Error(`Missing bake jump sample at ${tJump}s.`);
    indices.add(idx);
  }
  return [...indices].sort((a, b) => a - b);
};

const decimateSegment = <T extends Vec3 | Quat>(
  samples: readonly { readonly time: number; readonly val: T }[],
  segStart: number,
  segEnd: number,
  isBeforeStep: boolean,
  trailingStep: boolean,
  tolerance: number,
  errorFn: (a: T, b: T, u: number, actual: T) => number,
  equalFn: (a: T, b: T) => boolean,
  cleanFn: (val: T) => T,
  postSplitFn?: (
    items: readonly { readonly time: number; readonly val: T }[],
    keep: Set<number>,
  ) => void,
): BakedKey[] => {
  const keep = new Set<number>([segStart, segEnd]);
  rdpCollect(samples, segStart, segEnd, tolerance, errorFn, keep);
  postSplitFn?.(samples, keep);
  const ordered = [...keep].sort((a, b) => a - b);
  const stepIdx = new Set<number>();
  const last = ordered.length - 1;
  const collapseLast =
    last >= 1 && equalFn(samples[ordered[last - 1]!]!.val, samples[ordered[last]!]!.val);
  if (isBeforeStep) {
    if (collapseLast) {
      ordered.pop();
      stepIdx.add(ordered[ordered.length - 1]!);
    } else {
      stepIdx.add(ordered[last]!);
    }
  } else if (trailingStep) {
    if (collapseLast) {
      ordered.pop();
      stepIdx.add(ordered[ordered.length - 1]!);
    } else if (last === 0) {
      stepIdx.add(ordered[0]!);
    }
  }
  return ordered.map((idx) => ({
    time: samples[idx]!.time,
    value: cleanFn(samples[idx]!.val),
    interpolation: stepIdx.has(idx) ? 'step' : 'linear',
  }));
};

const decimateChannelSamples = <T extends Vec3 | Quat>(
  samples: readonly { readonly time: number; readonly val: T }[],
  stepJumpTimes: readonly number[],
  trailingStep: boolean,
  tolerance: number,
  errorFn: (a: T, b: T, u: number, actual: T) => number,
  equalFn: (a: T, b: T) => boolean,
  cleanFn: (val: T) => T,
  postSplitFn?: (
    items: readonly { readonly time: number; readonly val: T }[],
    keep: Set<number>,
  ) => void,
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
  const jumpIndices = findJumpIndices(samples, stepJumpTimes);
  const out: BakedKey[] = [];
  let segStart = 0;
  for (const jumpIdx of jumpIndices) {
    out.push(
      ...decimateSegment(
        samples,
        segStart,
        jumpIdx - 1,
        true,
        false,
        tolerance,
        errorFn,
        equalFn,
        cleanFn,
        postSplitFn,
      ),
    );
    segStart = jumpIdx;
  }
  out.push(
    ...decimateSegment(
      samples,
      segStart,
      samples.length - 1,
      false,
      trailingStep,
      tolerance,
      errorFn,
      equalFn,
      cleanFn,
      postSplitFn,
    ),
  );
  return out;
};

/** Segment-aware quaternion decimation that never interpolates across STEP jump boundaries. */
export const decimateBakedQuatChannel = (
  samples: readonly { readonly time: number; readonly val: Quat }[],
  stepJumpTimes: readonly number[],
  trailingStep: boolean,
): readonly BakedKey[] =>
  decimateChannelSamples(
    samples,
    stepJumpTimes,
    trailingStep,
    DEFAULT_ANGLE_TOL_DEG,
    (a, b, u, actual) => quatAngleDeg(actual, slerpQuat(a, b, u)),
    equalQuat,
    cleanQuat,
    splitLargeQuatChords,
  );

/** Segment-aware vec3 decimation that never interpolates across STEP jump boundaries. */
export const decimateBakedVec3Channel = (
  samples: readonly { readonly time: number; readonly val: Vec3 }[],
  stepJumpTimes: readonly number[],
  trailingStep: boolean,
): readonly BakedKey[] =>
  decimateChannelSamples(
    samples,
    stepJumpTimes,
    trailingStep,
    DEFAULT_POS_TOL,
    (a, b, u, actual) => length3(sub3(actual, lerpVec3(a, b, u))),
    equalVec3,
    (v) => cleanVec3(v, BAKE_CLEAN),
  );
