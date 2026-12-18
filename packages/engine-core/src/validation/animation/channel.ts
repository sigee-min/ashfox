import { isFiniteNumber } from '../shared/value';
import {
  validateAnimationVector,
  validateKeyedEntries,
  validateKeyframeEasing,
  validateOrderedKeys,
  type ClipValidationContext,
} from './value';

const INTERPOLATIONS = new Set<string>(['linear', 'step', 'catmullrom']);
const PROPERTIES = new Set<string>(['position', 'rotation', 'scale']);

const validateChannelTarget = (
  channel: ClipValidationContext['clip']['channels'][string],
  path: string,
  context: ClipValidationContext,
): void => {
  const { clip, document, add } = context;
  if (!document.scene.nodes[channel.targetNodeId]) {
    add({
      code: 'animation.target_missing',
      severity: 'error',
      message: `Animation channel targets missing node "${channel.targetNodeId}".`,
      path: `${path}.targetNodeId`,
      entityIds: [channel.targetNodeId],
      clipIds: [clip.id],
    });
  }
  if (!PROPERTIES.has(channel.property)) {
    add({
      code: 'animation.invalid_value',
      severity: 'error',
      message: 'Animation channel property must be position, rotation, or scale.',
      path: `${path}.property`,
      clipIds: [clip.id],
    });
  }
  if (
    channel.rotationSpace !== undefined &&
    (channel.property !== 'rotation' || !['bone', 'entity'].includes(channel.rotationSpace))
  ) {
    add({
      code: 'animation.invalid_value',
      severity: 'error',
      message: 'rotationSpace is valid only on rotation channels and must be bone or entity.',
      path: `${path}.rotationSpace`,
      clipIds: [clip.id],
    });
  }
};

type Keyframe = ClipValidationContext['clip']['channels'][string]['keys'][number];

const validateKeyframeValues = (
  keyframe: Keyframe,
  keyPath: string,
  context: ClipValidationContext,
): void => {
  const { clip, add } = context;
  validateAnimationVector(keyframe.value, `${keyPath}.value`, clip.id, add);
  if (
    keyframe.quaternion !== undefined &&
    (keyframe.quaternion.length !== 4 || !keyframe.quaternion.every(isFiniteNumber))
  ) {
    add({
      code: 'animation.invalid_value',
      severity: 'error',
      message: 'Animation keyframe quaternion must contain 4 finite numbers.',
      path: `${keyPath}.quaternion`,
      clipIds: [clip.id],
    });
  }
  if (keyframe.preValue) {
    validateAnimationVector(keyframe.preValue, `${keyPath}.preValue`, clip.id, add);
  }
  if (keyframe.postValue) {
    validateAnimationVector(keyframe.postValue, `${keyPath}.postValue`, clip.id, add);
  }
  if (!INTERPOLATIONS.has(keyframe.interpolation)) {
    add({
      code: 'animation.invalid_value',
      severity: 'error',
      message: 'Animation interpolation must be linear, step, or catmullrom.',
      path: `${keyPath}.interpolation`,
      clipIds: [clip.id],
    });
  }
  if (keyframe.easing) {
    validateKeyframeEasing(keyframe.easing, `${keyPath}.easing`, clip.id, add);
  }
};

export const validateTransformChannels = (context: ClipValidationContext): void => {
  validateKeyedEntries(
    context.clip.channels,
    'channels',
    'Animation channel',
    context,
    (channel, channelPath) => {
      validateChannelTarget(channel, channelPath, context);
      validateOrderedKeys(
        channel.keys,
        channelPath,
        'Animation transform channels require at least one keyframe.',
        'Animation',
        context,
        (keyframe, keyPath) => validateKeyframeValues(keyframe, keyPath, context),
      );
    },
  );
};
