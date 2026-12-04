import type { AnimationScalar, AnimationVec3, TransformChannel } from '../../model';
import type { MinecraftAnimationScalar, MinecraftAnimationVector } from './types';

export const serializeAnimationScalar = (
  value: AnimationScalar,
  negate: boolean,
): MinecraftAnimationScalar => {
  if (typeof value === 'number') {
    const result = negate ? -value : value;
    return Math.abs(result) <= 0.000001 ? 0 : result;
  }
  const source = value.source.trim();
  return negate ? `-(${source})` : source;
};

export const serializeAnimationVector = (
  value: AnimationVec3,
  property: TransformChannel['property'],
): MinecraftAnimationVector => {
  if (property === 'rotation') {
    // Numeric rotation keys are converted only by animation/minecraftRotation.
    // A fully symbolic Molang Euler is serialized axis-wise, exact for the six
    // signed single-axis expressions; numeric+Molang channels are rejected by
    // the Minecraft capability gate.
    return [
      serializeAnimationScalar(value[0], false),
      serializeAnimationScalar(value[1], true),
      serializeAnimationScalar(value[2], true),
    ];
  }
  return [
    serializeAnimationScalar(value[0], property === 'position'),
    serializeAnimationScalar(value[1], false),
    serializeAnimationScalar(value[2], false),
  ];
};

/** Serialize a rotation already converted into the target Euler vocabulary. */
export const serializeTargetRotation = (value: AnimationVec3): MinecraftAnimationVector => [
  serializeAnimationScalar(value[0], false),
  serializeAnimationScalar(value[1], false),
  serializeAnimationScalar(value[2], false),
];

export const formatAnimationTimestamp = (timeSeconds: number): string => {
  const rounded = Number(timeSeconds.toFixed(4));
  return String(rounded);
};
