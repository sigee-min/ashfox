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

export interface DecimationSamples {
  readonly times: readonly number[];
  readonly values: readonly number[];
  readonly componentCount: 3 | 4;
}

export const decimationTolerance = (property: TransformChannelProperty): number =>
  property === 'rotation'
    ? ROTATION_ERROR_RADIANS
    : property === 'position'
      ? TRANSLATION_ERROR
      : SCALE_ERROR;

const sampleValue = (samples: DecimationSamples, index: number): number[] =>
  samples.values.slice(index * samples.componentCount, (index + 1) * samples.componentCount);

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

const segmentAlpha = (samples: DecimationSamples, start: number, end: number, index: number) => {
  const duration = samples.times[end]! - samples.times[start]!;
  return duration <= Number.EPSILON
    ? 0
    : (samples.times[index]! - samples.times[start]!) / duration;
};

const findSegmentSplitIndex = (
  property: TransformChannelProperty,
  samples: DecimationSamples,
  start: number,
  end: number,
  tolerance: number,
): number => {
  const left = sampleValue(samples, start);
  const right = sampleValue(samples, end);
  let worstIndex = -1;
  let worstError = tolerance;
  for (let index = start + 1; index < end; index += 1) {
    const predicted = interpolateSample(
      property,
      left,
      right,
      segmentAlpha(samples, start, end, index),
    );
    const error = sampleDistance(property, sampleValue(samples, index), predicted);
    if (!Number.isFinite(error) || error > worstError) {
      worstError = error;
      worstIndex = index;
    }
  }
  if (worstIndex >= 0) return worstIndex;
  const longArc =
    property === 'rotation' && end - start > 1 && quatAngle(left, right) > MAX_QUAT_CHORD_RADIANS;
  return longArc ? Math.floor((start + end) / 2) : -1;
};

/**
 * Error-bounded Douglas-Peucker decimation of LINEAR samples. Every dropped sample is
 * reproduced by SLERP (rotations) or LERP (vectors) of its retained neighbours within
 * `tolerance`; the first and last samples are always retained so the clip span is kept.
 */
export const decimateLinearSamples = (
  property: TransformChannelProperty,
  samples: DecimationSamples,
  tolerance: number = decimationTolerance(property),
): number[] => {
  const last = samples.times.length - 1;
  if (last <= 1) return samples.times.map((_, index) => index);
  const retained = new Set([0, last]);
  const segments: Array<[number, number]> = [[0, last]];
  while (segments.length > 0) {
    const [start, end] = segments.pop()!;
    const splitIndex = findSegmentSplitIndex(property, samples, start, end, tolerance);
    if (splitIndex < 0) continue;
    retained.add(splitIndex);
    segments.push([start, splitIndex], [splitIndex, end]);
  }
  return [...retained].sort((left, right) => left - right);
};

/** Flips quaternions so consecutive keys share a hemisphere (shortest-arc playback). */
export const alignQuatSequence = (values: readonly number[]): number[] => {
  const aligned = [...values];
  for (let offset = 4; offset < aligned.length; offset += 4) {
    const previous = aligned.slice(offset - 4, offset);
    const current = aligned.slice(offset, offset + 4);
    if (dotQuat(asQuat(previous), asQuat(current)) >= 0) continue;
    for (let component = 0; component < 4; component += 1) {
      aligned[offset + component] = -aligned[offset + component]!;
    }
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
  for (let index = 0; index < samples.times.length; index += 1) {
    const distance = sampleDistance(property, sampleValue(samples, index), rest);
    if (!(distance <= tolerance)) return false;
  }
  return true;
};
