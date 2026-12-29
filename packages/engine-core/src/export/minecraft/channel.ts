import type { TransformChannel, TransformKeyframe, Vec3 } from '../../model';
import type {
  MinecraftAnimationChannel,
  MinecraftAnimationCompileOptions,
  MinecraftAnimationKeyframe,
  MinecraftAnimationVector,
} from './types';
import { optimizeMinecraftAnimationChannel } from './optimize';
import { targetRotationChannel } from '../../animation/minecraftRotation';
import { serializeAnimationVector, serializeTargetRotation } from './values';

type VectorSerializer = (value: Vec3) => MinecraftAnimationVector;

const bedrockEnvelope = (
  keyframe: TransformKeyframe,
  vector: MinecraftAnimationVector,
  heldVector: MinecraftAnimationVector | undefined,
): MinecraftAnimationKeyframe => ({
  pre: heldVector ?? vector,
  post: vector,
  ...(keyframe.interpolation === 'catmullrom' ? { lerp_mode: 'catmullrom' as const } : {}),
});

/**
 * Bedrock 1.8.0 has no STEP lerp mode; a step segment is encoded exactly by
 * giving the key that ends it a `pre` value equal to the held value, so the
 * blend from `post` to `pre` is constant and the jump happens at the key.
 */
const compileKeyframe = (
  keyframe: TransformKeyframe,
  previous: TransformKeyframe | undefined,
  serialize: VectorSerializer,
  options: MinecraftAnimationCompileOptions,
): MinecraftAnimationVector | MinecraftAnimationKeyframe => {
  const vector = serialize(keyframe.value);
  if (options.dialect === 'bedrock') {
    const held = previous?.interpolation === 'step';
    if (!held && keyframe.interpolation !== 'catmullrom') return vector;
    const heldVector = held && previous ? serialize(previous.value) : undefined;
    return bedrockEnvelope(keyframe, vector, heldVector);
  }
  return keyframe.interpolation !== 'linear'
    ? { vector, lerp_mode: keyframe.interpolation }
    : vector;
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
    result[optimized.timestamp(keyframe.timeSeconds)] = compileKeyframe(
      keyframe,
      optimized.keys[index - 1],
      serialize,
      options,
    );
  });
  return result;
};
