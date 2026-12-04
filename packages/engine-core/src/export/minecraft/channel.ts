import type { AnimationVec3, TransformChannel, TransformKeyframe } from '../../model';
import type {
  MinecraftAnimationChannel,
  MinecraftAnimationCompileOptions,
  MinecraftAnimationKeyframe,
  MinecraftAnimationVector,
} from './types';
import { optimizeMinecraftAnimationChannel } from './optimize';
import { targetRotationChannel } from '../../animation/minecraftRotation';
import {
  formatAnimationTimestamp,
  serializeAnimationScalar,
  serializeAnimationVector,
  serializeTargetRotation,
} from './values';

type VectorSerializer = (value: AnimationVec3) => MinecraftAnimationVector;

const bedrockEnvelope = (
  keyframe: TransformKeyframe,
  serialize: VectorSerializer,
  vector: MinecraftAnimationVector,
  heldVector: MinecraftAnimationVector | undefined,
): MinecraftAnimationKeyframe => ({
  pre: keyframe.preValue ? serialize(keyframe.preValue) : (heldVector ?? vector),
  post: keyframe.postValue ? serialize(keyframe.postValue) : vector,
  ...(keyframe.interpolation === 'catmullrom' ? { lerp_mode: 'catmullrom' as const } : {}),
});

const geckolibEasing = (
  keyframe: TransformKeyframe,
): Pick<MinecraftAnimationKeyframe, 'easing' | 'easingArgs' | 'lerp_mode'> => {
  if (keyframe.easing) {
    const { type, arguments: easingArguments } = keyframe.easing;
    return {
      easing: type,
      ...(easingArguments
        ? {
            easingArgs: easingArguments.map((argument) =>
              serializeAnimationScalar(argument, false),
            ),
          }
        : {}),
    };
  }
  return keyframe.interpolation !== 'linear' ? { lerp_mode: keyframe.interpolation } : {};
};

const geckolibEnvelope = (
  keyframe: TransformKeyframe,
  serialize: VectorSerializer,
  vector: MinecraftAnimationVector,
): MinecraftAnimationKeyframe => ({
  vector,
  ...(keyframe.preValue ? { pre: serialize(keyframe.preValue) } : {}),
  ...(keyframe.postValue ? { post: serialize(keyframe.postValue) } : {}),
  ...geckolibEasing(keyframe),
});

/**
 * Bedrock 1.8.0 has no STEP lerp mode; a step segment is encoded exactly by
 * giving the key that ends it a `pre` value equal to the held value, so the
 * blend from `post` to `pre` is constant and the jump happens at the key.
 */
const bedrockHasEnvelope = (keyframe: TransformKeyframe, held: boolean): boolean =>
  held ||
  keyframe.preValue !== undefined ||
  keyframe.postValue !== undefined ||
  keyframe.easing !== undefined ||
  keyframe.interpolation === 'catmullrom';

const geckolibHasEnvelope = (keyframe: TransformKeyframe): boolean =>
  keyframe.preValue !== undefined ||
  keyframe.postValue !== undefined ||
  keyframe.easing !== undefined ||
  keyframe.interpolation !== 'linear';

const compileKeyframe = (
  keyframe: TransformKeyframe,
  previous: TransformKeyframe | undefined,
  serialize: VectorSerializer,
  options: MinecraftAnimationCompileOptions,
): MinecraftAnimationVector | MinecraftAnimationKeyframe => {
  const vector = serialize(keyframe.value);
  if (options.dialect === 'bedrock') {
    const held = previous?.interpolation === 'step';
    if (!bedrockHasEnvelope(keyframe, held)) return vector;
    const heldVector =
      held && previous ? serialize(previous.postValue ?? previous.value) : undefined;
    return bedrockEnvelope(keyframe, serialize, vector, heldVector);
  }
  return geckolibHasEnvelope(keyframe) ? geckolibEnvelope(keyframe, serialize, vector) : vector;
};

export const compileMinecraftAnimationChannel = (
  channel: TransformChannel,
  options: MinecraftAnimationCompileOptions,
): MinecraftAnimationChannel => {
  const target = targetRotationChannel(channel)?.channel;
  const serialize: VectorSerializer = target
    ? serializeTargetRotation
    : (value) => serializeAnimationVector(value, channel.property);
  const optimized = optimizeMinecraftAnimationChannel(target ?? channel);
  if (optimized.constant) {
    return serialize(optimized.constant);
  }
  const result: Extract<MinecraftAnimationChannel, Record<string, unknown>> = {};
  optimized.keys.forEach((keyframe, index) => {
    result[formatAnimationTimestamp(keyframe.timeSeconds)] = compileKeyframe(
      keyframe,
      optimized.keys[index - 1],
      serialize,
      options,
    );
  });
  return result;
};
