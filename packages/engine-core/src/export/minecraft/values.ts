import type { TransformChannel, Vec3 } from '../../model';
import type { MinecraftAnimationVector } from './types';

const serializeScalar = (value: number, negate: boolean): number => {
  const result = negate ? -value : value;
  return Math.abs(result) <= 0.000001 ? 0 : result;
};

export const serializeAnimationVector = (
  value: Vec3,
  property: TransformChannel['property'],
): MinecraftAnimationVector => [
  serializeScalar(value[0], property === 'position'),
  serializeScalar(value[1], false),
  serializeScalar(value[2], false),
];

/** Serialize a rotation already converted into the target Euler vocabulary. */
export const serializeTargetRotation = (value: Vec3): MinecraftAnimationVector => [
  serializeScalar(value[0], false),
  serializeScalar(value[1], false),
  serializeScalar(value[2], false),
];

export const formatAnimationTimestamp = (timeSeconds: number): string => {
  const rounded = Number(timeSeconds.toFixed(4));
  return String(rounded);
};
