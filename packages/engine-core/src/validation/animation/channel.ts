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

export const validateTransformChannels = (context: ClipValidationContext): void => {
  const { clip, document, add } = context;
  validateKeyedEntries(clip.channels, 'channels', 'Animation channel', context, (channel, path) => {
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
    validateOrderedKeys(
      channel.keys,
      path,
      'Animation transform channels require at least one keyframe.',
      'Animation',
      context,
      (kf, keyPath) => {
        validateAnimationVector(kf.value, `${keyPath}.value`, clip.id, add);
        if (
          kf.quaternion !== undefined &&
          (kf.quaternion.length !== 4 || !kf.quaternion.every(isFiniteNumber))
        ) {
          add({
            code: 'animation.invalid_value',
            severity: 'error',
            message: 'Animation keyframe quaternion must contain 4 finite numbers.',
            path: `${keyPath}.quaternion`,
            clipIds: [clip.id],
          });
        }
        if (kf.preValue) validateAnimationVector(kf.preValue, `${keyPath}.preValue`, clip.id, add);
        if (kf.postValue)
          validateAnimationVector(kf.postValue, `${keyPath}.postValue`, clip.id, add);
        if (!INTERPOLATIONS.has(kf.interpolation)) {
          add({
            code: 'animation.invalid_value',
            severity: 'error',
            message: 'Animation interpolation must be linear, step, or catmullrom.',
            path: `${keyPath}.interpolation`,
            clipIds: [clip.id],
          });
        }
        if (kf.easing) validateKeyframeEasing(kf.easing, `${keyPath}.easing`, clip.id, add);
      },
    );
  });
};
