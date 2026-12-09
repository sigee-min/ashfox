import type { AnimationVec3, TransformChannel, TransformKeyframe } from '../../model';
import { formatAnimationTimestamp } from './values';

interface MinecraftChannelTimeline {
  readonly keys: readonly TransformKeyframe[];
  readonly timestamp: (timeSeconds: number) => string;
}

interface OptimizedMinecraftChannel extends MinecraftChannelTimeline {
  readonly constant?: AnimationVec3;
}

const VECTOR_ERROR = 0.000001;
const ROTATION_ERROR_DEGREES = 0.0005;
const LINEAR_KEY_CHECKS_PER_KEY = 16;

const isNumericVector = (value: AnimationVec3): value is readonly [number, number, number] =>
  value.every((component) => typeof component === 'number');

const isSimpleKey = (key: TransformKeyframe): boolean =>
  key.preValue === undefined && key.postValue === undefined && key.easing === undefined;

const equalNumericVectors = (left: readonly number[], right: readonly number[]): boolean =>
  left.every((value, component) => Math.fround(value) === Math.fround(right[component]));

const retainedStepIndices = (keys: readonly TransformKeyframe[]): number[] => {
  if (keys.length <= 2) return keys.map((_, index) => index);
  const retained = [0];
  for (let index = 1; index < keys.length - 1; index += 1) {
    if (
      !equalNumericVectors(
        keys[index - 1].value as readonly number[],
        keys[index].value as readonly number[],
      )
    ) {
      retained.push(index);
    }
  }
  retained.push(keys.length - 1);
  return retained;
};

const linearError = (
  left: AnimationVec3,
  right: AnimationVec3,
  value: AnimationVec3,
  alpha: number,
): number => {
  let error = 0;
  for (let component = 0; component < value.length; component += 1) {
    const from = left[component] as number;
    const to = right[component] as number;
    error = Math.max(error, Math.abs((value[component] as number) - (from + (to - from) * alpha)));
  }
  return error;
};

const findLinearSplit = (
  keys: readonly TransformKeyframe[],
  start: number,
  end: number,
  tolerance: number,
): number => {
  const left = keys[start];
  const right = keys[end];
  const startTime = left.timeSeconds;
  const duration = right.timeSeconds - startTime;
  let worstIndex = -1;
  let worstError = tolerance;
  for (let index = start + 1; index < end; index += 1) {
    const key = keys[index];
    const alpha = duration <= Number.EPSILON ? 0 : (key.timeSeconds - startTime) / duration;
    const error = linearError(left.value, right.value, key.value, alpha);
    if (!Number.isFinite(error) || error > worstError) {
      worstError = error;
      worstIndex = index;
    }
  }
  return worstIndex;
};

const optimizeLinearTimeline = (channel: TransformChannel): MinecraftChannelTimeline => {
  const keys = channel.keys;
  if (keys.length <= 2) return { keys, timestamp: formatAnimationTimestamp };
  const tolerance = channel.property === 'rotation' ? ROTATION_ERROR_DEGREES : VECTOR_ERROR;
  const removed = new Uint8Array(keys.length);
  const segments: Array<[number, number]> = [[0, keys.length - 1]];
  let remainingChecks = LINEAR_KEY_CHECKS_PER_KEY * keys.length;
  let timestamp = formatAnimationTimestamp;
  while (segments.length > 0) {
    const [start, end] = segments.pop() as [number, number];
    const interiorCount = end - start - 1;
    // Only discard keys after checking the entire segment against its endpoints.
    if (interiorCount === 0) continue;
    if (interiorCount > remainingChecks) {
      // Rounding a newly retained sample could bend the curve even if the sample
      // was exactly on the source segment. Keep exact times across the timeline.
      timestamp = String;
      continue;
    }
    remainingChecks -= interiorCount;
    const split = findLinearSplit(keys, start, end, tolerance);
    if (split < 0) {
      removed.fill(1, start + 1, end);
    } else {
      segments.push([start, split], [split, end]);
    }
  }
  return { keys: keys.filter((_, index) => !removed[index]), timestamp };
};

export const optimizeMinecraftAnimationChannel = (
  channel: TransformChannel,
): OptimizedMinecraftChannel => {
  const keys = channel.keys;
  const numeric = keys.every((key) => isSimpleKey(key) && isNumericVector(key.value));
  if (!numeric || keys.length === 0) {
    return { keys, timestamp: formatAnimationTimestamp };
  }
  const interpolation = new Set(keys.map((key) => key.interpolation));
  const timeline =
    interpolation.size === 1 && interpolation.has('linear')
      ? optimizeLinearTimeline(channel)
      : {
          keys:
            interpolation.size === 1 && interpolation.has('step')
              ? retainedStepIndices(keys).map((index) => keys[index])
              : keys,
          timestamp: formatAnimationTimestamp,
        };
  const first = keys[0].value as readonly number[];
  const constant = keys.every((key) => equalNumericVectors(first, key.value as readonly number[]));
  // Every target holds the first key before its time, so a channel whose keys
  // all share one value is constant over the whole clip.
  return {
    ...timeline,
    ...(constant ? { constant: keys[0].value } : {}),
  };
};
